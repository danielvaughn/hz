<script lang="ts">
	import { onDestroy, type Snippet } from 'svelte';
	import { Popover, Tooltip } from 'bits-ui';
	import { ChevronRight, ChevronsLeftRight, Coins, File as FileIcon, Folder, TriangleAlert } from '@lucide/svelte';
	import type {
		ProposalFileOperation,
		ReviewProposal
	} from '../../shared/desktop';

	type ReviewTreeNode =
		| { type: 'directory'; name: string; path: string; children: ReviewTreeNode[] }
		| { type: 'file'; name: string; path: string; file: ProposalFileOperation };
	type VisibleReviewTreeNode = ReviewTreeNode & { depth: number };

	let { proposal, loading = false, onReject, onApprove, onRetry, onRetryHighlighting, onSelectFile }: {
		proposal: ReviewProposal;
		loading?: boolean;
		onReject: () => void;
		onApprove: (commitMessage: string, commitDescription: string) => void;
		onRetry: () => void;
		onRetryHighlighting: (specificationPath: string) => void;
		onSelectFile: (file: ProposalFileOperation) => void;
	} = $props();

	let selectedId = $state('');
	let commitMessage = $state('');
	let commitDescription = $state('');
	let initializedProposalId = $state('');
	let expandedReviewPaths = $state(new Set<string>());
	let reviewTreeWidth = $state(180);
	let resizingReviewTree = $state(false);
	let reviewTreeBounds: { left: number; width: number } | null = null;

	let readyProposal = $derived(proposal.status === 'ready' ? proposal : null);
	let sourceFiles = $derived(readyProposal?.operations.filter((file) => !file.generatedMetadata) ?? []);
	let selected = $derived(sourceFiles.find((file) => file.id === selectedId) ?? sourceFiles[0] ?? null);
	let failedHighlighting = $derived(readyProposal?.highlighting.filter((result) => result.status === 'error') ?? []);
	let additions = $derived(sourceFiles.reduce((sum, file) => sum + file.additions, 0));
	let deletions = $derived(sourceFiles.reduce((sum, file) => sum + file.deletions, 0));
	let reviewTree = $derived(buildReviewTree(sourceFiles));
	let visibleReviewTree = $derived(flattenReviewTree(reviewTree, expandedReviewPaths));

	$effect(() => {
		if (!readyProposal || readyProposal.id === initializedProposalId) return;
		initializedProposalId = readyProposal.id;
		const initialFile = sourceFiles[0];
		selectedId = initialFile?.id ?? '';
		if (initialFile) onSelectFile(initialFile);
		commitMessage = readyProposal.commitMessage;
		commitDescription = readyProposal.commitDescription;
		expandedReviewPaths = new Set(collectReviewDirectories(buildReviewTree(sourceFiles)));
	});

	function commonDirectory(files: ProposalFileOperation[]): string[] {
		if (files.length === 0) return [];
		const directories = files.map((file) => file.path.split('/').slice(0, -1));
		return directories[0].filter((segment, index) => directories.every((directory) => directory[index] === segment));
	}

	function buildReviewTree(files: ProposalFileOperation[]): ReviewTreeNode[] {
		const root: Extract<ReviewTreeNode, { type: 'directory' }> = { type: 'directory', name: '', path: '', children: [] };
		for (const file of files) {
			const segments = file.path.split('/');
			let directory = root;
			for (let index = 0; index < segments.length - 1; index += 1) {
				const path = segments.slice(0, index + 1).join('/');
				let child = directory.children.find((node): node is Extract<ReviewTreeNode, { type: 'directory' }> => node.type === 'directory' && node.path === path);
				if (!child) {
					child = { type: 'directory', name: segments[index], path, children: [] };
					directory.children.push(child);
				}
				directory = child;
			}
			directory.children.push({ type: 'file', name: segments.at(-1) ?? file.path, path: file.path, file });
		}
		const sort = (nodes: ReviewTreeNode[]): void => {
			nodes.sort((left, right) => left.type === right.type ? left.name.localeCompare(right.name) : left.type === 'directory' ? -1 : 1);
			for (const node of nodes) if (node.type === 'directory') sort(node.children);
		};
		sort(root.children);
		const commonPath = commonDirectory(files).join('/');
		if (!commonPath) return root.children;
		let current: ReviewTreeNode | undefined;
		let children = root.children;
		for (const segment of commonPath.split('/')) {
			current = children.find((node) => node.type === 'directory' && node.name === segment);
			if (!current || current.type !== 'directory') return root.children;
			children = current.children;
		}
		return current ? [current] : root.children;
	}

	function collectReviewDirectories(nodes: ReviewTreeNode[]): string[] {
		return nodes.flatMap((node) => node.type === 'directory' ? [node.path, ...collectReviewDirectories(node.children)] : []);
	}

	function flattenReviewTree(nodes: ReviewTreeNode[], expanded: Set<string>, depth = 0): VisibleReviewTreeNode[] {
		return nodes.flatMap((node) => [
			{ ...node, depth } as VisibleReviewTreeNode,
			...(node.type === 'directory' && expanded.has(node.path) ? flattenReviewTree(node.children, expanded, depth + 1) : [])
		]);
	}

	function toggleReviewDirectory(path: string): void {
		const next = new Set(expandedReviewPaths);
		if (next.has(path)) next.delete(path);
		else next.add(path);
		expandedReviewPaths = next;
	}

	function selectReviewFile(file: ProposalFileOperation): void {
		selectedId = file.id;
		onSelectFile(file);
	}

	function beginReviewTreeResize(event: PointerEvent): void {
		event.preventDefault();
		const bounds = (event.currentTarget as HTMLElement).parentElement?.getBoundingClientRect();
		if (!bounds) return;
		reviewTreeBounds = { left: bounds.left, width: bounds.width };
		resizingReviewTree = true;
		document.body.classList.add('layout-resizing');
		window.addEventListener('pointermove', resizeReviewTree);
		window.addEventListener('pointerup', finishReviewTreeResize, { once: true });
	}

	function resizeReviewTree(event: PointerEvent): void {
		if (!reviewTreeBounds) return;
		const maximum = Math.max(130, reviewTreeBounds.width - 220);
		reviewTreeWidth = Math.min(maximum, Math.max(130, event.clientX - reviewTreeBounds.left));
	}

	function finishReviewTreeResize(): void {
		resizingReviewTree = false;
		reviewTreeBounds = null;
		document.body.classList.remove('layout-resizing');
		window.removeEventListener('pointermove', resizeReviewTree);
		window.removeEventListener('pointerup', finishReviewTreeResize);
	}

	function resizeReviewTreeWithKeyboard(event: KeyboardEvent): void {
		if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
		event.preventDefault();
		const containerWidth = (event.currentTarget as HTMLElement).parentElement?.getBoundingClientRect().width ?? 600;
		const maximum = Math.max(130, containerWidth - 220);
		reviewTreeWidth = Math.min(maximum, Math.max(130, reviewTreeWidth + (event.key === 'ArrowLeft' ? -10 : 10)));
	}

	function navigateDiff(event: KeyboardEvent & { currentTarget: HTMLDivElement }): void {
		if (event.key === 'Home') event.currentTarget.scrollTo({ top: 0 });
		if (event.key === 'End') event.currentTarget.scrollTo({ top: event.currentTarget.scrollHeight });
	}

	onDestroy(() => {
		finishReviewTreeResize();
	});
