<script lang="ts">
	import { X } from '@lucide/svelte';
	import type { HuzzahHistory } from '../../shared/desktop';

	let { history, loading, error, onClose }: {
		history: HuzzahHistory | null;
		loading: boolean;
		error: string;
		onClose: () => void;
	} = $props();
	let selectedHash = $state<string | null>(null);

	function cost(value: number): string {
		return `$${value.toFixed(value < 0.01 ? 4 : value < 1 ? 3 : 2)}`;
	}

	function date(value: string): string {
		return new Intl.DateTimeFormat(undefined, {
			month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit'
		}).format(new Date(value));
	}
</script>

<button class="history-scrim" aria-label="Close history" onclick={onClose}></button>
<aside class="history-panel" aria-label="Huzzah history">
	<header>
		<h2>History</h2>
		<div class="history-header-actions">
			{#if history}<strong>{cost(history.estimatedCostUsd)}</strong>{/if}
			<button aria-label="Close history" onclick={onClose}><X size={18} strokeWidth={1.5} /></button>
		</div>
	</header>
	{#if loading}
		<div class="history-state">READING GIT HISTORY…</div>
	{:else if error}
		<div class="history-state history-error">{error}</div>
	{:else if !history || history.commits.length === 0}
		<div class="history-state history-empty">No Huzzah-generated changes</div>
	{:else}
		<div class="history-list">
			{#each history.commits as commit (commit.hash)}
				<section class:expanded={selectedHash === commit.hash} class="history-commit">
					<button class="history-commit-summary" onclick={() => selectedHash = selectedHash === commit.hash ? null : commit.hash}>
						<div><strong>{commit.subject}</strong><span>{date(commit.committedAt)} · {commit.shortHash}</span></div>
						<b>{cost(commit.estimatedCostUsd)}</b>
					</button>
					{#if selectedHash === commit.hash}
						<div class="history-runs">
							{#each commit.runs as run}
								<div class="history-run">
									<span>{run.task.toUpperCase()}</span>
									<strong>{run.model.id}</strong>
									<small>{run.model.provider} · {run.usage.tokens.input.toLocaleString()} IN / {run.usage.tokens.output.toLocaleString()} OUT</small>
									<b>{cost(run.usage.estimatedCostUsd)}</b>
								</div>
							{/each}
						</div>
					{/if}
				</section>
			{/each}
		</div>
	{/if}
</aside>

<style>
	.history-scrim { position: fixed; z-index: 29; inset: 38px 0 0; border: 0; background: rgba(5, 6, 5, 0.48); cursor: default; backdrop-filter: blur(1px); }
	.history-panel { position: fixed; z-index: 30; top: 38px; right: 0; bottom: 0; display: grid; grid-template-rows: auto minmax(0, 1fr); width: min(440px, calc(100vw - 80px)); border-left: 1px solid #3b3d36; background: #121310; box-shadow: -24px 0 70px rgba(0, 0, 0, 0.42); }
	header { display: flex; align-items: center; justify-content: space-between; min-height: 76px; padding: 17px 18px 15px 20px; border-bottom: 1px solid var(--line); }
	h2 { margin: 0; color: var(--text); font: 500 14px/1 var(--font-display); }
	.history-header-actions { display: flex; align-items: center; gap: 13px; }
	.history-header-actions > strong { color: #dcb36d; font: 500 14px/1 var(--font-mono); }
	.history-header-actions button { display: grid; place-items: center; width: 30px; height: 30px; border: 0; background: transparent; color: var(--text-muted); cursor: pointer; }
	.history-header-actions button:hover { color: var(--text); }
	.history-state { display: grid; place-items: center; padding: 30px; color: var(--text-muted); font: 11px/1.5 var(--font-mono); letter-spacing: 0.08em; text-align: center; }
	.history-empty { color: var(--text-secondary); font-size: 12px; letter-spacing: 0.03em; }
	.history-error { color: #cf8d7b; }
	.history-list { min-height: 0; overflow-y: auto; }
	.history-commit { border-bottom: 1px solid var(--line-soft); }
	.history-commit.expanded { background: rgba(255, 255, 255, 0.018); }
	.history-commit-summary { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 16px; width: 100%; min-height: 66px; padding: 12px 20px; border: 0; background: transparent; color: inherit; cursor: pointer; text-align: left; }
	.history-commit-summary:hover { background: var(--panel-hover); }
	.history-commit-summary div { min-width: 0; }
	.history-commit-summary strong { display: block; overflow: hidden; color: var(--text); font: 550 11px/1.3 var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }
	.history-commit-summary span { display: block; margin-top: 6px; color: var(--text-muted); font: 11px/1 var(--font-mono); letter-spacing: 0.03em; }
	.history-commit-summary b { color: #cfaa69; font: 600 11px/1 var(--font-mono); }
	.history-runs { padding: 0 20px 14px; }
	.history-run { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 5px 12px; padding: 11px 12px; border-top: 1px solid #30322d; background: #0e0f0d; }
	.history-run + .history-run { margin-top: 5px; }
	.history-run > span { grid-column: 1 / -1; color: var(--accent); font: 700 11px/1 var(--font-mono); letter-spacing: 0.13em; }
	.history-run strong { overflow: hidden; color: var(--text-secondary); font: 500 11px/1.2 var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }
	.history-run small { grid-column: 1; color: var(--text-muted); font: 11px/1.2 var(--font-mono); }
	.history-run b { grid-column: 2; grid-row: 2 / 4; align-self: center; color: #b99760; font: 600 11px/1 var(--font-mono); }
</style>
