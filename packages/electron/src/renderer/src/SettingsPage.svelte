<script lang="ts">
	import { Check } from '@lucide/svelte';
	import ReasoningControl from './ReasoningControl.svelte';
	import SettingsLabel from './SettingsLabel.svelte';

	let { onDone }: { onDone: () => void } = $props();
</script>

<main class="settings-page" aria-labelledby="settings-title">
	<header class="settings-titlebar">
		<h1 id="settings-title">Settings</h1>
		<button type="button" onclick={onDone}>DONE</button>
	</header>

	<div class="settings-scroll">
		<div class="settings-form">
			<section class="settings-section" aria-labelledby="connections-title">
				<header>
					<h2 id="connections-title">Connections</h2>
					<p>Providers available to Huzzah through environment variables.</p>
				</header>

				<div class="settings-group connection-list">
					<div class="connection-row">
						<strong>Anthropic</strong>
						<span class="connection-key"><code>ANTHROPIC_API_KEY</code><span class="connection-check" role="img" aria-label="Connected"><Check size={13} strokeWidth={2} aria-hidden="true" /></span></span>
					</div>
					<div class="connection-row">
						<strong>OpenAI</strong>
						<span class="connection-key"><code>OPENAI_API_KEY</code><span class="connection-check" role="img" aria-label="Connected"><Check size={13} strokeWidth={2} aria-hidden="true" /></span></span>
					</div>
				</div>
			</section>

			<section class="settings-section" aria-labelledby="reconciliation-title">
				<header>
					<h2 id="reconciliation-title">Reconciliation</h2>
					<p>Proposes code changes when specifications change.</p>
				</header>

				<div class="settings-group">
					<div class="settings-row">
						<SettingsLabel title="Model" description="The model used for this task." />
						<select id="reconciliation-model" aria-label="Reconciliation model">
							<option>Anthropic / Claude Sonnet 4.5</option>
							<option>OpenAI / GPT-5</option>
							<option>Anthropic / Claude Haiku 4.5</option>
						</select>
					</div>
					<div class="settings-row">
						<SettingsLabel title="Reasoning" description="How much time the model spends reasoning." />
						<ReasoningControl initial="high" />
					</div>
				</div>
			</section>

			<section class="settings-section" aria-labelledby="mapping-title">
				<header>
					<h2 id="mapping-title">Source mapping</h2>
					<p>Links specification text to the source code it describes.</p>
				</header>

				<div class="settings-group">
					<div class="settings-row">
						<SettingsLabel title="Model" description="The model used for this task." />
						<select id="mapping-model" aria-label="Source mapping model">
							<option>OpenAI / GPT-5</option>
							<option>Anthropic / Claude Sonnet 4.5</option>
							<option>Anthropic / Claude Haiku 4.5</option>
						</select>
					</div>
					<div class="settings-row">
						<SettingsLabel title="Reasoning" description="How much time the model spends reasoning." />
						<ReasoningControl initial="medium" />
					</div>
				</div>
			</section>

			<section class="settings-section" aria-labelledby="highlighting-title">
				<header>
					<h2 id="highlighting-title">Highlighting</h2>
					<p>Color-codes the meaningful parts of a specification.</p>
				</header>

				<div class="settings-group">
					<div class="settings-row">
						<SettingsLabel title="Model" description="The model used for this task." />
						<select id="highlighting-model" aria-label="Highlighting model">
							<option>Anthropic / Claude Haiku 4.5</option>
							<option>OpenAI / GPT-5</option>
							<option>Anthropic / Claude Sonnet 4.5</option>
						</select>
					</div>
					<div class="settings-row">
						<SettingsLabel title="Reasoning" description="How much time the model spends reasoning." />
						<ReasoningControl initial="low" />
					</div>
				</div>
			</section>

			<section class="settings-section" aria-labelledby="behavior-title">
				<header>
					<h2 id="behavior-title">Behavior</h2>
					<p>Control how Huzzah handles long or interrupted model requests.</p>
				</header>

				<div class="settings-group">
					<div class="settings-row toggle-row">
						<SettingsLabel title="Automatic retries" description="Retry temporary provider and network errors." />
						<input class="toggle" type="checkbox" checked aria-label="Automatic retries" />
					</div>
					<div class="settings-row toggle-row">
						<SettingsLabel title="Automatic compaction" description="Summarize older context when a conversation grows too large." />
						<input class="toggle" type="checkbox" checked aria-label="Automatic compaction" />
					</div>
				</div>
			</section>
		</div>
	</div>
</main>

<style>
	.settings-page {
		display: grid;
		grid-template-rows: 52px minmax(0, 1fr);
		width: 100%;
		height: 100%;
		background: var(--void);
	}
	.settings-titlebar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 0 16px 0 20px;
		border-bottom: 1px solid var(--line);
		background: #10110f;
	}
	.settings-titlebar h1 {
		margin: 0;
		color: var(--text);
		font: 500 13px/1 var(--font-display);
		letter-spacing: -0.01em;
	}
	.settings-titlebar button {
		padding: 7px 10px;
		border: 1px solid var(--line);
		border-radius: 3px;
		background: var(--panel-raised);
		color: var(--text-secondary);
		font: 500 8px/1 var(--font-mono);
		letter-spacing: 0.1em;
	}
	.settings-titlebar button:hover {
		border-color: #3a3b35;
		background: var(--panel-hover);
		color: var(--text);
	}
	.settings-scroll {
		min-height: 0;
		overflow: auto;
		padding: 48px 32px 72px;
		scrollbar-width: thin;
		scrollbar-color: #34362f transparent;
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
		border: 1px solid #34362f;
		border-radius: 3px;
		background-color: #171815;
		background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%2394968e' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
		background-repeat: no-repeat;
		background-position: right 10px center;
		background-size: 12px;
		color: var(--text-secondary);
		cursor: pointer;
		font: 500 10px/1 var(--font-mono);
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
		border: 1px solid #3a3b35;
		border-radius: 10px;
		background: #1c1d1a;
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
		border-color: #8c6d38;
		background: var(--accent-soft);
	}
	.toggle:checked::after {
		transform: translateX(14px);
		background: var(--accent);
	}
	select:focus-visible,
	input:focus-visible {
		outline: 1px solid var(--accent);
		outline-offset: 2px;
	}
	@media (max-width: 720px) {
		.settings-scroll { padding-inline: 22px; }
		.settings-section { grid-template-columns: 1fr; gap: 14px; }
	}
	@media (prefers-reduced-motion: reduce) {
		.settings-page * { transition-duration: 0.01ms !important; }
	}
</style>
