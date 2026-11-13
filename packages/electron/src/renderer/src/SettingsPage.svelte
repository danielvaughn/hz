<script lang="ts">
	import { onMount } from 'svelte';
	import { Check, X } from '@lucide/svelte';
	import type { AgentTask, ReasoningLevel, SettingsModel, SettingsState } from '../../shared/desktop';
	import ReasoningControl from './ReasoningControl.svelte';
	import SettingsLabel from './SettingsLabel.svelte';

	let { onDone }: { onDone: () => void } = $props();
	let settingsState = $state<SettingsState | null>(null);
	let error = $state('');
	let saveQueue = Promise.resolve();

	const taskSections: Array<{ task: AgentTask; title: string; description: string }> = [
		{ task: 'reconciliation', title: 'Reconciliation', description: 'Proposes code changes when specifications change.' },
		{ task: 'mapping', title: 'Source mapping', description: 'Links specification text to the source code it describes.' },
		{ task: 'highlighting', title: 'Highlighting', description: 'Color-codes the meaningful parts of a specification.' }
	];

	function modelValue(model: SettingsModel): string {
		return JSON.stringify([model.provider, model.id]);
	}

	function providerName(provider: string): string {
		return settingsState?.connections.find((connection) => connection.provider === provider)?.name ?? provider;
	}

	function save(): void {
		if (!settingsState?.project) return;
		const request = {
			repositoryPath: settingsState.project.repositoryPath,
			settings: {
				tasks: structuredClone(settingsState.project.tasks),
				retryEnabled: settingsState.project.retryEnabled,
				compactionEnabled: settingsState.project.compactionEnabled
			}
		};
		error = '';
		saveQueue = saveQueue.then(async () => {
			await window.desktop.updateProjectSettings(request);
		}).catch((reason) => { error = reason instanceof Error ? reason.message : 'Settings could not be saved.'; });
	}

	function selectModel(task: AgentTask, value: string): void {
		if (!settingsState?.project) return;
		const [provider, model] = JSON.parse(value) as [string, string];
		settingsState.project.tasks[task].provider = provider;
		settingsState.project.tasks[task].model = model;
		save();
	}

	function selectReasoning(task: AgentTask, value: ReasoningLevel): void {
		if (!settingsState?.project) return;
		settingsState.project.tasks[task].reasoning = value;
		save();
	}

	onMount(() => {
		void window.desktop.getSettings().then((settings) => { settingsState = settings; }).catch((reason) => {
			error = reason instanceof Error ? reason.message : 'Settings could not be loaded.';
		});
	});
</script>

