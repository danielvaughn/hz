import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import type { HistoryCommit, HistoryRun, HuzzahHistory, InferenceUsage } from '../shared/desktop';

const execFileAsync = promisify(execFile);

export type GitFileChange =
	| { kind: 'added' | 'modified' | 'deleted'; path: string }
	| { kind: 'renamed'; path: string; oldPath: string };

export type GitRepositoryState =
	| { status: 'ready'; repositoryRoot: string; head: string; changes: GitFileChange[] }
	| { status: 'not-repository' }
	| { status: 'wrong-root'; repositoryRoot: string }
	| { status: 'missing-head'; repositoryRoot: string }
	| { status: 'unavailable' }
	| { status: 'error'; message: string };

type CommandFailure = Error & {
	code?: string | number;
	stderr?: string;
};

export class GitService {
	private readonly executable: string;
	private readonly timeoutMs: number;

	constructor(executable = 'git', timeoutMs = 10_000) {
		this.executable = executable;
		this.timeoutMs = timeoutMs;
	}

	async inspectRepository(repositoryPath: string): Promise<GitRepositoryState> {
		let root: string;
		try {
			root = (await this.run(repositoryPath, ['rev-parse', '--show-toplevel'])).trim();
		} catch (error) {
			return this.classifyRepositoryError(error);
		}

		if (resolve(root) !== resolve(repositoryPath)) {
			return { status: 'wrong-root', repositoryRoot: root };
		}

		let head: string;
		try {
			head = (await this.run(repositoryPath, ['rev-parse', '--verify', 'HEAD'])).trim();
		} catch (error) {
			if (this.isUnavailable(error)) return { status: 'unavailable' };
			return { status: 'missing-head', repositoryRoot: root };
		}

		try {
			const [trackedOutput, untrackedOutput] = await Promise.all([
				this.run(repositoryPath, [
					'diff',
					'--no-ext-diff',
					'--name-status',
					'-z',
					'--find-renames',
					'HEAD',
					'--'
				]),
				this.run(repositoryPath, ['ls-files', '--others', '--exclude-standard', '-z', '--'])
			]);
			const trackedChanges = await this.normalizeIndexOnlyDeletions(
				repositoryPath,
				this.parseNameStatus(trackedOutput)
			);
			const untrackedChanges: GitFileChange[] = untrackedOutput
				.split('\0')
				.filter(Boolean)
				.map((path) => ({ kind: 'added', path }));
			const changes = [...trackedChanges, ...untrackedChanges];
			return { status: 'ready', repositoryRoot: root, head, changes };
		} catch (error) {
			if (this.isUnavailable(error)) return { status: 'unavailable' };
			return { status: 'error', message: this.errorMessage(error) };
		}
	}

	async getHuzzahHistory(repositoryPath: string): Promise<HuzzahHistory> {
		const output = await this.run(repositoryPath, [
			'log',
			'--max-count=1000',
			'--format=%x1e%H%x1f%aI%x1f%s%x1f%B'
		]);
		const commits = output.split('\x1e').flatMap((record): HistoryCommit[] => {
			if (!record) return [];
			const fields = record.replace(/^\n/, '').split('\x1f');
			if (fields.length !== 4) return [];
			const [hash, committedAt, subject, body] = fields;
			const runs = this.historyRuns(body);
			if (!hash || !committedAt || !subject || !runs) return [];
			return [{
				hash,
				shortHash: hash.slice(0, 7),
				committedAt,
				subject,
				runs,
				estimatedCostUsd: runs.reduce((total, run) => total + run.usage.estimatedCostUsd, 0)
			}];
		});
		return {
			commits,
			estimatedCostUsd: commits.reduce((total, commit) => total + commit.estimatedCostUsd, 0)
		};
	}

	async initializeRepository(repositoryPath: string): Promise<void> {
		try {
			await this.run(repositoryPath, ['init']);
		} catch (error) {
			throw new Error(this.errorMessage(error));
		}
	}

	// Commits exactly the given paths, leaving anything else staged or untracked as it was.
	async commitPaths(repositoryPath: string, paths: string[], message: string): Promise<void> {
		try {
			await this.run(repositoryPath, ['add', '--', ...paths]);
			await this.run(repositoryPath, ['commit', '--only', '-m', message, '--', ...paths]);
		} catch (error) {
			throw new Error(this.errorMessage(error));
		}
	}

