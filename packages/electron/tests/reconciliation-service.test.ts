import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

import {
	createRepositoryTools,
	parseReconciliationResponse,
	ReconciliationService,
	type ReconciliationRunResult,
	type ReconciliationRunner,
	type ReconciliationSnapshot
} from '../src/main/reconciliation-service.ts';

const execFileAsync = promisify(execFile);
const model = { provider: 'test', id: 'deterministic' };
const usage = { tokens: { total: 10, input: 7, output: 3 }, estimatedCostUsd: 0 };
const highlighter = {
	async generate(text: string) {
		const highlighted = text.endsWith('\n') ? text.slice(0, -1) : text;
		return {
			marks: highlighted ? [{ from: 0, to: highlighted.length, category: 'action' as const, text: highlighted }] : [],
			model,
			usage: { tokens: { total: 0, input: 0, output: 0 }, estimatedCostUsd: 0 }
		};
	}
};

class StubRunner implements ReconciliationRunner {
	snapshot: ReconciliationSnapshot | null = null;
	workspacePath = '';
	private readonly result: ReconciliationRunResult | Error;

	constructor(result: ReconciliationRunResult | Error) {
		this.result = result;
	}

	async run(workspacePath: string, snapshot: ReconciliationSnapshot): Promise<ReconciliationRunResult> {
		this.workspacePath = workspacePath;
		this.snapshot = snapshot;
		if (this.result instanceof Error) throw this.result;
		return structuredClone(this.result);
	}
}

async function git(repository: string, ...args: string[]): Promise<string> {
	return (await execFileAsync('git', ['-C', repository, ...args], { encoding: 'utf8' })).stdout;
}

async function repositoryFixture(): Promise<{ root: string; repository: string; proposals: string; head: string }> {
	const root = await mkdtemp(join(tmpdir(), 'huzzah-reconciliation-test-'));
	const repository = join(root, 'repository');
	const proposals = join(root, 'proposals');
	await Promise.all([
		mkdir(join(repository, '.huzzah'), { recursive: true }),
		mkdir(join(repository, 'hz'), { recursive: true }),
		mkdir(join(repository, 'src'), { recursive: true }),
		mkdir(proposals)
	]);
	await Promise.all([
		writeFile(join(repository, '.huzzah/config.json'), '{"spec_directory":"hz"}\n'),
		writeFile(join(repository, '.gitignore'), 'ignored.txt\n'),
		writeFile(join(repository, 'hz/change.hz'), 'Return the original value.\n'),
		writeFile(join(repository, 'src/keep.ts'), "export const value = 'original';\n"),
		writeFile(join(repository, 'src/rename.ts'), 'export const renamed = true;\n'),
		writeFile(join(repository, 'src/delete.ts'), 'export const obsolete = true;\n'),
		writeFile(join(repository, 'unrelated.txt'), 'original unrelated\n')
	]);
	await git(repository, 'init');
	await git(repository, 'config', 'user.name', 'Huzzah Test');
	await git(repository, 'config', 'user.email', 'huzzah@example.test');
	await git(repository, 'add', '.');
	await git(repository, 'commit', '-m', 'initial');
	const head = (await git(repository, 'rev-parse', 'HEAD')).trim();
	await Promise.all([
		writeFile(join(repository, 'hz/change.hz'), 'Return the updated value.\n'),
		writeFile(join(repository, 'src/keep.ts'), "export const value = 'manual';\n")
	]);
	return { root, repository, proposals, head };
}

function readyResult(): ReconciliationRunResult {
	return {
		summary: 'Update the implementation for the changed value.',
		assumptions: ['The exported API remains stable.'],
		warnings: [],
		model,
		usage,
		operations: [
			{ kind: 'modify', path: 'src/keep.ts', content: "export const value = 'manual-and-synced';\n" },
			{ kind: 'create', path: 'src/create.ts', content: 'export const created = true;\n' },
			{ kind: 'rename', oldPath: 'src/rename.ts', path: 'src/renamed.ts' },
			{ kind: 'delete', path: 'src/delete.ts' }
		],
		mappings: [{
			specificationPath: 'hz/change.hz',
			sourcePath: 'src/keep.ts',
			specification: { from: { line: 1, column: 0 }, to: { line: 1, column: 25 } },
			source: [{ from: { line: 1, column: 0 }, to: { line: 1, column: 41 } }]
		}]
	};
}

