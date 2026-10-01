import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { writeStarterSpecification } from '../src/main/huzzah-config.ts';
import { ProjectService } from '../src/main/project-service.ts';
import { initializationPlan } from '../src/shared/initialization.ts';

const execFileAsync = promisify(execFile);

Object.assign(process.env, {
	GIT_AUTHOR_NAME: 'Huzzah Test',
	GIT_AUTHOR_EMAIL: 'test@example.com',
	GIT_COMMITTER_NAME: 'Huzzah Test',
	GIT_COMMITTER_EMAIL: 'test@example.com'
});

async function git(repository: string, ...args: string[]): Promise<string> {
	return (await execFileAsync('git', ['-C', repository, ...args], { encoding: 'utf8' })).stdout;
}

async function withProject(
	run: (root: string, service: ProjectService) => Promise<void>
): Promise<void> {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'huzzah-project-')));
	const service = new ProjectService();
	try {
		await writeFile(join(root, 'README.md'), 'existing work\n', 'utf8');
		await run(root, service);
	} finally {
		service.suspend();
		await rm(root, { recursive: true, force: true });
	}
}

const CONFIG = '{\n  "spec_directory": "hz"\n}\n';

test('initializes a folder that is not a git repository', () => withProject(async (root, service) => {
	await service.open(root);
	const state = await service.initialize();

	assert.deepEqual(state.config, { status: 'ready', specDirectory: 'hz', specifications: [] });
	assert.equal(state.git.status, 'ready');
	assert.equal((await lstat(join(root, 'hz'))).isDirectory(), true);
	assert.equal(await readFile(join(root, '.huzzah/config.json'), 'utf8'), CONFIG);
	assert.equal(await git(root, 'rev-list', '--count', 'HEAD'), '1\n');
	assert.equal(await git(root, 'show', '-s', '--format=%s', 'HEAD'), 'Initialize Huzzah\n');
	assert.equal(await git(root, 'ls-tree', '-r', '--name-only', 'HEAD'), '.huzzah/config.json\n');
	assert.equal(await git(root, 'status', '--porcelain'), '?? README.md\n');
}));

test('leaves the starter specification of a new project waiting to be synchronized', () => withProject(async (root, service) => {
	await rm(join(root, 'README.md'));
	await service.open(root);
	await service.initialize();
	await writeStarterSpecification(root);

	const state = await service.refresh();

	assert.deepEqual(state.config, { status: 'ready', specDirectory: 'hz', specifications: ['hz/main.hz'] });
	assert.deepEqual(state.git.status === 'ready' && state.git.changes, [{ kind: 'added', path: 'hz/main.hz' }]);
	assert.equal(await git(root, 'ls-tree', '-r', '--name-only', 'HEAD'), '.huzzah/config.json\n');
	assert.equal(await readFile(join(root, 'hz/main.hz'), 'utf8'), [
		'fn fizzbuzz(n)',
		'  loop n times',
		'    divisible by 3 ? "fizz"',
		'    by 5 ? "buzz"',
		'    both ? "fizz buzz"',
		''
	].join('\n'));
	await assert.rejects(writeStarterSpecification(root), { code: 'EEXIST' });
}));

test('commits only the configuration in a repository without commits', () => withProject(async (root, service) => {
	await git(root, 'init');
	await mkdir(join(root, '.huzzah'));
	await mkdir(join(root, 'hz'));
	await writeFile(join(root, '.huzzah/config.json'), CONFIG, 'utf8');
	await writeFile(join(root, 'hz/main.hz'), 'Describe behavior\n', 'utf8');
	await git(root, 'add', 'README.md');
	await service.open(root);

	const state = await service.initialize();

	assert.equal(await git(root, 'ls-tree', '-r', '--name-only', 'HEAD'), '.huzzah/config.json\n');
	assert.equal(await git(root, 'status', '--porcelain'), 'A  README.md\n?? hz/\n');
	assert.deepEqual(state.git.status === 'ready' && state.git.changes, [{ kind: 'added', path: 'hz/main.hz' }]);
}));

test('leaves history alone in a repository that already has commits', () => withProject(async (root, service) => {
	await git(root, 'init');
	await git(root, 'add', 'README.md');
	await git(root, 'commit', '-m', 'existing work');
	const head = await git(root, 'rev-parse', 'HEAD');
	await service.open(root);

	const state = await service.initialize();

	assert.equal(state.config.status, 'ready');
	assert.equal(await git(root, 'rev-parse', 'HEAD'), head);
	assert.equal(await git(root, 'status', '--porcelain'), '?? .huzzah/\n');
	await assert.rejects(service.initialize(), /already initialized/);
}));

test('refuses to initialize a subfolder of a git repository', () => withProject(async (root, service) => {
	await git(root, 'init');
	const nested = join(root, 'nested');
	await mkdir(nested);
	await service.open(nested);

	await assert.rejects(service.initialize(), /Open the root of the git repository/);
	await assert.rejects(lstat(join(nested, '.huzzah')), { code: 'ENOENT' });
}));

test('plans only the steps a repository still needs', () => {
	const ready = { status: 'ready', specDirectory: 'hz', specifications: [] } as const;
	const head = { status: 'ready', head: 'abc', changes: [] } as const;
	assert.deepEqual(initializationPlan({ status: 'loading' }, head), { status: 'pending' });
	assert.deepEqual(initializationPlan(ready, head), { status: 'complete' });
	assert.deepEqual(initializationPlan({ status: 'missing' }, head), {
		status: 'required',
		steps: ['create-spec-directory', 'write-config']
	});
	assert.deepEqual(initializationPlan(ready, { status: 'missing-head' }), {
		status: 'required',
		steps: ['commit-config']
	});
	assert.deepEqual(initializationPlan({ status: 'missing' }, { status: 'not-repository' }), {
		status: 'required',
		steps: ['create-repository', 'create-spec-directory', 'write-config', 'commit-config']
	});
	assert.deepEqual(initializationPlan({ status: 'missing' }, { status: 'unavailable' }), {
		status: 'blocked',
		reason: 'git-unavailable'
	});
	assert.deepEqual(initializationPlan(ready, { status: 'wrong-root', repositoryRoot: '/repo' }), {
		status: 'blocked',
		reason: 'wrong-root',
		repositoryRoot: '/repo'
	});
	assert.deepEqual(initializationPlan({ status: 'invalid', message: 'bad' }, head), {
		status: 'blocked',
		reason: 'invalid-config',
		message: 'bad'
	});
});
