<script lang="ts">
	import { RadioGroup, Tooltip } from 'bits-ui';
	import type { ReasoningLevel } from '../../shared/desktop';

	let { value, onChange }: { value: ReasoningLevel; onChange: (value: ReasoningLevel) => void } = $props();
</script>

<Tooltip.Provider delayDuration={500}>
	<RadioGroup.Root class="reasoning-control" orientation="horizontal" {value} onValueChange={(next) => onChange(next as ReasoningLevel)} aria-label="Reasoning effort">
		<Tooltip.Root>
			<Tooltip.Trigger>
				{#snippet child({ props })}
					<RadioGroup.Item {...props} class="reasoning-option" value="low"><span class="reasoning-mark"></span><span>Low</span></RadioGroup.Item>
				{/snippet}
			</Tooltip.Trigger>
			<Tooltip.Portal to="body">
				<Tooltip.Content class="reasoning-tooltip" side="top" sideOffset={7}>
					Faster responses with lower cost.
				</Tooltip.Content>
			</Tooltip.Portal>
		</Tooltip.Root>
		<Tooltip.Root>
			<Tooltip.Trigger>
				{#snippet child({ props })}
					<RadioGroup.Item {...props} class="reasoning-option" value="medium"><span class="reasoning-mark"></span><span>Medium</span></RadioGroup.Item>
				{/snippet}
			</Tooltip.Trigger>
			<Tooltip.Portal to="body">
				<Tooltip.Content class="reasoning-tooltip" side="top" sideOffset={7}>
					Balances reasoning depth, speed, and cost.
				</Tooltip.Content>
			</Tooltip.Portal>
		</Tooltip.Root>
		<Tooltip.Root>
			<Tooltip.Trigger>
				{#snippet child({ props })}
					<RadioGroup.Item {...props} class="reasoning-option" value="high"><span class="reasoning-mark"></span><span>High</span></RadioGroup.Item>
				{/snippet}
			</Tooltip.Trigger>
			<Tooltip.Portal to="body">
				<Tooltip.Content class="reasoning-tooltip" side="top" sideOffset={7}>
					Deeper reasoning for more complex work.
				</Tooltip.Content>
			</Tooltip.Portal>
		</Tooltip.Root>
	</RadioGroup.Root>
</Tooltip.Provider>

<style>
	:global(.reasoning-control) {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 10px;
		width: 210px;
		height: 30px;
	}
	:global(.reasoning-option) {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 6px;
		min-width: 0;
		padding: 0 6px;
		border: 0;
		background: transparent;
		color: var(--text-secondary);
		cursor: pointer;
		font: 500 11px/1 var(--font-mono);
		transition: color 120ms ease, background 120ms ease;
	}
	:global(.reasoning-option:hover) {
		color: var(--text);
	}
	:global(.reasoning-option[data-state='checked']) {
		background: transparent;
		color: var(--text-secondary);
	}
	:global(.reasoning-mark) {
		position: relative;
		width: 10px;
		height: 10px;
		flex: 0 0 auto;
		border-radius: 50%;
		background: #393a40;
	}
	:global(.reasoning-option[data-state='checked'] .reasoning-mark) {
		background: var(--accent);
	}
	:global(.reasoning-option:focus-visible) {
		position: relative;
		z-index: 1;
		outline: 1px solid var(--accent);
		outline-offset: -1px;
	}
	:global(.reasoning-tooltip) {
		z-index: 1000;
		max-width: 240px;
		padding: 7px 9px;
		border-radius: 3px;
		background: #232427;
		box-shadow: 0 8px 24px rgba(0, 0, 0, 0.38);
		color: var(--text);
		font: 500 11px/1.4 var(--font-display);
	}
</style>