test('builds every operation in isolation from the current worktree baseline', async () => {
	const fixture = await repositoryFixture();
	try {
		const runner = new StubRunner(readyResult());
		const service = new ReconciliationService(runner, fixture.proposals, 'git', highlighter);
		const statusBefore = await git(fixture.repository, 'status', '--short');
		const proposal = await service.createProposal(
			fixture.repository,
			fixture.head,
			'hz',
			[{ kind: 'modified', path: 'hz/change.hz' }]
		);

		assert.deepEqual(proposal.operations.map((operation) => operation.kind), ['modify', 'create', 'rename', 'delete', 'create']);
		assert.equal(proposal.operations.at(-1)?.generatedMetadata, true);
		assert.ok(proposal.operations.every((operation) => operation.binary || operation.diff.length > 0 || operation.kind === 'rename'));
		assert.ok(proposal.operations[0].diff.some((line) => line.kind === 'deletion' && line.text.includes('original')));
		assert.ok(proposal.operations[0].diff.some((line) => line.kind === 'addition' && line.text.includes('manual-and-synced')));
		assert.equal(runner.snapshot?.head, fixture.head);
		assert.equal(runner.snapshot?.config.content, '{"spec_directory":"hz"}\n');
		assert.ok(runner.snapshot?.specifications[0].diff.includes('updated value'));
		assert.ok(runner.snapshot?.fileHashes['src/keep.ts']);

		assert.equal(await readFile(join(fixture.repository, 'src/keep.ts'), 'utf8'), "export const value = 'manual';\n");
		await assert.rejects(readFile(join(fixture.repository, 'src/create.ts')));
		assert.equal(await readFile(join(fixture.repository, 'src/rename.ts'), 'utf8'), 'export const renamed = true;\n');
		assert.equal(await readFile(join(fixture.repository, 'src/delete.ts'), 'utf8'), 'export const obsolete = true;\n');
		assert.equal(await git(fixture.repository, 'status', '--short'), statusBefore);

		await service.reject(fixture.repository, proposal.id);
		assert.deepEqual(await readdir(fixture.proposals), []);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('approves exactly the reviewed paths without changing the existing index', async () => {
	const fixture = await repositoryFixture();
	try {
		const service = new ReconciliationService(new StubRunner(readyResult()), fixture.proposals, 'git', highlighter);
		const proposal = await service.createProposal(
			fixture.repository,
			fixture.head,
			'hz',
			[{ kind: 'modified', path: 'hz/change.hz' }]
		);
		await writeFile(join(fixture.repository, 'unrelated.txt'), 'staged unrelated\n');
		await git(fixture.repository, 'add', 'unrelated.txt');
		await writeFile(join(fixture.repository, 'untracked.txt'), 'leave me alone\n');
		const indexBefore = await readFile(join(fixture.repository, '.git/index'));

		const result = await service.approve(
			fixture.repository,
			proposal.id,
			'Implement the updated value',
			'Keep the public export stable.'
		);
		assert.equal(result.status, 'committed');
		if (result.status !== 'committed') return;
		assert.equal((await git(fixture.repository, 'rev-parse', 'HEAD')).trim(), result.commit);
		assert.equal(await git(fixture.repository, 'show', '-s', '--format=%s', 'HEAD'), 'Implement the updated value\n');
		assert.equal(await git(fixture.repository, 'show', '-s', '--format=%b', 'HEAD'), 'Keep the public export stable.\n\n');
		const committedPaths = (await git(fixture.repository, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'))
			.trim().split('\n').filter(Boolean).sort();
		assert.deepEqual(committedPaths, [
			'.huzzah/generated/hz/change.hz.json',
			'hz/change.hz',
			'src/create.ts',
			'src/delete.ts',
			'src/keep.ts',
			'src/rename.ts',
			'src/renamed.ts'
		]);
		assert.ok((await readFile(join(fixture.repository, '.git/index'))).equals(indexBefore));
		assert.equal(await readFile(join(fixture.repository, 'unrelated.txt'), 'utf8'), 'staged unrelated\n');
		assert.equal(await readFile(join(fixture.repository, 'untracked.txt'), 'utf8'), 'leave me alone\n');
		assert.equal(await readFile(join(fixture.repository, 'src/keep.ts'), 'utf8'), "export const value = 'manual-and-synced';\n");
		assert.deepEqual(await readdir(fixture.proposals), []);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('marks a proposal stale when an affected file drifts before approval', async () => {
	const fixture = await repositoryFixture();
	try {
		const service = new ReconciliationService(new StubRunner(readyResult()), fixture.proposals, 'git', highlighter);
		const proposal = await service.createProposal(
			fixture.repository,
			fixture.head,
			'hz',
			[{ kind: 'modified', path: 'hz/change.hz' }]
		);
		await writeFile(join(fixture.repository, 'src/keep.ts'), "export const value = 'external drift';\n");
		const result = await service.approve(fixture.repository, proposal.id, proposal.commitMessage);
		assert.equal(result.status, 'stale');
		if (result.status === 'stale') assert.ok(result.reasons.some((reason) => reason.includes('src/keep.ts')));
		assert.equal((await git(fixture.repository, 'rev-parse', 'HEAD')).trim(), fixture.head);
		assert.equal(await readFile(join(fixture.repository, 'src/keep.ts'), 'utf8'), "export const value = 'external drift';\n");
		await service.reject(fixture.repository, proposal.id);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('rolls back reviewed files and the ref when approval fails', async () => {
	const fixture = await repositoryFixture();
	try {
		const statusBefore = await git(fixture.repository, 'status', '--porcelain=v1', '-z');
		const indexBefore = await readFile(join(fixture.repository, '.git/index'));
		const service = new ReconciliationService(
			new StubRunner(readyResult()),
			fixture.proposals,
			'git',
			highlighter,
			{ afterRefUpdate: () => { throw new Error('injected approval failure'); } }
		);
		const proposal = await service.createProposal(
			fixture.repository,
			fixture.head,
			'hz',
			[{ kind: 'modified', path: 'hz/change.hz' }]
		);
		await assert.rejects(
			service.approve(fixture.repository, proposal.id, proposal.commitMessage),
			/injected approval failure/
		);
		assert.equal((await git(fixture.repository, 'rev-parse', 'HEAD')).trim(), fixture.head);
		assert.equal(await readFile(join(fixture.repository, 'src/keep.ts'), 'utf8'), "export const value = 'manual';\n");
		await assert.rejects(readFile(join(fixture.repository, 'src/create.ts')));
		assert.equal(await readFile(join(fixture.repository, 'src/rename.ts'), 'utf8'), 'export const renamed = true;\n');
		assert.equal(await readFile(join(fixture.repository, 'src/delete.ts'), 'utf8'), 'export const obsolete = true;\n');
		assert.ok((await readFile(join(fixture.repository, '.git/index'))).equals(indexBefore));
		assert.equal(await git(fixture.repository, 'status', '--porcelain=v1', '-z'), statusBefore);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('rejects protected and ignored model operations without touching the repository', async () => {
	const fixture = await repositoryFixture();
	try {
		for (const operation of [
			{ kind: 'modify' as const, path: '.huzzah/config.json', content: '{}\n' },
			{ kind: 'create' as const, path: 'ignored.txt', content: 'secret\n' }
		]) {
			const result = { ...readyResult(), operations: [operation] };
			const service = new ReconciliationService(new StubRunner(result), fixture.proposals, 'git', highlighter);
			await assert.rejects(
				service.createProposal(fixture.repository, fixture.head, 'hz', [{ kind: 'modified', path: 'hz/change.hz' }]),
				/protected path|ignored path/
			);
			assert.deepEqual(await readdir(fixture.proposals), []);
		}
		assert.equal(await readFile(join(fixture.repository, '.huzzah/config.json'), 'utf8'), '{"spec_directory":"hz"}\n');
		await assert.rejects(readFile(join(fixture.repository, 'ignored.txt')));
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('cleans the isolated snapshot when reconciliation fails', async () => {
	const fixture = await repositoryFixture();
	try {
		const service = new ReconciliationService(new StubRunner(new Error('model failed')), fixture.proposals, 'git', highlighter);
		await assert.rejects(
			service.createProposal(fixture.repository, fixture.head, 'hz', [{ kind: 'modified', path: 'hz/change.hz' }]),
			/model failed/
		);
		assert.deepEqual(await readdir(fixture.proposals), []);
		assert.equal(await readFile(join(fixture.repository, 'src/keep.ts'), 'utf8'), "export const value = 'manual';\n");
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('rejectAll cancels an in-flight proposal and removes its workspace', async () => {
	const fixture = await repositoryFixture();
	let release: ((result: ReconciliationRunResult) => void) | undefined;
	let markStarted: (() => void) | undefined;
	const started = new Promise<void>((resolve) => { markStarted = resolve; });
	const runner: ReconciliationRunner = {
		run: async () => {
			markStarted?.();
			return new Promise<ReconciliationRunResult>((resolve) => { release = resolve; });
		}
	};
	try {
		const service = new ReconciliationService(runner, fixture.proposals, 'git', highlighter);
		const pending = service.createProposal(
			fixture.repository,
			fixture.head,
			'hz',
			[{ kind: 'modified', path: 'hz/change.hz' }]
		);
		await started;
		await service.rejectAll();
		release?.(readyResult());
		await assert.rejects(pending, /cancelled/);
		assert.deepEqual(await readdir(fixture.proposals), []);
		assert.equal(await readFile(join(fixture.repository, 'src/keep.ts'), 'utf8'), "export const value = 'manual';\n");
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('parses the structured response without fixture-specific contracts', () => {
	const response = readyResult();
	response.operations[1] = {
		kind: 'create',
		path: 'src/create.ts',
		content: 'export const object = { nested: true };\n// ``` is ordinary source text\n'
	};
	const json = JSON.stringify(response);
	const parsed = parseReconciliationResponse(`I inspected the repository.\n\n\`\`\`json\n${json}\n\`\`\``);
	assert.equal(parsed.summary, 'Update the implementation for the changed value.');
	assert.equal(parsed.operations.length, 4);
	assert.match(parsed.operations[1].content ?? '', /nested: true/);
	assert.equal(parsed.mappings.length, 1);
	assert.equal(parseReconciliationResponse(`Proposal follows:\n${json}\nEnd of proposal.`).operations.length, 4);
	assert.throws(() => parseReconciliationResponse('{"summary":"missing fields"}'), /invalid proposal/);
	assert.throws(() => parseReconciliationResponse('I could not create a proposal.'), /malformed JSON/);
});

test('repository tools cannot read or search outside the isolated workspace', async () => {
	const root = await mkdtemp(join(tmpdir(), 'huzzah-tool-boundary-test-'));
	const workspace = join(root, 'workspace');
	try {
		await mkdir(workspace);
		await Promise.all([
			writeFile(join(workspace, 'inside.ts'), 'export const inside = true;\n'),
			writeFile(join(root, 'outside.txt'), 'outside secret\n')
		]);
		const tools = createRepositoryTools(workspace);
		const readTool = tools.find((tool) => tool.name === 'read_repository_file');
		const searchTool = tools.find((tool) => tool.name === 'search_repository');
		assert.ok(readTool && searchTool);
		const inside = await readTool.execute(
			'read-inside',
			{ path: 'inside.ts' } as never,
			undefined,
			undefined,
			undefined as never
		);
		assert.match(String(inside.content[0]?.type === 'text' ? inside.content[0].text : ''), /inside = true/);
		await assert.rejects(readTool.execute(
			'read-outside',
			{ path: '../outside.txt' } as never,
			undefined,
			undefined,
			undefined as never
		), /cannot leave/);
		await assert.rejects(searchTool.execute(
			'search-outside',
			{ query: 'secret', path: '..' } as never,
			undefined,
			undefined,
			undefined as never
		), /cannot leave/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