<main class="settings-page" aria-labelledby="settings-title">
	<header class="settings-titlebar">
		<h1 id="settings-title">Settings</h1>
		<button type="button" aria-label="Close settings" onclick={onDone}>
			<X size={14} strokeWidth={1.75} aria-hidden="true" />
		</button>
	</header>

	<div class="settings-scroll">
		<div class="settings-form">
			<section class="settings-section" aria-labelledby="connections-title">
				<header>
					<h2 id="connections-title">Connections</h2>
					<p>Providers available to Huzzah through environment variables or pi's models.json.</p>
				</header>

				{#if settingsState?.connections.length}
					<div class="settings-group connection-list">
						{#each settingsState.connections as connection (connection.provider)}
							<div class="connection-row">
								<strong>{connection.name}</strong>
								<span class="connection-key"><code>{connection.environmentVariable}</code><span class="connection-check" role="img" aria-label="Connected"><Check size={13} strokeWidth={2} aria-hidden="true" /></span></span>
							</div>
						{/each}
					</div>
				{:else if settingsState}
					<p class="settings-empty">No providers are connected.</p>
				{/if}
			</section>

			{#each taskSections as section (section.task)}
				<section class="settings-section" aria-labelledby={`${section.task}-title`}>
					<header>
						<h2 id={`${section.task}-title`}>{section.title}</h2>
						<p>{section.description}</p>
					</header>

					<div class="settings-group">
						<div class="settings-row">
							<SettingsLabel title="Model" description="The model used for this task." />
							<select
								id={`${section.task}-model`}
								aria-label={`${section.title} model`}
								disabled={!settingsState?.project || settingsState.models.length === 0}
								value={settingsState?.project ? modelValue({ provider: settingsState.project.tasks[section.task].provider, id: settingsState.project.tasks[section.task].model, name: '' }) : ''}
								onchange={(event) => selectModel(section.task, event.currentTarget.value)}
							>
								{#if !settingsState?.models.length}<option value="">No connected models</option>{/if}
								{#each settingsState?.models ?? [] as model (`${model.provider}:${model.id}`)}
									<option value={modelValue(model)}>{providerName(model.provider)} / {model.name}</option>
								{/each}
							</select>
						</div>
						<div class="settings-row">
							<SettingsLabel title="Reasoning" description="How much time the model spends reasoning." />
							{#if settingsState?.project}
								<ReasoningControl value={settingsState.project.tasks[section.task].reasoning} onChange={(value) => selectReasoning(section.task, value)} />
							{/if}
						</div>
					</div>
				</section>
			{/each}

			<section class="settings-section" aria-labelledby="behavior-title">
				<header>
					<h2 id="behavior-title">Behavior</h2>
					<p>Control how Huzzah handles long or interrupted model requests.</p>
				</header>

				<div class="settings-group">
					<div class="settings-row toggle-row">
						<SettingsLabel title="Automatic retries" description="Retry temporary provider and network errors." />
						<input class="toggle" type="checkbox" checked={settingsState?.project?.retryEnabled ?? false} disabled={!settingsState?.project} onchange={(event) => { if (settingsState?.project) { settingsState.project.retryEnabled = event.currentTarget.checked; save(); } }} aria-label="Automatic retries" />
					</div>
					<div class="settings-row toggle-row">
						<SettingsLabel title="Automatic compaction" description="Summarize older context when a conversation grows too large." />
						<input class="toggle" type="checkbox" checked={settingsState?.project?.compactionEnabled ?? false} disabled={!settingsState?.project} onchange={(event) => { if (settingsState?.project) { settingsState.project.compactionEnabled = event.currentTarget.checked; save(); } }} aria-label="Automatic compaction" />
					</div>
				</div>
			</section>
			{#if settingsState && !settingsState.project}<p class="settings-error">Open a project to configure task settings.</p>{/if}
			{#if error}<p class="settings-error" role="alert">{error}</p>{/if}
		</div>
	</div>
</main>

<style>
	.settings-page {
		display: grid;
		grid-template-rows: 38px minmax(0, 1fr);
		width: 100%;
		height: 100%;
		background: var(--void);
	}
	.settings-titlebar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 0 16px 0 var(--traffic-light-inset);
		border-bottom: 1px solid var(--line);
		background: #0f1013;
		-webkit-app-region: drag;
	}
	.settings-titlebar h1 {
		margin: 0;
		color: var(--text);
		font: 500 13px/1 var(--font-display);
		letter-spacing: -0.01em;
	}
	.settings-titlebar button {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 26px;
		height: 26px;
		padding: 0;
		border: 1px solid var(--line);
		border-radius: 50%;
		background: var(--panel-raised);
		color: var(--text-secondary);
		cursor: pointer;
		-webkit-app-region: no-drag;
	}
	.settings-titlebar button:hover {
		border-color: #393a40;
		background: var(--panel-hover);
		color: var(--text);
	}
	.settings-scroll {
		min-height: 0;
		overflow: auto;
		padding: 48px 32px 72px;
		scrollbar-width: thin;
		scrollbar-color: #34353b transparent;
	}
	.settings-form {
		display: grid;
		gap: 44px;
		width: min(100%, 780px);
		margin: 0 auto;
	}
	.settings-section {
		display: grid;
		grid-template-columns: 190px minmax(0, 1fr);
		gap: 28px;
		align-items: start;
	}
	.settings-section > header {
		padding-top: 3px;
	}
	.settings-section h2 {
		margin: 0 0 7px;
		color: var(--text);
		font: 500 14px/1.2 var(--font-display);
	}
	.settings-section header p {
		margin: 0;
		color: var(--text-secondary);
		font: 400 14px/1.55 var(--font-display);
	}
	.settings-group {
		min-width: 0;
		margin: 0;
		padding: 0;
		border: 1px solid var(--line);
		border-radius: 4px;
		background: var(--panel);
	}
	.settings-empty,
	.settings-error {
		margin: 3px 0 0;
		color: var(--text-secondary);
		font: 400 12px/1.5 var(--font-display);
	}
	.settings-error {
		grid-column: 2;
		color: #c58b80;
	}
	.settings-row {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(160px, 210px);
		align-items: center;
		gap: 24px;
		min-height: 66px;
		padding: 12px 14px 12px 16px;
		border-bottom: 1px solid var(--line-soft);
	}
	.settings-row:last-child {
		border-bottom: 0;
	}
	.connection-row strong {
		color: var(--text);
		font: 500 12px/1.2 var(--font-display);
	}
	.settings-row select {
		appearance: none;
		width: 100%;
		height: 30px;
		padding: 0 32px 0 9px;
		border: 1px solid #34353b;
		border-radius: 3px;
		background-color: #16171a;
		background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%2393959b' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
		background-repeat: no-repeat;
		background-position: right 10px center;
		background-size: 12px;
		color: var(--text-secondary);
		cursor: pointer;
		font: 500 11px/1 var(--font-mono);
	}
	.settings-row select:disabled,
	.toggle:disabled {
		cursor: default;
		opacity: 0.5;
	}
	.connection-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 24px;
		min-height: 58px;
		padding: 11px 16px;
		border-bottom: 1px solid var(--line-soft);
	}
	.connection-row:last-child {
		border-bottom: 0;
	}
	.connection-key {
		display: inline-flex;
		align-items: center;
		gap: 10px;
		flex: 0 0 auto;
	}
	.connection-key code {
		color: var(--text-secondary);
		font: 500 12px/1 var(--font-mono);
		letter-spacing: 0.02em;
	}
	.connection-check {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 18px;
		height: 18px;
		border-radius: 50%;
		background: rgba(143, 166, 109, 0.11);
		color: #a7b98b;
	}
	.toggle-row {
		grid-template-columns: minmax(0, 1fr) auto;
	}
	.toggle {
		appearance: none;
		position: relative;
		width: 32px;
		height: 18px;
		margin: 0;
		border: 1px solid #393a40;
		border-radius: 10px;
		background: #1b1c1f;
		cursor: pointer;
		transition: background 120ms ease, border-color 120ms ease;
	}
	.toggle::after {
		position: absolute;
		top: 3px;
		left: 3px;
		width: 10px;
		height: 10px;
		border-radius: 50%;
		background: var(--text-muted);
		content: '';
		transition: transform 120ms ease, background 120ms ease;
	}
	.toggle:checked {
		border-color: #38618c;
		background: var(--accent-soft);
	}
	.toggle:checked::after {
		transform: translateX(14px);
		background: var(--accent);
	}
	.settings-titlebar button:focus-visible,
	select:focus-visible,
	input:focus-visible {
		outline: 1px solid var(--accent);
		outline-offset: 2px;
	}
	@media (max-width: 720px) {
		.settings-scroll { padding-inline: 22px; }
		.settings-section { grid-template-columns: 1fr; gap: 14px; }
		.settings-error { grid-column: 1; }
	}
	@media (prefers-reduced-motion: reduce) {
		.settings-page * { transition-duration: 0.01ms !important; }
	}
</style>