</script>

{#snippet countPill(description: string, body: Snippet)}
	<Tooltip.Root>
		<Tooltip.Trigger>
			{#snippet child({ props })}<span {...props} class="review-pill">{@render body()}</span>{/snippet}
		</Tooltip.Trigger>
		<Tooltip.Portal to="body">
			<Tooltip.Content class="review-tooltip" side="top" sideOffset={7}>{description}</Tooltip.Content>
		</Tooltip.Portal>
	</Tooltip.Root>
{/snippet}

{#snippet notePill(noun: string, items: string[], warning: boolean)}
	<Popover.Root>
		<Popover.Trigger class={`review-pill review-note-pill${warning && items.length > 0 ? ' warning' : ''}`} disabled={items.length === 0}>
			{items.length} {items.length === 1 ? noun : `${noun}s`}
		</Popover.Trigger>
		<Popover.Portal to="body">
			<Popover.Content class="review-popover" side="top" align="end" sideOffset={8} collisionPadding={12}>
				<ul>{#each items as item}<li>{item}</li>{/each}</ul>
			</Popover.Content>
		</Popover.Portal>
	</Popover.Root>
{/snippet}

<section class="review-panel" aria-label="Source synchronization review">
	{#if loading}
		<div class="review-loading" aria-live="polite"><span></span><strong>RECONCILING PROJECT</strong><small>Inspecting changed specifications and current source…</small></div>
	{:else if proposal.status === 'error' || proposal.status === 'stale'}
		<div class="review-error" role="alert">
			<h3><TriangleAlert class="error-glyph" size={19} strokeWidth={1.75} aria-hidden="true" />{proposal.title}</h3>
			<p>{proposal.message}</p>
			{#if proposal.status === 'stale'}<ul>{#each proposal.reasons as reason}<li>{reason}</li>{/each}</ul>{/if}
			<small>0 SOURCE FILES CHANGED</small>
			{#if proposal.status === 'error' && proposal.retryable}<button onclick={onRetry}>TRY AGAIN</button>{/if}
			{#if proposal.status === 'stale'}<button onclick={onReject}>DISMISS</button>{/if}
		</div>
	{:else}
		<div class="review-files-and-diff" style={`grid-template-columns: ${reviewTreeWidth}px 0px minmax(0, 1fr)`}>
			<nav class="affected-files sidebar" aria-label="Affected files">
				<div class="file-tree">
					{#each visibleReviewTree as node (node.path)}
						<button
							class:active={node.type === 'file' && selected?.id === node.file.id}
							class="tree-row"
							style={`--depth: ${node.depth}`}
							title={node.path}
							onclick={() => node.type === 'directory' ? toggleReviewDirectory(node.path) : selectReviewFile(node.file)}
						>
							{#if node.type === 'directory'}<ChevronRight class={`tree-chevron${expandedReviewPaths.has(node.path) ? ' expanded' : ''}`} size={12} strokeWidth={1.5} aria-hidden="true" /><Folder class="tree-icon" size={13} strokeWidth={1.5} aria-hidden="true" />{:else}<span class="tree-spacer"></span><FileIcon class="tree-icon" size={13} strokeWidth={1.5} aria-hidden="true" />{/if}
							<span class="tree-name">{node.name}</span>{#if node.type === 'file'}<small class={`operation-kind ${node.file.kind}`}>{node.file.kind.toUpperCase()}</small>{/if}
						</button>
					{/each}
				</div>
			</nav>
			<button
				class:dragging={resizingReviewTree}
				class="column-resize navigator-resize review-tree-resize"
				type="button"
				aria-label="Resize review file tree"
				title="Drag to resize review file tree"
				onpointerdown={beginReviewTreeResize}
				onkeydown={resizeReviewTreeWithKeyboard}
				ondblclick={() => reviewTreeWidth = 180}
			><span></span><ChevronsLeftRight class="resize-icon" size={16} strokeWidth={1.75} aria-hidden="true" /></button>

			<section class="proposal-diff" aria-label="Selected file diff">
				{#if selected}
					<header>
						<div><strong>{selected.path}</strong>{#if selected.oldPath}<small>FROM {selected.oldPath}</small>{/if}</div>
						<span class="diff-totals"><i>+{selected.additions}</i><b>−{selected.deletions}</b></span>
					</header>
					{#if selected.binary}
						<div class="binary-diff"><span>01</span><strong>Binary file</strong><p>A complete text diff is unavailable. The path and operation are included in the reviewed proposal.</p></div>
					{:else if selected.diff.length > 0}
						<div class="diff-lines" role="textbox" aria-readonly="true" aria-multiline="true" tabindex="0" aria-label={`Complete diff for ${selected.path}`} onkeydown={navigateDiff}>
							{#each selected.diff as line}
								{#if line.kind !== 'header'}<div class={`diff-line ${line.kind}`}><span>{line.oldLine ?? ''}</span><span>{line.newLine ?? ''}</span><code>{line.text}</code></div>{/if}
							{/each}
						</div>
					{:else}
						<div class="binary-diff"><strong>No textual changes</strong><p>This operation changes the path without changing file contents.</p></div>
					{/if}
				{/if}
			</section>
		</div>

		<div class="review-summary">
			<header class="review-panel-title">
				<Tooltip.Provider delayDuration={500}>
					<div class="review-pills">
					{#snippet fileCount()}<FileIcon size={13} strokeWidth={1.75} aria-hidden="true" />{sourceFiles.length}{/snippet}
					{#snippet lineCount()}<i>+{additions}</i><b>−{deletions}</b>{/snippet}
					{#snippet tokenCount()}<Coins size={13} strokeWidth={1.75} aria-hidden="true" />{proposal.usage.tokens.total.toLocaleString()}{/snippet}
					{#snippet cost()}${proposal.usage.estimatedCostUsd.toFixed(4)}{/snippet}
					{@render countPill(`${sourceFiles.length} source ${sourceFiles.length === 1 ? 'file' : 'files'} changed by this sync`, fileCount)}
					{@render countPill(`${additions.toLocaleString()} ${additions === 1 ? 'line' : 'lines'} added and ${deletions.toLocaleString()} removed across the changed source files`, lineCount)}
					{@render countPill(`${proposal.usage.tokens.total.toLocaleString()} tokens used by this sync (${proposal.usage.tokens.input.toLocaleString()} input, ${proposal.usage.tokens.output.toLocaleString()} output)`, tokenCount)}
					{@render countPill('Estimated cost of this sync', cost)}
					</div>
				</Tooltip.Provider>
				<div class="review-pills">
					{@render notePill('assumption', proposal.assumptions, false)}
					{@render notePill('warning', proposal.warnings, true)}
				</div>
			</header>

			{#if failedHighlighting.length > 0}
				<div class="review-notes">
					<section class="review-note"><h3>HIGHLIGHTING <span>{failedHighlighting.length}</span></h3><ul class="warnings">{#each failedHighlighting as result}<li><span>{result.specificationPath}: {result.message}</span><button onclick={() => onRetryHighlighting(result.specificationPath)}>RETRY</button></li>{/each}</ul></section>
				</div>
			{/if}

			<footer class="review-footer">
				<div class="commit-editor">
					<input id="commit-message" aria-label="Commit message" placeholder="Commit message" bind:value={commitMessage} spellcheck="false" />
					<textarea id="commit-description" aria-label="Commit description" bind:value={commitDescription} spellcheck="true" rows="3"></textarea>
				</div>
				<div class="commit-actions">
					<button class="reject" onclick={onReject} disabled={loading}>Reject</button>
					<button class="approve" onclick={() => onApprove(commitMessage, commitDescription)} disabled={loading || !commitMessage.trim()}>{loading ? 'Committing…' : 'Commit'}</button>
				</div>
			</footer>
		</div>
	{/if}
</section>
