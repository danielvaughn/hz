import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

import {
	buildMappingPrompt,
	buildMappingRegenerationPrompt,
	buildReconciliationPrompt,
	parseReconciliationResponse,
	ReconciliationService,
	type ReconciliationRunResult,
	type ReconciliationRunner,
	type ReconciliationSnapshot,
	type MappingRunResult,
	type MappingRunner
} from '../src/main/reconciliation-service.ts';
import { GitService } from '../src/main/git-service.ts';
import { generatedArtifactPath, loadGeneratedMetadata, persistGeneratedArtifact } from '../src/main/generated-metadata.ts';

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

class StubMappingRunner implements MappingRunner {
	private readonly result: MappingRunResult | Error | (() => Promise<MappingRunResult>);

	constructor(result: MappingRunResult | Error | (() => Promise<MappingRunResult>)) {
		this.result = result;
	}

	async run(): Promise<MappingRunResult> {
		if (this.result instanceof Error) throw this.result;
		if (typeof this.result === 'function') return this.result();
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
		commitMessage: 'Update exported value',
		commitDescription: 'Synchronize the implementation with the revised value specification while preserving the public API.',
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

test('builds a working-tree-relative proposal without copying unrelated files', async () => {
	const fixture = await repositoryFixture();
	try {
		const runner = new StubRunner(readyResult());
		const service = new ReconciliationService(runner, fixture.proposals, 'git', highlighter);
		const proposal = await service.createProposal(
			fixture.repository,
			fixture.head,
			'hz',
			[{ kind: 'modified', path: 'hz/change.hz' }]
		);

		assert.deepEqual(proposal.operations.map((operation) => operation.kind), ['modify', 'create', 'rename', 'delete', 'create']);
		assert.equal(proposal.operations.at(-1)?.generatedMetadata, true);
		assert.equal(proposal.highlighting[0]?.marks?.[0]?.category, 'action');
		assert.ok(proposal.operations.every((operation) => operation.binary || operation.diff.length > 0 || operation.kind === 'rename'));
		assert.ok(proposal.operations[0].diff.some((line) => line.kind === 'deletion' && line.text.includes('manual')));
		assert.ok(proposal.operations[0].diff.some((line) => line.kind === 'addition' && line.text.includes('manual-and-synced')));
		assert.equal(runner.snapshot?.head, fixture.head);
		assert.equal(runner.snapshot?.config.content, '{"spec_directory":"hz"}\n');
		assert.ok(runner.snapshot?.specifications[0].diff.includes('updated value'));
		assert.equal(runner.snapshot?.specifications[0].content, 'Return the updated value.\n');
		const prompt = buildReconciliationPrompt(runner.snapshot!);
		assert.match(prompt, /read, grep, find, and ls/);
		assert.match(prompt, /current working tree is the implementation baseline/);
		assert.doesNotMatch(prompt, /"mappings"/);
		assert.match(prompt, /Deleting an implementation file is appropriate only when/);
		const mappingPrompt = buildMappingPrompt(runner.snapshot!, readyResult());
		assert.ok(mappingPrompt.includes('"content": "Return the updated value.\\n"'));
		assert.ok(mappingPrompt.includes('"content": "export const value = \'manual-and-synced\';\\n"'));
		assert.match(mappingPrompt, /including leading blank lines/);
		assert.match(mappingPrompt, /smallest source range or ranges directly responsible/);
		assert.match(mappingPrompt, /may map to multiple source ranges and multiple source files/);
		assert.ok(runner.snapshot?.fileHashes['src/keep.ts']);
		const [proposalDirectory] = await readdir(fixture.proposals);
		assert.equal((await readdir(join(fixture.proposals, proposalDirectory, 'baseline'))).includes('unrelated.txt'), false);

		assert.equal(await readFile(join(fixture.repository, 'src/keep.ts'), 'utf8'), "export const value = 'manual';\n");
		await assert.rejects(readFile(join(fixture.repository, 'src/create.ts')));
		assert.equal(await readFile(join(fixture.repository, 'src/rename.ts'), 'utf8'), 'export const renamed = true;\n');
		assert.equal(await readFile(join(fixture.repository, 'src/delete.ts'), 'utf8'), 'export const obsolete = true;\n');
		await service.reject(fixture.repository, proposal.id);
		const liveMetadata = await loadGeneratedMetadata(fixture.repository, 'hz/change.hz');
		assert.equal(liveMetadata.artifactStatus, 'missing');
		assert.deepEqual(await readdir(fixture.proposals), []);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('restores and commits a pending proposal after the service restarts', async () => {
	const fixture = await repositoryFixture();
	try {
		await writeFile(join(fixture.repository, 'src/keep.ts'), "export const value = 'original';\n");
		const firstService = new ReconciliationService(new StubRunner(readyResult()), fixture.proposals, 'git', highlighter);
		const proposal = await firstService.createProposal(
			fixture.repository,
			fixture.head,
			'hz',
			[{ kind: 'modified', path: 'hz/change.hz' }]
		);

		const restartedService = new ReconciliationService(
			new StubRunner(new Error('A restored review must not run reconciliation again.')),
			fixture.proposals,
			'git',
			highlighter
		);
		const restored = await restartedService.getActiveProposal(fixture.repository);
		assert.equal(restored?.status, 'ready');
		assert.equal(restored?.status === 'ready' ? restored.id : undefined, proposal.id);

		const result = await restartedService.approve(fixture.repository, proposal.id, proposal.commitMessage);
		assert.equal(result.status, 'committed');
		assert.equal(await readFile(join(fixture.repository, 'src/keep.ts'), 'utf8'), "export const value = 'manual-and-synced';\n");
		assert.deepEqual(await readdir(fixture.proposals), []);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('keeps an otherwise valid proposal reviewable when source mapping coverage is incomplete', async () => {
	const fixture = await repositoryFixture();
	try {
		await writeFile(join(fixture.repository, 'hz/change.hz'), 'Return the updated value.\nKeep the public export stable.\n');
		const result = readyResult();
		const service = new ReconciliationService(new StubRunner(result), fixture.proposals, 'git', highlighter);
		const proposal = await service.createProposal(
			fixture.repository,
			fixture.head,
			'hz',
			[{ kind: 'modified', path: 'hz/change.hz' }]
		);

		assert.equal(proposal.status, 'ready');
		assert.ok(proposal.warnings.some((warning) =>
			warning.includes('Source mapping is incomplete for hz/change.hz') && warning.includes('line 2')
		));
		assert.equal(await readFile(join(fixture.repository, 'src/keep.ts'), 'utf8'), "export const value = 'manual';\n");

		await service.reject(fixture.repository, proposal.id);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('retries proposal highlighting without writing generated metadata to the live repository', async () => {
	const fixture = await repositoryFixture();
	let attempts = 0;
	const retryHighlighter = {
		async generate(text: string) {
			attempts += 1;
			if (attempts === 1) throw new Error('temporary highlighting failure');
			return highlighter.generate(text);
		}
	};
	try {
		const service = new ReconciliationService(
			new StubRunner(readyResult()),
			fixture.proposals,
			'git',
			retryHighlighter
		);
		const proposal = await service.createProposal(
			fixture.repository,
			fixture.head,
			'hz',
			[{ kind: 'modified', path: 'hz/change.hz' }]
		);
		assert.equal(proposal.highlighting[0]?.status, 'error');
		assert.equal((await loadGeneratedMetadata(fixture.repository, 'hz/change.hz')).artifactStatus, 'missing');

		const retried = await service.retryHighlighting(fixture.repository, proposal.id, 'hz/change.hz');
		assert.equal(retried.highlighting[0]?.status, 'complete');
		assert.equal(retried.highlighting[0]?.marks?.[0]?.category, 'action');
		assert.equal((await loadGeneratedMetadata(fixture.repository, 'hz/change.hz')).artifactStatus, 'missing');

		await service.reject(fixture.repository, proposal.id);
		assert.equal((await loadGeneratedMetadata(fixture.repository, 'hz/change.hz')).artifactStatus, 'missing');
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('approves exactly the reviewed paths while preserving unrelated staged changes', async () => {
	const fixture = await repositoryFixture();
	try {
		await writeFile(join(fixture.repository, 'src/keep.ts'), "export const value = 'original';\n");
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
		assert.equal(await git(fixture.repository, 'show', '-s', '--format=%b', 'HEAD'), [
			'Keep the public export stable.',
			'',
			'HZ-Version: 1',
			'HZ-Reconciliation: test,deterministic,7,3,0',
			'HZ-Highlighting: test,deterministic,0,0,0',
			'',
			''
		].join('\n'));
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
		assert.equal(await git(fixture.repository, 'diff', '--cached', '--name-only'), 'unrelated.txt\n');
		assert.deepEqual(await new GitService().getHuzzahHistory(fixture.repository), {
			commits: [{
				hash: result.commit,
				shortHash: result.commit.slice(0, 7),
				committedAt: await git(fixture.repository, 'show', '-s', '--format=%aI', 'HEAD').then((value) => value.trim()),
				subject: 'Implement the updated value',
				runs: [
					{ task: 'reconciliation', model, usage },
					{ task: 'highlighting', model, usage: { tokens: { total: 0, input: 0, output: 0 }, estimatedCostUsd: 0 } }
				],
				estimatedCostUsd: 0
			}],
			estimatedCostUsd: 0
		});
		assert.equal(await readFile(join(fixture.repository, 'unrelated.txt'), 'utf8'), 'staged unrelated\n');
		assert.equal(await readFile(join(fixture.repository, 'untracked.txt'), 'utf8'), 'leave me alone\n');
		assert.equal(await readFile(join(fixture.repository, 'src/keep.ts'), 'utf8'), "export const value = 'manual-and-synced';\n");
		assert.deepEqual(await readdir(fixture.proposals), []);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('commit sync preserves an unrelated working-tree edit in a proposed file', async () => {
	const fixture = await repositoryFixture();
	try {
		const headSource = [
			'export const header = true;',
			"export const value = 'original';",
			'export function keepSpacing() {',
			'\treturn true;',
			'}',
			''
		].join('\n');
		await writeFile(join(fixture.repository, 'src/keep.ts'), headSource);
		await git(fixture.repository, 'add', 'src/keep.ts');
		await git(fixture.repository, 'commit', '-m', 'expand fixture source');
		fixture.head = (await git(fixture.repository, 'rev-parse', 'HEAD')).trim();
		await Promise.all([
			writeFile(join(fixture.repository, 'hz/change.hz'), 'Return the updated value.\n'),
			writeFile(join(fixture.repository, 'src/keep.ts'), headSource.replace("value = 'original'", "value = 'manual'"))
		]);
		const result = readyResult();
		result.operations = [{
			kind: 'modify',
			path: 'src/keep.ts',
			content: `${headSource.replace("value = 'original'", "value = 'manual'")}export const synced = true;\n`
		}];
		result.mappings[0].source = [{ from: { line: 7, column: 0 }, to: { line: 7, column: 27 } }];
		const service = new ReconciliationService(new StubRunner(result), fixture.proposals, 'git', highlighter);
		const proposal = await service.createProposal(
			fixture.repository,
			fixture.head,
			'hz',
			[{ kind: 'modified', path: 'hz/change.hz' }]
		);
		const approval = await service.approve(
			fixture.repository,
			proposal.id,
			'Add the synchronized export'
		);
		assert.equal(approval.status, 'committed');
		assert.equal(
			await git(fixture.repository, 'show', 'HEAD:src/keep.ts'),
			`${headSource}export const synced = true;\n`
		);
		assert.equal(
			await readFile(join(fixture.repository, 'src/keep.ts'), 'utf8'),
			`${headSource.replace("value = 'original'", "value = 'manual'")}export const synced = true;\n`
		);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('commit sync takes the reviewed generated metadata instead of merging it', async () => {
	const fixture = await repositoryFixture();
	try {
		const oldSpecification = 'Return the original value.\n';
		await Promise.all([
			writeFile(join(fixture.repository, 'hz/change.hz'), oldSpecification),
			writeFile(join(fixture.repository, 'src/keep.ts'), "export const value = 'original';\n")
		]);
		await persistGeneratedArtifact(fixture.repository, 'hz/change.hz', [], [{
			from: 0, to: oldSpecification.length - 1, category: 'action', text: oldSpecification.trim()
		}]);
		await git(fixture.repository, 'add', '.huzzah/generated/hz/change.hz.json');
		await git(fixture.repository, 'commit', '-m', 'track generated metadata');
		fixture.head = (await git(fixture.repository, 'rev-parse', 'HEAD')).trim();

		const changedSpecification = 'Return the updated value.\n';
		await Promise.all([
			writeFile(join(fixture.repository, 'hz/change.hz'), changedSpecification),
			writeFile(join(fixture.repository, 'src/keep.ts'), "export const value = 'original';\n")
		]);
		await persistGeneratedArtifact(fixture.repository, 'hz/change.hz', [], [{
			from: 0, to: changedSpecification.length - 1, category: 'identifier', text: changedSpecification.trim()
		}]);

		const service = new ReconciliationService(new StubRunner(readyResult()), fixture.proposals, 'git', highlighter);
		const proposal = await service.createProposal(
			fixture.repository,
			fixture.head,
			'hz',
			[{ kind: 'modified', path: 'hz/change.hz' }]
		);
		const approval = await service.approve(
			fixture.repository,
			proposal.id,
			'Update generated metadata safely'
		);
		assert.equal(approval.status, 'committed');
		const artifact = JSON.parse(await git(fixture.repository, 'show', 'HEAD:.huzzah/generated/hz/change.hz.json')) as {
			highlighting: { marks: Array<{ category: string }> };
			sourceMaps: unknown[];
		};
		assert.equal(artifact.highlighting.marks[0]?.category, 'action');
		assert.equal(artifact.sourceMaps.length, 1);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('Git project changes include untracked specifications without staging', async () => {
	const fixture = await repositoryFixture();
	try {
		const repositoryPath = await realpath(fixture.repository);
		await Promise.all([
			writeFile(join(fixture.repository, 'hz/untracked.hz'), 'Not tracked yet.\n'),
			writeFile(join(fixture.repository, 'hz/ignored.hz'), 'Ignored.\n'),
			writeFile(join(fixture.repository, '.gitignore'), 'ignored.txt\nhz/ignored.hz\n')
		]);
		const state = await new GitService().inspectRepository(repositoryPath);
		assert.equal(state.status, 'ready');
		if (state.status === 'ready') {
			assert.deepEqual(
				state.changes.find((change) => change.path === 'hz/untracked.hz'),
				{ kind: 'added', path: 'hz/untracked.hz' }
			);
			assert.equal(state.changes.some((change) => change.path === 'hz/ignored.hz'), false);
		}
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('Git project changes recover an index-only deletion when the tracked file still exists', async () => {
	const fixture = await repositoryFixture();
	try {
		const repositoryPath = await realpath(fixture.repository);
		await git(fixture.repository, 'rm', '--cached', 'hz/change.hz');
		const state = await new GitService().inspectRepository(repositoryPath);
		assert.equal(state.status, 'ready');
		if (state.status !== 'ready') return;
		assert.deepEqual(
			state.changes.find((change) => change.path === 'hz/change.hz'),
			{ kind: 'modified', path: 'hz/change.hz' }
		);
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

test('approves a metadata-only proposal when its mapped source is unchanged', async () => {
	const fixture = await repositoryFixture();
	try {
		const generated = readyResult();
		generated.operations = [];
		generated.mappings[0]!.source = [{ from: { line: 1, column: 0 }, to: { line: 1, column: 30 } }];
		const service = new ReconciliationService(new StubRunner(generated), fixture.proposals, 'git', highlighter);
		const proposal = await service.createProposal(
			fixture.repository,
			fixture.head,
			'hz',
			[{ kind: 'modified', path: 'hz/change.hz' }]
		);
		const result = await service.approve(fixture.repository, proposal.id, proposal.commitMessage);
		assert.equal(result.status, 'committed');
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('approves an added specification after proposal highlighting creates its metadata', async () => {
	const fixture = await repositoryFixture();
	try {
		const specificationPath = 'hz/color.hz';
		await writeFile(join(fixture.repository, specificationPath), 'Set color to blue.\n');
		const result = readyResult();
		result.summary = 'Add the requested color export.';
		result.operations = [{ kind: 'create', path: 'src/color.ts', content: "export const color = 'blue';\n" }];
		result.mappings = [{
			specificationPath,
			sourcePath: 'src/color.ts',
			specification: { from: { line: 1, column: 0 }, to: { line: 1, column: 0 } },
			source: [{ from: { line: 1, column: 0 }, to: { line: 1, column: 0 } }]
		}];
		const service = new ReconciliationService(new StubRunner(result), fixture.proposals, 'git', highlighter);
		const proposal = await service.createProposal(
			fixture.repository,
			fixture.head,
			'hz',
			[{ kind: 'added', path: specificationPath }]
		);

		assert.equal((await loadGeneratedMetadata(fixture.repository, specificationPath)).artifactStatus, 'missing');
		assert.equal(proposal.operations.some((operation) =>
			operation.path === generatedArtifactPath(specificationPath) && operation.kind === 'create'
		), true);
		const approval = await service.approve(fixture.repository, proposal.id, proposal.commitMessage);
		assert.equal(approval.status, 'committed');
		assert.equal(await readFile(join(fixture.repository, 'src/color.ts'), 'utf8'), "export const color = 'blue';\n");
		assert.equal((await loadGeneratedMetadata(fixture.repository, specificationPath)).highlighting.status, 'current');
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('rolls back reviewed files and the ref when approval fails', async () => {
	const fixture = await repositoryFixture();
	try {
		await writeFile(join(fixture.repository, 'src/keep.ts'), "export const value = 'original';\n");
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
		const statusAfterHighlighting = await git(fixture.repository, 'status', '--porcelain=v1', '-z');
		const indexBeforeApproval = await readFile(join(fixture.repository, '.git/index'));
		await assert.rejects(
			service.approve(fixture.repository, proposal.id, proposal.commitMessage),
			/injected approval failure/
		);
		assert.equal((await git(fixture.repository, 'rev-parse', 'HEAD')).trim(), fixture.head);
		assert.equal(await readFile(join(fixture.repository, 'src/keep.ts'), 'utf8'), "export const value = 'original';\n");
		await assert.rejects(readFile(join(fixture.repository, 'src/create.ts')));
		assert.equal(await readFile(join(fixture.repository, 'src/rename.ts'), 'utf8'), 'export const renamed = true;\n');
		assert.equal(await readFile(join(fixture.repository, 'src/delete.ts'), 'utf8'), 'export const obsolete = true;\n');
		assert.ok((await readFile(join(fixture.repository, '.git/index'))).equals(indexBeforeApproval));
		assert.equal(await git(fixture.repository, 'status', '--porcelain=v1', '-z'), statusAfterHighlighting);
		assert.equal((await loadGeneratedMetadata(fixture.repository, 'hz/change.hz')).artifactStatus, 'missing');
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('refuses to reject, re-approve, or refresh a proposal while it is being committed', async () => {
	const fixture = await repositoryFixture();
	try {
		await writeFile(join(fixture.repository, 'src/keep.ts'), "export const value = 'original';\n");
		let proposalId = '';
		let closing: Promise<void> | undefined;
		const service: ReconciliationService = new ReconciliationService(
			new StubRunner(readyResult()),
			fixture.proposals,
			'git',
			highlighter,
			{
				beforeRefUpdate: async () => {
					await assert.rejects(service.reject(fixture.repository, proposalId), /being committed/);
					await assert.rejects(service.approve(fixture.repository, proposalId, 'Again'), /already being committed/);
					await assert.rejects(
						service.retryHighlighting(fixture.repository, proposalId, 'hz/change.hz'),
						/already being committed/
					);
					// Closing the project mid-commit has to wait for the transaction rather than delete its backups.
					closing = service.rejectAll();
				}
			}
		);
		const proposal = await service.createProposal(
			fixture.repository,
			fixture.head,
			'hz',
			[{ kind: 'modified', path: 'hz/change.hz' }]
		);
		proposalId = proposal.id;
		const result = await service.approve(fixture.repository, proposal.id, proposal.commitMessage);
		assert.equal(result.status, 'committed');
		assert.ok(closing);
		await closing;
		assert.notEqual((await git(fixture.repository, 'rev-parse', 'HEAD')).trim(), fixture.head);
		assert.equal(await readFile(join(fixture.repository, 'src/keep.ts'), 'utf8'), "export const value = 'manual-and-synced';\n");
		assert.equal(service.hasActiveSynchronization(fixture.repository), false);
		assert.deepEqual(await readdir(fixture.proposals), []);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('returns a rolled-back proposal to ready so it can be committed again', async () => {
	const fixture = await repositoryFixture();
	try {
		await writeFile(join(fixture.repository, 'src/keep.ts'), "export const value = 'original';\n");
		let failures = 0;
		const service = new ReconciliationService(
			new StubRunner(readyResult()),
			fixture.proposals,
			'git',
			highlighter,
			{ afterRefUpdate: () => { if (failures++ === 0) throw new Error('injected approval failure'); } }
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
		assert.equal(service.hasActiveSynchronization(fixture.repository), true);

		const result = await service.approve(fixture.repository, proposal.id, proposal.commitMessage);
		assert.equal(result.status, 'committed');
		assert.equal(await readFile(join(fixture.repository, 'src/keep.ts'), 'utf8'), "export const value = 'manual-and-synced';\n");
		assert.deepEqual(await readdir(fixture.proposals), []);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('rejecting a proposal abandons an in-flight highlighting retry', async () => {
	const fixture = await repositoryFixture();
	let attempts = 0;
	let markStarted: (() => void) | undefined;
	const started = new Promise<void>((resolve) => { markStarted = resolve; });
	let release: (() => void) | undefined;
	const released = new Promise<void>((resolve) => { release = resolve; });
	const slowHighlighter = {
		async generate(text: string) {
			attempts += 1;
			if (attempts === 1) throw new Error('temporary highlighting failure');
			markStarted?.();
			await released;
			return highlighter.generate(text);
		}
	};
	try {
		const service = new ReconciliationService(new StubRunner(readyResult()), fixture.proposals, 'git', slowHighlighter);
		const proposal = await service.createProposal(
			fixture.repository,
			fixture.head,
			'hz',
			[{ kind: 'modified', path: 'hz/change.hz' }]
		);
		const retry = service.retryHighlighting(fixture.repository, proposal.id, 'hz/change.hz');
		const retryOutcome = assert.rejects(retry, /no longer available/);
		await started;
		await assert.rejects(
			service.approve(fixture.repository, proposal.id, proposal.commitMessage),
			/highlighting to finish/
		);
		await assert.rejects(
			service.retryHighlighting(fixture.repository, proposal.id, 'hz/change.hz'),
			/highlighting to finish/
		);
		await service.reject(fixture.repository, proposal.id);
		assert.deepEqual(await readdir(fixture.proposals), []);
		release?.();
		await retryOutcome;
		assert.deepEqual(await readdir(fixture.proposals), []);
		assert.equal(service.hasActiveSynchronization(fixture.repository), false);
		assert.equal((await git(fixture.repository, 'rev-parse', 'HEAD')).trim(), fixture.head);
	} finally {
		release?.();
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

test('cleans sparse proposal state when reconciliation fails', async () => {
	const fixture = await repositoryFixture();
	try {
		const service = new ReconciliationService(new StubRunner(new Error('model failed')), fixture.proposals, 'git', highlighter);
		await assert.rejects(
			service.createProposal(fixture.repository, fixture.head, 'hz', [{ kind: 'modified', path: 'hz/change.hz' }]),
			/model failed/
		);
		assert.deepEqual(await readdir(fixture.proposals), []);
		assert.equal(await readFile(join(fixture.repository, 'src/keep.ts'), 'utf8'), "export const value = 'manual';\n");
		const liveMetadata = await loadGeneratedMetadata(fixture.repository, 'hz/change.hz');
		assert.equal(liveMetadata.artifactStatus, 'missing');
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
		assert.equal(service.hasActiveSynchronization(fixture.repository), true);
		assert.equal(service.hasActiveSynchronization(join(fixture.root, 'elsewhere')), false);
		await assert.rejects(
			service.regenerateMappings(fixture.repository, 'hz', 'hz/change.hz'),
			/Finish or reject the current synchronization/
		);
		await service.rejectAll();
		assert.equal(service.hasActiveSynchronization(fixture.repository), false);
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
	assert.equal(parsed.commitMessage, 'Update exported value');
	assert.match(parsed.commitDescription, /revised value specification/);
	assert.equal(parsed.operations.length, 4);
	assert.match(parsed.operations[1].content ?? '', /nested: true/);
	assert.equal(parsed.mappings.length, 0);
	assert.equal(parseReconciliationResponse(`Proposal follows:\n${json}\nEnd of proposal.`).operations.length, 4);
	assert.throws(() => parseReconciliationResponse('{"summary":"missing fields"}'), /invalid proposal/);
	assert.throws(() => parseReconciliationResponse('I could not create a proposal.'), /malformed JSON/);
});

test('builds an authoritative mapping prompt with exact line numbering and precise range rules', () => {
	const snapshot: ReconciliationSnapshot = {
		repositoryPath: '/repository',
		repositoryIdentity: { worktree: '/repository', gitDirectory: '/repository/.git' },
		head: 'head',
		config: {
			path: '.huzzah/config.json',
			content: '{"spec_directory":"hz"}\n',
			hash: 'hash',
			specDirectory: 'hz'
		},
		specifications: [{
			change: { kind: 'modified', path: 'hz/main.hz' },
			diff: 'diff',
			content: '\n\nfizz buzz(n)\n  loop n\n    mod 3 ? fizz\n'
		}],
		fileHashes: {}
	};
	const proposal = readyResult();
	proposal.operations = [{
		kind: 'modify',
		path: 'src/main.ts',
		content: 'export function fizzBuzz() {\n  const divBy3 = true;\n}\n'
	}];

	const prompt = buildMappingPrompt(snapshot, proposal);
	assert.match(prompt, /"content": "\\n\\nfizz buzz\(n\)\\n  loop n\\n    mod 3 \? fizz\\n"/);
	assert.match(prompt, /"path": "src\/main.ts"/);
	assert.match(prompt, /"kind": "modify"/);
	assert.match(prompt, /Count specification lines from the complete content below/);
	assert.match(prompt, /separate entry for each source file/);
	assert.match(prompt, /Do not map an entire function, class, or module/);
});

test('builds full-file regeneration prompts with the precise mapping contract', () => {
	const prompt = buildMappingRegenerationPrompt('hz/main.hz', '\nrule one\nrule two\n');
	assert.match(prompt, /"content": "\\nrule one\\nrule two\\n"/);
	assert.match(prompt, /Cover every non-empty line of the specification/);
	assert.match(prompt, /separate entry for each source file/);
	assert.match(prompt, /smallest source range or ranges directly responsible/);
	assert.match(prompt, /Do not map an entire function, class, or module/);
});

test('regenerates complete mappings while preserving current highlighting', async () => {
	const fixture = await repositoryFixture();
	try {
		const specificationPath = 'hz/change.hz';
		const specification = await readFile(join(fixture.repository, specificationPath), 'utf8');
		const originalMapping = {
			specification: { from: { line: 1, column: 0 }, to: { line: 1, column: specification.trimEnd().length } },
			source: [{ from: { line: 1, column: 0 }, to: { line: 1, column: 0 } }]
		};
		await persistGeneratedArtifact(fixture.repository, specificationPath, [{
			path: 'src/rename.ts',
			mappings: [originalMapping]
		}], [{ from: 0, to: specification.trimEnd().length, category: 'action', text: specification.trimEnd() }]);
		const mappingRunner = new StubMappingRunner({
			mappings: [{
				specificationPath,
				sourcePath: 'src/keep.ts',
				specification: { from: { line: 1, column: 0 }, to: { line: 1, column: 0 } },
				source: [{ from: { line: 1, column: 0 }, to: { line: 1, column: 0 } }]
			}],
			model,
			usage
		});
		const service = new ReconciliationService(
			new StubRunner(readyResult()), fixture.proposals, 'git', highlighter, {}, mappingRunner
		);

		const result = await service.regenerateMappings(fixture.repository, 'hz', specificationPath);

		assert.equal(result.metadata.highlighting.status, 'current');
		assert.deepEqual(result.metadata.sourceMaps.map((entry) => entry.path), ['src/keep.ts']);
		assert.equal(result.metadata.sourceMaps[0]?.status, 'current');
		assert.equal(result.metadata.sourceMaps[0]?.mappings?.[0]?.specification.to.column, specification.trimEnd().length);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('preserves the generated artifact when regenerated mappings are incomplete', async () => {
	const fixture = await repositoryFixture();
	try {
		const specificationPath = 'hz/change.hz';
		const specification = 'First behavior.\nSecond behavior.\n';
		await writeFile(join(fixture.repository, specificationPath), specification);
		await persistGeneratedArtifact(fixture.repository, specificationPath, [{
			path: 'src/keep.ts',
			mappings: [1, 2].map((line) => ({
				specification: { from: { line, column: 0 }, to: { line, column: specification.split('\n')[line - 1]!.length } },
				source: [{ from: { line: 1, column: 0 }, to: { line: 1, column: 0 } }]
			}))
		}]);
		const artifactPath = join(fixture.repository, generatedArtifactPath(specificationPath));
		const artifactBefore = await readFile(artifactPath, 'utf8');
		const mappingRunner = new StubMappingRunner({
			mappings: [{
				specificationPath,
				sourcePath: 'src/keep.ts',
				specification: { from: { line: 1, column: 0 }, to: { line: 1, column: 0 } },
				source: [{ from: { line: 1, column: 0 }, to: { line: 1, column: 0 } }]
			}],
			model,
			usage
		});
		const service = new ReconciliationService(
			new StubRunner(readyResult()), fixture.proposals, 'git', highlighter, {}, mappingRunner
		);

		await assert.rejects(
			service.regenerateMappings(fixture.repository, 'hz', specificationPath),
			/unmapped.*line.*2.*Existing mappings were preserved/
		);
		assert.equal(await readFile(artifactPath, 'utf8'), artifactBefore);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('preserves the generated artifact when the specification changes during regeneration', async () => {
	const fixture = await repositoryFixture();
	try {
		const specificationPath = 'hz/change.hz';
		await persistGeneratedArtifact(fixture.repository, specificationPath, []);
		const artifactPath = join(fixture.repository, generatedArtifactPath(specificationPath));
		const artifactBefore = await readFile(artifactPath, 'utf8');
		const mappingRunner = new StubMappingRunner(async () => {
			await writeFile(join(fixture.repository, specificationPath), 'Changed during mapping.\n');
			return { mappings: [], model, usage };
		});
		const service = new ReconciliationService(
			new StubRunner(readyResult()), fixture.proposals, 'git', highlighter, {}, mappingRunner
		);

		await assert.rejects(
			service.regenerateMappings(fixture.repository, 'hz', specificationPath),
			/specification changed.*No mappings were changed/
		);
		assert.equal(await readFile(artifactPath, 'utf8'), artifactBefore);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});

test('preserves the generated artifact when a mapped source changes during regeneration', async () => {
	const fixture = await repositoryFixture();
	try {
		const specificationPath = 'hz/change.hz';
		await persistGeneratedArtifact(fixture.repository, specificationPath, []);
		const artifactPath = join(fixture.repository, generatedArtifactPath(specificationPath));
		const artifactBefore = await readFile(artifactPath, 'utf8');
		const mappingRunner = new StubMappingRunner(async () => {
			await writeFile(join(fixture.repository, 'src/keep.ts'), 'changed during mapping\n');
			return {
				mappings: [{
					specificationPath,
					sourcePath: 'src/keep.ts',
					specification: { from: { line: 1, column: 0 }, to: { line: 1, column: 0 } },
					source: [{ from: { line: 1, column: 0 }, to: { line: 1, column: 0 } }]
				}],
				model,
				usage
			};
		});
		const service = new ReconciliationService(
			new StubRunner(readyResult()), fixture.proposals, 'git', highlighter, {}, mappingRunner
		);

		await assert.rejects(
			service.regenerateMappings(fixture.repository, 'hz', specificationPath),
			/src\/keep\.ts changed.*No mappings were changed/
		);
		assert.equal(await readFile(artifactPath, 'utf8'), artifactBefore);
	} finally {
		await rm(fixture.root, { recursive: true, force: true });
	}
});
