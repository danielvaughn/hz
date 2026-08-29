<script lang="ts">
	import { Tooltip } from 'bits-ui';

	let { title, description }: { title: string; description: string } = $props();
</script>

<Tooltip.Provider delayDuration={500}>
	<Tooltip.Root>
		<Tooltip.Trigger class="settings-label-trigger" aria-label={`${title}: ${description}`}>
			<strong>{title}</strong>
		</Tooltip.Trigger>
		<Tooltip.Portal to="body">
			<Tooltip.Content class="setting-label-tooltip" side="top" sideOffset={7}>
				{description}
			</Tooltip.Content>
		</Tooltip.Portal>
	</Tooltip.Root>
</Tooltip.Provider>

<style>
	:global(button.settings-label-trigger) {
		display: inline-flex;
		align-items: center;
		justify-self: start;
		padding: 4px 0;
		border: 0;
		background: transparent;
		color: var(--text);
		cursor: default;
	}
	:global(.settings-label-trigger strong) {
		font: 500 12px/1.2 var(--font-display);
	}
	:global(.setting-label-tooltip) {
		z-index: 1000;
		max-width: 240px;
		padding: 7px 9px;
		border-radius: 3px;
		background: #242522;
		box-shadow: 0 8px 24px rgba(0, 0, 0, 0.38);
		color: var(--text);
		font: 500 10px/1.4 var(--font-display);
	}
</style>