	private historyRuns(body: string): HistoryRun[] | null {
		const paragraphs = body.trimEnd().split(/\r?\n\r?\n/);
		const trailers = paragraphs.at(-1)?.split(/\r?\n/) ?? [];
		if (trailers[0] !== 'HZ-Version: 1' || !trailers[1]?.startsWith('HZ-Reconciliation: ')) return null;
		const runs: HistoryRun[] = [];
		for (const [index, trailer] of trailers.entries()) {
			if (index === 0) continue;
			const match = /^HZ-(Reconciliation|Highlighting): (.+)$/.exec(trailer);
			if (!match || (index > 1 && match[1] === 'Reconciliation')) return null;
			const run = this.historyRun(match[1].toLowerCase() as HistoryRun['task'], match[2]);
			if (!run) return null;
			runs.push(run);
		}
		return runs;
	}

	private historyRun(task: HistoryRun['task'], value: string): HistoryRun | null {
		const [provider, id, inputText, outputText, costText, ...extra] = value.split(',');
		const input = Number(inputText);
		const output = Number(outputText);
		const estimatedCostUsd = Number(costText);
		if (!provider || !id || extra.length > 0 || !Number.isSafeInteger(input) || input < 0 ||
			!Number.isSafeInteger(output) || output < 0 || !Number.isFinite(estimatedCostUsd) || estimatedCostUsd < 0) return null;
		const usage: InferenceUsage = {
			tokens: { input, output, total: input + output },
			estimatedCostUsd
		};
		return { task, model: { provider, id }, usage };
	}

	private async normalizeIndexOnlyDeletions(
		repositoryPath: string,
		changes: GitFileChange[]
	): Promise<GitFileChange[]> {
		return Promise.all(changes.map(async (change) => {
			if (change.kind !== 'deleted') return change;
			try {
				await lstat(resolve(repositoryPath, change.path));
				// A path cannot be deleted from the working tree while it still exists.
				// This state occurs when HEAD advances but the live index does not: Git
				// ignores the now-untracked replacement and otherwise reports a deletion.
				return { kind: 'modified' as const, path: change.path };
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return change;
				throw error;
			}
		}));
	}

	private async run(repositoryPath: string, args: string[]): Promise<string> {
		const result = await execFileAsync(this.executable, ['-C', repositoryPath, ...args], {
			encoding: 'utf8',
			maxBuffer: 16 * 1024 * 1024,
			timeout: this.timeoutMs,
			windowsHide: true
		});
		return result.stdout;
	}

	private parseNameStatus(output: string): GitFileChange[] {
		const fields = output.split('\0');
		if (fields.at(-1) === '') fields.pop();
		const changes: GitFileChange[] = [];
		for (let index = 0; index < fields.length; ) {
			const status = fields[index++];
			if (!status) break;
			const code = status[0];
			if (code === 'R' || code === 'C') {
				const oldPath = fields[index++];
				const path = fields[index++];
				if (!oldPath || !path) throw new Error('Git returned an incomplete rename record.');
				changes.push(code === 'R' ? { kind: 'renamed', oldPath, path } : { kind: 'added', path });
				continue;
			}
			const path = fields[index++];
			if (!path) throw new Error('Git returned an incomplete file status record.');
			if (code === 'A') changes.push({ kind: 'added', path });
			else if (code === 'D') changes.push({ kind: 'deleted', path });
			else changes.push({ kind: 'modified', path });
		}
		return changes;
	}

	private classifyRepositoryError(error: unknown): GitRepositoryState {
		if (this.isUnavailable(error)) return { status: 'unavailable' };
		const failure = error as CommandFailure;
		if (failure.stderr?.toLowerCase().includes('not a git repository')) {
			return { status: 'not-repository' };
		}
		return { status: 'error', message: this.errorMessage(error) };
	}

	private isUnavailable(error: unknown): boolean {
		return (error as CommandFailure).code === 'ENOENT';
	}

	private errorMessage(error: unknown): string {
		const failure = error as CommandFailure;
		const stderr = failure.stderr?.trim();
		if (stderr) return stderr.replace(/^fatal:\s*/i, '');
		return error instanceof Error ? error.message : 'Git status could not be read.';
	}
}
