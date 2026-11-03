<script lang="ts">
	import type { GeneratedMetadataState, SourceRange } from '../../shared/desktop';
	import ExcerptViewer from './ExcerptViewer.svelte';
	import { fileTypeIconUrl } from './file-icons';
	import { excerptFilesFor, type ExcerptFile, type SourceContent } from './source-excerpts';

	let { specificationPath, metadata, metadataLoading = false, contents, selected, unsavedPaths, mappingShortcut, onOpenFile }: {
		specificationPath: string | null;
		metadata: GeneratedMetadataState | undefined;
		metadataLoading?: boolean;
		contents: Map<string, SourceContent>;
		/** Source ranges linked to the specification cursor, by path. */
		selected: Map<string, SourceRange[]>;
		/** Source files with unsaved edits in the Files view. */
		unsavedPaths: Set<string>;
		mappingShortcut: string;
		onOpenFile: (path: string, line?: number) => void;
	} = $props();

	let files = $derived(excerptFilesFor(metadata));
	// Only the first linked file scrolls, so several cards don't fight over the column.
	let revealPath = $derived(files.find((file) => (selected.get(file.path)?.length ?? 0) > 0)?.path ?? null);

	function directoryOf(path: string): string {
		const index = path.lastIndexOf('/');
		return index < 0 ? '' : path.slice(0, index + 1);
	}

	function nameOf(path: string): string {
		return path.slice(path.lastIndexOf('/') + 1);
	}

	function firstLine(file: ExcerptFile): number | undefined {
		const linked = selected.get(file.path)?.[0];
		if (linked) return linked.from.line;
		return file.status === 'current' || file.status === 'dimmed'
			? Math.min(...file.ranges.map((range) => range.from.line))
			: undefined;
	}
</script>

<section class="source-excerpts" aria-label="Mapped source code">
	{#if !specificationPath}
		<div class="excerpts-empty"><p>Open a specification to see the code it maps to.</p></div>
	{:else if !metadata}
		{#if !metadataLoading}<div class="excerpts-empty"><p>No mapped code yet.</p></div>{/if}
	{:else if metadata.artifactStatus === 'invalid'}
		<div class="excerpts-empty"><p>The mapping data for this spec can’t be read.</p><span>{metadata.message ?? 'Regenerate mappings to replace it.'}</span></div>
	{:else if files.length === 0}
		<div class="excerpts-empty">
			<p>No mapped code yet.</p>
			<span>Sync this spec, or place the cursor in it and press <kbd>{mappingShortcut}</kbd> to map it.</span>
		</div>
	{:else}
		<div class="excerpt-files">
			{#each files as file (file.path)}
				{@const iconUrl = fileTypeIconUrl(file.path)}
				{@const content = contents.get(file.path)}
				{@const linked = selected.get(file.path) ?? []}
				<article class="excerpt-file" class:dimmed={file.status === 'dimmed'} class:linked={linked.length > 0} class:inactive={file.status === 'changed' || file.status === 'unavailable'}>
					<header>
						{#if iconUrl}<img class="excerpt-file-icon" src={iconUrl} alt="" aria-hidden="true" />{/if}
						<span class="excerpt-path" title={file.path}><span class="excerpt-directory">{directoryOf(file.path)}</span><strong>{nameOf(file.path)}</strong></span>
						{#if unsavedPaths.has(file.path)}<span class="excerpt-tag">Unsaved edits</span>{/if}
						{#if file.status === 'dimmed'}<span class="excerpt-tag" title="The spec changed since this code was mapped. Sync to update.">Spec edited</span>{/if}
						{#if file.status !== 'unavailable'}
							<button type="button" class="excerpt-open" onclick={() => onOpenFile(file.path, firstLine(file))}>Open</button>
						{/if}
					</header>
					{#if file.status === 'changed' || file.status === 'unavailable'}
						<p class="excerpt-note">{file.message}</p>
					{:else if !content || content.status === 'loading'}
						<div class="excerpt-loading" aria-hidden="true"><span></span><span></span></div>
					{:else if content.status === 'error'}
						<p class="excerpt-note">{content.message}</p>
					{:else if file.status === 'current' || file.status === 'dimmed'}
						<ExcerptViewer
							path={file.path}
							content={content.content}
							ranges={file.ranges}
							selected={linked}
							reveal={file.path === revealPath}
							onOpenLine={(line) => onOpenFile(file.path, line)}
						/>
					{/if}
				</article>
			{/each}
		</div>
	{/if}
</section>
