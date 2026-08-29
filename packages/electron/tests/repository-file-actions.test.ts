import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { RepositoryService } from '../src/main/repository-service.ts';

async function withRepository(
	run: (root: string, service: RepositoryService) => Promise<void>
): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), 'huzzah-file-actions-'));
	const service = new RepositoryService({
		getRecentRepository: async () => undefined,
		setRecentRepository: async () => undefined
	});
	try {
		await mkdir(join(root, 'hz'));
		await writeFile(join(root, 'hz', 'original.hz'), 'Describe behavior\n', 'utf8');
		const repository = await service.open(root);
		await run(repository.path, service);
	} finally {
		service.close();
		await rm(root, { recursive: true, force: true });
	}
}

test('creates a folder inside the open repository', () => withRepository(async (root, service) => {
	const path = await service.createDirectory({ repositoryPath: root, path: 'hz/nested' });
	assert.equal(path, 'hz/nested');
	assert.equal((await lstat(join(root, path))).isDirectory(), true);
}));

test('renames a file without replacing an existing item', () => withRepository(async (root, service) => {
	const path = await service.renameFile({
		repositoryPath: root,
		path: 'hz/original.hz',
		name: 'renamed.hz'
	});
	assert.equal(path, 'hz/renamed.hz');
	assert.equal(await readFile(join(root, path), 'utf8'), 'Describe behavior\n');

	await writeFile(join(root, 'hz', 'existing.hz'), 'Existing\n', 'utf8');
	await assert.rejects(
		service.renameFile({ repositoryPath: root, path, name: 'existing.hz' }),
		/already exists/
	);
	assert.equal(await readFile(join(root, path), 'utf8'), 'Describe behavior\n');
}));

test('deletes files but refuses directory deletion', () => withRepository(async (root, service) => {
	await service.deleteFile({ repositoryPath: root, path: 'hz/original.hz' });
	await assert.rejects(lstat(join(root, 'hz', 'original.hz')), { code: 'ENOENT' });
	await assert.rejects(
		service.deleteFile({ repositoryPath: root, path: 'hz' }),
		/Only files/
	);
}));

test('rejects protected, stale-repository, and symlink-escaped mutations', () => withRepository(async (root, service) => {
	await assert.rejects(
		service.createDirectory({ repositoryPath: root, path: '.git/hidden' }),
		/protected/
	);
	await assert.rejects(
		service.deleteFile({ repositoryPath: `${root}-other`, path: 'hz/original.hz' }),
		/repository changed/
	);

	const outside = await mkdtemp(join(tmpdir(), 'huzzah-file-actions-outside-'));
	try {
		await writeFile(join(outside, 'outside.hz'), 'Outside\n', 'utf8');
		await symlink(outside, join(root, 'escape'));
		await assert.rejects(
			service.deleteFile({ repositoryPath: root, path: 'escape/outside.hz' }),
			/outside the repository/
		);
		assert.equal(await readFile(join(outside, 'outside.hz'), 'utf8'), 'Outside\n');
	} finally {
		await rm(outside, { recursive: true, force: true });
	}
}));
