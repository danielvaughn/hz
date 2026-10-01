import type { GitState, HuzzahConfigState } from './desktop';

// Every step initialization can take, in the order it takes them.
export const INITIALIZATION_STEPS = [
	'create-repository',
	'create-spec-directory',
	'write-config',
	'commit-config'
] as const;

export type InitializationStep = (typeof INITIALIZATION_STEPS)[number];

export type InitializationPlan =
	| { status: 'pending' }
	| { status: 'complete' }
	| { status: 'required'; steps: InitializationStep[] }
	| { status: 'blocked'; reason: 'git-unavailable' }
	| { status: 'blocked'; reason: 'wrong-root'; repositoryRoot: string }
	| { status: 'blocked'; reason: 'invalid-config'; message: string };

// The single source of truth for what initialization will do, shared by the main process
// (which performs the steps) and the renderer (which lists them before the user confirms).
export function initializationPlan(config: HuzzahConfigState, git: GitState): InitializationPlan {
	if (config.status === 'loading' || git.status === 'loading') return { status: 'pending' };
	if (git.status === 'unavailable') return { status: 'blocked', reason: 'git-unavailable' };
	if (git.status === 'wrong-root') {
		return { status: 'blocked', reason: 'wrong-root', repositoryRoot: git.repositoryRoot };
	}
	if (config.status === 'invalid') {
		return { status: 'blocked', reason: 'invalid-config', message: config.message };
	}
	const steps: InitializationStep[] = [];
	if (git.status === 'not-repository') steps.push('create-repository');
	if (config.status === 'missing') steps.push('create-spec-directory', 'write-config');
	// Synchronization diffs against HEAD, so a repository without commits needs a first one.
	if (git.status === 'not-repository' || git.status === 'missing-head') steps.push('commit-config');
	return steps.length > 0 ? { status: 'required', steps } : { status: 'complete' };
}
