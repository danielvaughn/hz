<script lang="ts">
	import { onMount, tick, untrack } from 'svelte';
	import { ChevronRight, ChevronsLeftRight, ChevronsRight, File as FileIcon, Folder, X } from '@lucide/svelte';
	import type {
		FilePreview,
		GeneratedMetadataState,
		HighlightMark,
		HuzzahHistory,
		HuzzahProjectState,
		InferenceModel,
		InferenceUsage,
		RepositoryChange,
		RepositoryState,
		RepositoryTreeNode,
		ProposalFileOperation,
		ReconciliationProposal,
		ReconciliationProposalError,
		ReconciliationProposalStale,
		ReviewProposal,
		SourceRange
	} from '../../shared/desktop';
	import { DEFAULT_SPEC_DIRECTORY } from '../../shared/desktop';
	import { initializationPlan, type InitializationPlan } from '../../shared/initialization';
	import CodeViewer from './CodeViewer.svelte';
	import HistoryPanel from './HistoryPanel.svelte';
	import Initialize from './Initialize.svelte';
	import ReviewPanel from './ReviewPanel.svelte';
	import SettingsPage from './SettingsPage.svelte';
	import SourceExcerpts from './SourceExcerpts.svelte';
	import { excerptFilesFor, type SourceContent } from './source-excerpts';
	import { fileTypeIconUrl } from './file-icons';
	import { sourceRangesForSelection, type SpecificationSelection } from './source-map-highlights';
  import Launch from './Launch.svelte';

	const SYNCHRONIZATION_LIMIT = 92;
	const SYNCHRONIZATION_FRAME_INTERVAL = 80;
	const SYNCHRONIZATION_FINISH_DURATION = 280;

	type TextPreview = Extract<FilePreview, { kind: 'text' }>;
	type OpenTab = {
		path: string;
		name: string;
		state: 'loading' | 'ready' | 'error';
		preview?: FilePreview;
		buffer?: string;
		error?: string;
		dirty?: boolean;
		saving?: boolean;
		saveError?: string;
		conflict?: FilePreview | null;
		reveal?: { line: number; id: number };
		metadata?: GeneratedMetadataState;
		metadataLoading?: boolean;
		metadataRequest?: number;
		highlighting?: {
			status: 'running' | 'complete' | 'error';
			model?: InferenceModel;
			usage?: InferenceUsage;
			error?: string;
		};
		mapping?: {
			status: 'running' | 'complete' | 'error';
			model?: InferenceModel;
			usage?: InferenceUsage;
			error?: string;
		};
	};
	type VisibleNode = RepositoryTreeNode & { depth: number };
	type EditorPaneState = {
		tabs: OpenTab[];
		activePath: string | null;
		expandedPaths: Set<string>;
	};
	type LayoutDrag =
		| { kind: 'navigator'; paneIndex: number; startX: number; startWidth: number; maxWidth: number }
		| { kind: 'editors'; left: number; width: number };
	// Where a synchronization stands. Only `reviewing` accepts a commit or a highlighting retry.
	type Review =
		| { phase: 'idle' }
		| { phase: 'preparing' }
		| { phase: 'reviewing' | 'committing' | 'refreshing-highlighting'; proposal: ReconciliationProposal }
		// A failed or stale proposal: nothing to review, only to retry or dismiss.
		| { phase: 'unavailable'; proposal: ReconciliationProposalError | ReconciliationProposalStale };

	function createEditorPane(expandedPaths = new Set<string>()): EditorPaneState {
		return { tabs: [], activePath: null, expandedPaths };
	}

	let repositoryState = $state<RepositoryState>({ status: 'empty' });
	let loadingRepository = $state(true);
	let repositoryError = $state('');
	let editorPanes = $state<EditorPaneState[]>([createEditorPane(), createEditorPane()]);
	let activePaneIndex = $state(0);
	let modalPaneIndex = $state(0);
	let navigatorWidths = $state([180, 180]);
	let rightNavigatorVisible = $state(false);
	let specificationSelection = $state<SpecificationSelection | null>(null);
	let editorSplit = $state(50);
	let layoutDrag = $state<LayoutDrag | null>(null);
	let projectState = $state<HuzzahProjectState | null>(null);
	let projectActionError = $state('');
	let initializingProject = $state(false);
	let initializedSpecDirectory = $state<string | null>(null);
	let initializingPlan = $state<InitializationPlan | null>(null);
	let review = $state.raw<Review>({ phase: 'idle' });
	let selectedReviewFile = $state<ProposalFileOperation | null>(null);
	let sourcePathBeforeReview = $state<string | null>(null);
	let proposalHighlights = $state(new Map<string, HighlightMark[]>());
	let highlightingProgress = $state(0);
	let synchronizationProgress = $state(0);
	let synchronizationFinishing = $state(false);
	let newFileOpen = $state(false);
	let newFilePath = $state('');
	let newFileError = $state('');
	let creatingFile = $state(false);
	let newFolderOpen = $state(false);
	let newFolderPath = $state('');
	let newFolderError = $state('');
	let creatingFolder = $state(false);
	let renameFileOpen = $state(false);
	let renameFilePath = $state('');
	let renameFileName = $state('');
	let renameFileError = $state('');
	let renamingFile = $state(false);
	let commandPaletteOpen = $state(false);
	let historyOpen = $state(false);
	let historyLoading = $state(false);
	let historyError = $state('');
	let history = $state<HuzzahHistory | null>(null);
	let activePage = $state<'workspace' | 'settings'>('workspace');
	// The workspace is viewed through the spec (the spec beside excerpts of the code it maps
	// to) or through the files on disk, which fill the window.
	let sourceView = $state<'spec' | 'files'>('spec');
	let sourceContents = $state(new Map<string, SourceContent>());
	let revealRequest = 0;
	let metadataRequest = 0;
	let synchronizationFrame: number | undefined;
	let synchronizationRun = 0;

	let repository = $derived(repositoryState.status === 'ready' ? repositoryState.repository : null);
	// Initialization returns before the watcher reports the new specification directory.
	let awaitingInitializedTree = $derived(initializedSpecDirectory !== null &&
		!treeHasDirectory(repository?.tree ?? [], initializedSpecDirectory));
	let finishingInitialization = $derived(initializingProject || awaitingInitializedTree);
	let currentInitializationPlan = $derived<InitializationPlan>(projectState
		? initializationPlan(projectState.config, projectState.git)
		: { status: 'pending' });
	// Project state updates arrive while steps run; keep listing the plan the user confirmed.
	let shownInitializationPlan = $derived(finishingInitialization && initializingPlan
		? initializingPlan
		: currentInitializationPlan);
	// An invalid configuration keeps the editor so the file can be fixed in place.
	let needsInitialization = $derived(finishingInitialization ||
		shownInitializationPlan.status === 'required' ||
		(shownInitializationPlan.status === 'blocked' && shownInitializationPlan.reason !== 'invalid-config'));
	let shortcutKey = $derived(window.desktop.platform === 'darwin' ? '⌘' : 'Ctrl');
	let synchronizationShortcut = $derived(window.desktop.platform === 'darwin' ? '⌘↵' : 'Ctrl+Enter');
	let mappingShortcut = $derived(window.desktop.platform === 'darwin' ? '⌘⇧M' : 'Ctrl+Shift+M');
	let specificationChanges = $derived(projectState?.git.status === 'ready' ? projectState.git.changes : []);
	let canSync = $derived(projectState?.config.status === 'ready' && projectState?.git.status === 'ready' && specificationChanges.length > 0);
	let focusedTab = $derived(activeTabFor(editorPanes[activePaneIndex]));
	let specDirectory = $derived(projectState?.config.status === 'ready' ? projectState.config.specDirectory : DEFAULT_SPEC_DIRECTORY);
	let activeSpecificationTab = $derived(activeTabFor(editorPanes[0]));
	let excerptMetadata = $derived(activeSpecificationTab?.metadata);
	let excerptPaths = $derived(excerptFilesFor(excerptMetadata)
		.flatMap((file) => file.status === 'current' || file.status === 'dimmed' ? [file.path] : []));
	let excerptSelections = $derived.by(() => {
		const selections = new Map<string, SourceRange[]>();
		if (!specificationSelection || specificationSelection.path !== activeSpecificationTab?.path) return selections;
		for (const path of excerptPaths) {
			const ranges = sourceRangesForSelection(excerptMetadata, specificationSelection, path);
			if (ranges.length > 0) selections.set(path, ranges);
		}
		return selections;
	});
	// Files fills the window like a plain editor. Review still needs the spec beside it.
	let filesOnly = $derived(sourceView === 'files' && review.phase === 'idle');
	// The view is locked while a proposal is being prepared or reviewed, but not by an error.
	let viewToggleLocked = $derived(review.phase !== 'idle' && review.phase !== 'unavailable');
	let reviewProposal = $derived('proposal' in review ? review.proposal : null);
	let unsavedSourcePaths = $derived(new Set(editorPanes[1].tabs.filter(hasUnsavedChanges).map((tab) => tab.path)));

	$effect(() => {
		const paths = excerptPaths;
		const known = untrack(() => sourceContents);
		for (const path of paths) if (!known.has(path)) void loadSourceContent(path);
	});

	async function loadSourceContent(path: string): Promise<void> {
		// A reload keeps showing the previous contents rather than flashing a loader.
		if (!sourceContents.has(path)) sourceContents = new Map(sourceContents).set(path, { status: 'loading' });
		let next: SourceContent;
		try {
			const preview = await window.desktop.readFile(path);
			next = preview.kind === 'text'
				? { status: 'ready', content: preview.content }
				: { status: 'error', message: preview.reason };
		} catch (error) {
			next = { status: 'error', message: errorMessage(error) };
		}
		if (sourceContents.has(path)) sourceContents = new Map(sourceContents).set(path, next);
	}

	function setSourceView(view: 'spec' | 'files'): void {
		// A failed or stale proposal has nothing to review; changing views dismisses it.
		if (review.phase === 'unavailable') void rejectReview();
		if (view === 'files' && sourceView !== 'files') rightNavigatorVisible = true;
		sourceView = view;
		activePaneIndex = view === 'files' ? 1 : 0;
	}

	async function openSourceInFull(path: string, line?: number): Promise<void> {
		setSourceView('files');
		activePaneIndex = 1;
		await ensureSourceTab(path);
		const pane = editorPanes[1];
		if (!pane.tabs.some((tab) => tab.path === path)) return;
		pane.activePath = path;
		if (line !== undefined) {
			const reveal = { line, id: ++revealRequest };
			pane.tabs = pane.tabs.map((tab) => tab.path === path ? { ...tab, reveal } : tab);
		}
	}

	function displayedTreeFor(paneIndex: number): RepositoryTreeNode[] {
		return paneIndex === 0
			? specificationTree(repository?.tree ?? [], specDirectory)
			: sourceTree(repository?.tree ?? []);
	}

	function visibleNodesFor(pane: EditorPaneState, paneIndex: number): VisibleNode[] {
		return flattenTree(displayedTreeFor(paneIndex), pane.expandedPaths);
	}

	function activeTabFor(pane: EditorPaneState): OpenTab | null {
		return pane.tabs.find((tab) => tab.path === pane.activePath) ?? null;
	}


	function allOpenTabs(): OpenTab[] {
		return editorPanes.flatMap((pane) => pane.tabs);
	}

	function clamp(value: number, minimum: number, maximum: number): number {
		return Math.min(maximum, Math.max(minimum, value));
	}

	function beginNavigatorResize(event: PointerEvent, paneIndex: number): void {
		event.preventDefault();
		event.stopPropagation();
		const workspaceBounds = (event.currentTarget as HTMLElement).parentElement?.getBoundingClientRect();
		if (!workspaceBounds) return;
		layoutDrag = {
			kind: 'navigator',
			paneIndex,
			startX: event.clientX,
			startWidth: navigatorWidths[paneIndex],
			maxWidth: Math.max(120, Math.min(360, workspaceBounds.width - 220))
		};
		startLayoutResize();
	}

	function beginEditorResize(event: PointerEvent): void {
		event.preventDefault();
		event.stopPropagation();
		const bounds = (event.currentTarget as HTMLElement).closest('.editor-columns')?.getBoundingClientRect();
		if (!bounds) return;
		layoutDrag = { kind: 'editors', left: bounds.left, width: bounds.width };
		startLayoutResize();
	}

	function startLayoutResize(): void {
		document.body.classList.add('layout-resizing');
		window.addEventListener('pointermove', resizeLayout);
		window.addEventListener('pointerup', finishLayoutResize, { once: true });
	}

	function resizeLayout(event: PointerEvent): void {
		if (!layoutDrag) return;
		if (layoutDrag.kind === 'navigator') {
			navigatorWidths[layoutDrag.paneIndex] = clamp(
				layoutDrag.startWidth + event.clientX - layoutDrag.startX,
				120,
				layoutDrag.maxWidth
			);
			return;
		}
		const minimumPaneWidth = Math.min(280, layoutDrag.width / 2);
		const leftWidth = clamp(event.clientX - layoutDrag.left, minimumPaneWidth, layoutDrag.width - minimumPaneWidth);
		editorSplit = leftWidth / layoutDrag.width * 100;
	}

	function finishLayoutResize(): void {
		layoutDrag = null;
		document.body.classList.remove('layout-resizing');
		window.removeEventListener('pointermove', resizeLayout);
	}

	function resizeNavigatorWithKeyboard(event: KeyboardEvent, paneIndex: number): void {
		if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
		event.preventDefault();
		navigatorWidths[paneIndex] = clamp(navigatorWidths[paneIndex] + (event.key === 'ArrowLeft' ? -10 : 10), 120, 360);
	}

	function resizeEditorsWithKeyboard(event: KeyboardEvent): void {
		if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
		event.preventDefault();
		editorSplit = clamp(editorSplit + (event.key === 'ArrowLeft' ? -2 : 2), 25, 75);
	}

	function flattenTree(nodes: RepositoryTreeNode[], expanded: Set<string>, depth = 0): VisibleNode[] {
		return nodes.flatMap((node) => {
			const visible: VisibleNode[] = [{ ...node, depth }];
			if (node.type === 'directory' && expanded.has(node.path) && node.children) visible.push(...flattenTree(node.children, expanded, depth + 1));
			return visible;
		});
	}

	function isSpecificationFile(node: RepositoryTreeNode): boolean {
		return node.type === 'file' && node.name.toLowerCase().endsWith('.hz');
	}

	function treeContainsSpecification(nodes: RepositoryTreeNode[]): boolean {
		return nodes.some((node) => isSpecificationFile(node) ||
			(node.type === 'directory' && treeContainsSpecification(node.children ?? [])));
	}

	function treeHasDirectory(nodes: RepositoryTreeNode[], path: string): boolean {
		return nodes.some((node) => node.type === 'directory' &&
			(node.path === path || treeHasDirectory(node.children ?? [], path)));
	}

	function findDirectory(nodes: RepositoryTreeNode[], path: string): RepositoryTreeNode | null {
		for (const node of nodes) {
			if (node.type !== 'directory') continue;
			if (node.path === path) return node;
			if (path.startsWith(`${node.path}/`)) return findDirectory(node.children ?? [], path);
		}
		return null;
	}

	function specificationFiles(nodes: RepositoryTreeNode[]): RepositoryTreeNode[] {
		return nodes.flatMap((node): RepositoryTreeNode[] => {
			if (isSpecificationFile(node)) return [node];
			if (node.type !== 'directory') return [];
			const children = specificationFiles(node.children ?? []);
			return children.length > 0 ? [{ ...node, children }] : [];
		});
	}

	function specificationTree(nodes: RepositoryTreeNode[], specDirectory: string): RepositoryTreeNode[] {
		return specificationFiles(findDirectory(nodes, specDirectory)?.children ?? []);
	}

	function sourceTree(nodes: RepositoryTreeNode[]): RepositoryTreeNode[] {
		return nodes.flatMap((node): RepositoryTreeNode[] => {
			if (node.type === 'file') return isSpecificationFile(node) ? [] : [node];
			const children = sourceTree(node.children ?? []);
			return children.length > 0 ? [{ ...node, children }] : [];
		});
	}

	function firstFile(nodes: RepositoryTreeNode[]): RepositoryTreeNode | null {
		for (const node of nodes) {
			if (node.type === 'file') return node;
			const child = firstFile(node.children ?? []);
			if (child) return child;
		}
		return null;
	}

	function firstFilePath(nodes: RepositoryTreeNode[]): string | null {
		return firstFile(nodes)?.path ?? null;
	}

	function paneAcceptsPath(paneIndex: number, path: string): boolean {
		return paneIndex === 0 ? path.toLowerCase().endsWith('.hz') : !path.toLowerCase().endsWith('.hz');
	}

	function specificationDirectoryPaths(nodes: RepositoryTreeNode[]): string[] {
		return nodes.flatMap((node) => node.type === 'directory' && treeContainsSpecification(node.children ?? [])
			? [node.path, ...specificationDirectoryPaths(node.children ?? [])]
			: []);
	}

	function errorMessage(error: unknown): string {
		return error instanceof Error ? error.message : 'An unexpected desktop error occurred.';
	}

	async function openHistory(): Promise<void> {
		if (!repository) return;
		historyOpen = true;
		historyLoading = true;
		historyError = '';
		const repositoryPath = repository.path;
		try {
			const result = await window.desktop.getHistory();
			if (repository?.path === repositoryPath) history = result;
		} catch (error) {
			if (repository?.path === repositoryPath) historyError = errorMessage(error);
		} finally {
			if (repository?.path === repositoryPath) historyLoading = false;
		}
	}

	function prefersReducedMotion(): boolean {
		return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
	}

	function showProposalHighlights(proposal: ReviewProposal): void {
		proposalHighlights = new Map(
			proposal.status === 'ready'
				? proposal.highlighting.flatMap((result) => result.status === 'complete' && result.marks
					? [[result.specificationPath, result.marks] as const]
					: [])
				: []
		);
	}

	function clearProposalHighlights(): void {
		proposalHighlights = new Map();
	}

	function highlightsFor(tab: OpenTab): HighlightMark[] {
		const proposed = proposalHighlights.get(tab.path);
		if (proposed === undefined) return tab.metadata?.highlighting.marks ?? [];
		const content = tab.buffer ?? (tab.preview?.kind === 'text' ? tab.preview.content : '');
		return proposed.every((mark) => mark.to <= content.length && content.slice(mark.from, mark.to) === mark.text)
			? proposed
			: [];
	}

	function stopSynchronizationProgress(invalidate = false): void {
		if (synchronizationFrame !== undefined) cancelAnimationFrame(synchronizationFrame);
		synchronizationFrame = undefined;
		synchronizationFinishing = false;
		if (invalidate) synchronizationRun += 1;
	}

	function startSynchronizationProgress(): number {
		stopSynchronizationProgress(true);
		const run = synchronizationRun;
		const initialProgress = prefersReducedMotion() ? 68 : 6;
		highlightingProgress = initialProgress;
		synchronizationProgress = initialProgress;

		if (prefersReducedMotion()) return run;

		const startedAt = performance.now();
		let lastUpdate = startedAt;
		const advance = (now: number) => {
			if (run !== synchronizationRun) return;
			if (now - lastUpdate >= SYNCHRONIZATION_FRAME_INTERVAL) {
				const elapsed = now - startedAt;
				const range = SYNCHRONIZATION_LIMIT - 6;
				highlightingProgress = Math.min(
					SYNCHRONIZATION_LIMIT,
					6 + range * (1 - Math.exp(-elapsed / 6_200))
				);
				synchronizationProgress = Math.min(
					SYNCHRONIZATION_LIMIT,
					6 + range * (1 - Math.exp(-elapsed / 8_000))
				);
				lastUpdate = now;
			}
			synchronizationFrame = requestAnimationFrame(advance);
		};
		synchronizationFrame = requestAnimationFrame(advance);
		return run;
	}

	async function finishSynchronizationProgress(run: number): Promise<void> {
		if (run !== synchronizationRun) return;
		stopSynchronizationProgress();
		synchronizationFinishing = true;
		highlightingProgress = 100;
		synchronizationProgress = 100;
		await new Promise((resolve) => setTimeout(
			resolve,
			prefersReducedMotion() ? 40 : SYNCHRONIZATION_FINISH_DURATION
		));
		if (run === synchronizationRun) synchronizationFinishing = false;
	}

	function applyRepositoryState(nextState: RepositoryState): void {
		stopSynchronizationProgress(true);
		endReview();
		specificationSelection = null;
		repositoryState = nextState;
		sourceContents = new Map();
		historyOpen = false;
		history = null;
		initializedSpecDirectory = null;
		repositoryError = '';
		if (nextState.status === 'ready') {
			newFileOpen = false;
			const pseudocodeExpandedPaths = new Set(specificationDirectoryPaths(specificationTree(nextState.repository.tree, DEFAULT_SPEC_DIRECTORY)));
			const sourceExpandedPaths = new Set(sourceTree(nextState.repository.tree)
				.filter((node) => node.type === 'directory' && node.path !== '.huzzah')
				.slice(0, 2)
				.map((node) => node.path));
			editorPanes = [createEditorPane(pseudocodeExpandedPaths), createEditorPane(sourceExpandedPaths)];
			activePaneIndex = 0;
			projectState = null;
			void loadProjectState(nextState.repository.path);
		}
	}

	async function loadProjectState(repositoryPath: string): Promise<void> {
		try {
			const [state, activeReview] = await Promise.all([
				window.desktop.getProjectState(),
				window.desktop.getActiveSynchronization()
			]);
			if (state?.repositoryPath === repositoryPath && repository?.path === repositoryPath) {
				projectState = state;
				if (activeReview && review.phase === 'idle') {
					review = reviewFor(activeReview);
					showProposalHighlights(activeReview);
				}
				void refreshOpenMetadata();
			}
		} catch (error) {
			projectActionError = errorMessage(error);
		}
	}

	function confirmDiscardChanges(scope: string, candidates = allOpenTabs()): boolean {
		if (candidates.some((tab) => tab.saving)) {
			window.alert('A file save is still in progress. Try again when it finishes.');
			return false;
		}
		const changed = candidates.filter(hasUnsavedChanges);
		if (changed.length === 0) return true;
		return window.confirm(`Discard unsaved changes ${scope}?`);
	}

	function hasUnsavedChanges(tab: OpenTab): boolean {
		return !!(tab.dirty || tab.conflict !== undefined || tab.saveError);
	}

	async function chooseRepository(): Promise<void> {
		if (loadingRepository || !confirmDiscardChanges('before opening another project')) return;
		loadingRepository = true;
		repositoryError = '';
		try {
			const nextState = await window.desktop.openRepository();
			if (nextState) applyRepositoryState(nextState);
		} catch (error) {
			repositoryError = errorMessage(error);
		} finally {
			loadingRepository = false;
		}
	}

	async function newProject(): Promise<void> {
		if (loadingRepository || !confirmDiscardChanges('before creating a new project')) return;
		loadingRepository = true;
		repositoryError = '';
		try {
			const nextState = await window.desktop.newProject();
			if (nextState) {
				applyRepositoryState(nextState);
				const starter = nextState.status === 'ready' ? firstFile(specificationTree(nextState.repository.tree, DEFAULT_SPEC_DIRECTORY)) : null;
				if (starter) void openFile(starter, 0);
			}
		} catch (error) {
			repositoryError = errorMessage(error);
		} finally {
			loadingRepository = false;
		}
	}

	async function closeRepository(): Promise<void> {
		if (!confirmDiscardChanges('and close this project')) return;
		try {
			await window.desktop.closeRepository();
			stopSynchronizationProgress(true);
			endReview();
			repositoryState = { status: 'empty' };
			projectState = null;
			newFileOpen = false;
			editorPanes = [createEditorPane(), createEditorPane()];
			activePaneIndex = 0;
			repositoryError = '';
		} catch (error) {
			repositoryError = errorMessage(error);
		}
	}

	function suggestedFilePath(directory?: string, paneIndex = activePaneIndex): string {
		if (paneIndex === 0) {
			return `${directory || specDirectory}/untitled.hz`;
		}
		if (directory !== undefined) return `${directory ? `${directory}/` : ''}untitled.txt`;
		const activePath = editorPanes[paneIndex]?.activePath;
		const activeDirectory = activePath?.split('/').slice(0, -1).join('/') ?? '';
		const extension = activePath?.split('/').at(-1)?.includes('.') ? `.${activePath.split('.').at(-1)}` : '.txt';
		return `${activeDirectory ? `${activeDirectory}/` : ''}untitled${extension}`;
	}

	function showNewFile(directory?: string, paneIndex = activePaneIndex): void {
		modalPaneIndex = paneIndex;
		newFilePath = suggestedFilePath(directory, paneIndex);
		newFileError = '';
		newFileOpen = true;
		void tick().then(() => {
			const input = document.querySelector<HTMLInputElement>('#new-file-path');
			if (!input) return;
			input.focus();
			const nameStart = input.value.lastIndexOf('/') + 1;
			const extensionStart = input.value.lastIndexOf('.');
			input.setSelectionRange(nameStart, extensionStart > nameStart ? extensionStart : input.value.length);
		});
	}

	function showNewFolder(directory: string, paneIndex = activePaneIndex): void {
		modalPaneIndex = paneIndex;
		newFolderPath = `${directory ? `${directory}/` : ''}new-folder`;
		newFolderError = '';
		newFolderOpen = true;
		void tick().then(() => {
			const input = document.querySelector<HTMLInputElement>('#new-folder-path');
			input?.focus();
			input?.select();
		});
	}

	async function submitNewFolder(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		if (!repository || creatingFolder || !newFolderPath.trim()) return;
		creatingFolder = true;
		newFolderError = '';
		try {
			const path = await window.desktop.createDirectory({
				repositoryPath: repository.path,
				path: newFolderPath
			});
			const pane = editorPanes[modalPaneIndex];
			pane.expandedPaths = new Set([...pane.expandedPaths, path]);
			newFolderOpen = false;
		} catch (error) {
			newFolderError = errorMessage(error);
		} finally {
			creatingFolder = false;
		}
	}

	async function submitNewFile(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		if (!repository || creatingFile || !newFilePath.trim()) return;
		creatingFile = true;
		newFileError = '';
		try {
			const preview = await window.desktop.createFile({
				repositoryPath: repository.path,
				path: newFilePath
			});
			const pathParts = preview.path.split('/');
			const directories = pathParts.slice(0, -1).map((_, index) => pathParts.slice(0, index + 1).join('/'));
			const targetPaneIndex = preview.path.toLowerCase().endsWith('.hz') ? 0 : 1;
			const pane = editorPanes[targetPaneIndex];
			pane.expandedPaths = new Set([...pane.expandedPaths, ...directories]);
			pane.tabs = [...pane.tabs, {
				path: preview.path,
				name: pathParts.at(-1) ?? preview.path,
				state: 'ready',
				preview,
				buffer: preview.content,
				dirty: false
			}];
			pane.activePath = preview.path;
			activePaneIndex = targetPaneIndex;
			newFileOpen = false;
		} catch (error) {
			newFileError = errorMessage(error);
		} finally {
			creatingFile = false;
		}
	}

	async function initializeProject(): Promise<void> {
		if (!repository || initializingProject) return;
		const plan = currentInitializationPlan;
		initializingPlan = plan;
		initializingProject = true;
		projectActionError = '';
		try {
			const state = await window.desktop.initializeProject();
			if (state.config.status === 'ready' && plan.status === 'required' && plan.steps.includes('create-spec-directory')) {
				const specDirectory = state.config.specDirectory;
				initializedSpecDirectory = specDirectory;
				setTimeout(() => { if (initializedSpecDirectory === specDirectory) initializedSpecDirectory = null; }, 2000);
			}
			projectState = state;
		} catch (error) {
			projectActionError = errorMessage(error);
		} finally {
			initializingProject = false;
		}
	}

	function reviewFor(proposal: ReviewProposal): Review {
		return proposal.status === 'ready' ? { phase: 'reviewing', proposal } : { phase: 'unavailable', proposal };
	}

	function endReview(): void {
		clearProposalHighlights();
		review = { phase: 'idle' };
		selectedReviewFile = null;
		sourcePathBeforeReview = null;
	}

	async function openReview(): Promise<void> {
		if (!repository || !canSync || (review.phase !== 'idle' && review.phase !== 'unavailable')) return;
		if (allOpenTabs().some((tab) => tab.dirty || tab.saving || tab.conflict !== undefined)) {
			projectActionError = 'Save or resolve all open file changes before reviewing synchronization.';
			return;
		}
		sourcePathBeforeReview = editorPanes[1].activePath;
		selectedReviewFile = null;
		clearProposalHighlights();
		review = { phase: 'preparing' };
		projectActionError = '';
		const repositoryPath = repository.path;
		const progressRun = startSynchronizationProgress();
		// Closing or switching the project invalidates the run and resets the review itself.
		const current = () => progressRun === synchronizationRun && repository?.path === repositoryPath;
		try {
			const proposal = await window.desktop.startSynchronization({ repositoryPath });
			if (!current()) return;
			showProposalHighlights(proposal);
			await finishSynchronizationProgress(progressRun);
			if (current()) review = reviewFor(proposal);
		} catch (error) {
			if (!current()) return;
			stopSynchronizationProgress(true);
			projectActionError = errorMessage(error);
			endReview();
		}
	}

	async function rejectReview(): Promise<void> {
		// A commit in flight cannot be rejected, and there is nothing to reject before a proposal exists.
		if (review.phase === 'idle' || review.phase === 'preparing' || review.phase === 'committing') return;
		const proposal = review.proposal;
		if (!repository || proposal.status === 'error') {
			endReview();
			return;
		}
		try {
			await window.desktop.rejectSynchronization({ repositoryPath: repository.path, proposalId: proposal.id });
			if (reviewProposal === proposal) endReview();
		} catch (error) {
			projectActionError = errorMessage(error);
		}
	}

	async function approveReview(commitMessage: string, commitDescription: string): Promise<void> {
		if (!repository || review.phase !== 'reviewing') return;
		const proposal = review.proposal;
		const committing: Review = { phase: 'committing', proposal };
		review = committing;
		projectActionError = '';
		const reviewedFile = selectedReviewFile;
		const previousSourcePath = sourcePathBeforeReview;
		try {
			const result = await window.desktop.approveSynchronization({
				repositoryPath: repository.path,
				proposalId: proposal.id,
				commitMessage,
				commitDescription
			});
			if (review !== committing) return;
			if (result.status === 'stale') review = { phase: 'unavailable', proposal: result };
			else {
				await restoreSourceEditorAfterReview(proposal, reviewedFile, previousSourcePath);
				await refreshOpenMetadata();
				if (review === committing) endReview();
			}
		} catch (error) {
			if (review !== committing) return;
			projectActionError = errorMessage(error);
			review = { phase: 'reviewing', proposal };
		}
	}

	async function restoreSourceEditorAfterReview(
		proposal: Extract<ReviewProposal, { status: 'ready' }>,
		reviewedFile: ProposalFileOperation | null,
		previousSourcePath: string | null
	): Promise<void> {
		const pane = editorPanes[1];
		const removedPaths = new Set(proposal.operations.flatMap((operation) => [
			...(operation.kind === 'delete' ? [operation.path] : []),
			...(operation.oldPath && operation.oldPath !== operation.path ? [operation.oldPath] : [])
		]));
		pane.tabs = pane.tabs.filter((tab) => !removedPaths.has(tab.path));

		const availableOperations = proposal.operations.filter((operation) =>
			operation.kind !== 'delete' && paneAcceptsPath(1, operation.path)
		);
		const repositorySourcePath = firstFilePath(sourceTree(repository?.tree ?? []));
		const preferredPath = reviewedFile?.kind !== 'delete' && reviewedFile && paneAcceptsPath(1, reviewedFile.path)
			? reviewedFile.path
			: previousSourcePath && !removedPaths.has(previousSourcePath)
				? previousSourcePath
				: availableOperations.find((operation) => !operation.generatedMetadata)?.path ??
					availableOperations[0]?.path ?? repositorySourcePath;
		const changedPaths = new Set(availableOperations.map((operation) => operation.path));
		const pathsToLoad = new Set(pane.tabs.filter((tab) => changedPaths.has(tab.path)).map((tab) => tab.path));
		if (preferredPath) pathsToLoad.add(preferredPath);

		for (const path of pathsToLoad) {
			if (!pane.tabs.some((tab) => tab.path === path)) {
				pane.tabs = [...pane.tabs, { path, name: path.split('/').at(-1) ?? path, state: 'loading' }];
			}
			try {
				const preview = await window.desktop.readFile(path);
				pane.tabs = pane.tabs.map((tab) => tab.path === path ? {
					...tab,
					state: 'ready',
					preview,
					buffer: preview.kind === 'text' ? preview.content : undefined,
					error: undefined,
					dirty: false,
					saving: false,
					saveError: undefined,
					conflict: undefined
				} : tab);
			} catch (error) {
				pane.tabs = pane.tabs.map((tab) => tab.path === path ? {
					...tab,
					state: 'error',
					error: errorMessage(error)
				} : tab);
			}
		}
		const activePath = preferredPath ?? pane.tabs[0]?.path ?? null;
		editorPanes[1] = { ...pane, tabs: [...pane.tabs], activePath };
		if (activePath) activePaneIndex = 1;
	}

	async function retryProposalHighlighting(specificationPath: string): Promise<void> {
		if (!repository || review.phase !== 'reviewing') return;
		const proposal = review.proposal;
		// Rejecting the proposal or leaving the project abandons the refresh.
		const refreshing: Review = { phase: 'refreshing-highlighting', proposal };
		review = refreshing;
		projectActionError = '';
		try {
			const nextProposal = await window.desktop.retryProposalHighlighting({
				repositoryPath: repository.path,
				proposalId: proposal.id,
				specificationPath
			});
			if (review !== refreshing) return;
			review = { phase: 'reviewing', proposal: nextProposal };
			showProposalHighlights(nextProposal);
		} catch (error) {
			if (review !== refreshing) return;
			projectActionError = errorMessage(error);
			review = { phase: 'reviewing', proposal };
		}
	}

	function toggleDirectory(path: string, paneIndex: number): void {
		const pane = editorPanes[paneIndex];
		const next = new Set(pane.expandedPaths);
		if (next.has(path)) next.delete(path);
		else next.add(path);
		pane.expandedPaths = next;
	}

	function isSpecification(path: string): boolean {
		return projectState?.config.status === 'ready' && projectState.config.specifications.includes(path);
	}

	async function loadTabMetadata(path: string, paneIndex: number): Promise<void> {
		const pane = editorPanes[paneIndex];
		if (!isSpecification(path) || !pane.tabs.some((tab) => tab.path === path)) return;
		const request = ++metadataRequest;
		pane.tabs = pane.tabs.map((tab) => tab.path === path ? { ...tab, metadataLoading: true, metadataRequest: request } : tab);
		try {
			const metadata = await window.desktop.getGeneratedMetadata(path);
			pane.tabs = pane.tabs.map((tab) => {
				if (tab.path !== path || tab.metadataRequest !== request) return tab;
				const nextMetadata = tab.dirty ? staleMetadata(metadata) : preserveEditedHighlighting(metadata, tab.metadata);
				return { ...tab, metadata: nextMetadata, metadataLoading: false };
			});
		} catch {
			pane.tabs = pane.tabs.map((tab) => tab.path === path && tab.metadataRequest === request ? { ...tab, metadataLoading: false } : tab);
		}
	}

	async function regenerateHighlighting(path: string, paneIndex = activePaneIndex): Promise<void> {
		if (!repository || !isSpecification(path)) return;
		commandPaletteOpen = false;
		const pane = editorPanes[paneIndex];
		const tab = pane.tabs.find((candidate) => candidate.path === path);
		if (!tab || tab.preview?.kind !== 'text' || tab.conflict !== undefined) return;
		if (tab.dirty && !(await saveTab(path, paneIndex))) return;
		pane.tabs = pane.tabs.map((candidate) => candidate.path === path
			? { ...candidate, highlighting: { status: 'running' } }
			: candidate);
		try {
			const result = await window.desktop.regenerateHighlighting({
				repositoryPath: repository.path,
				specificationPath: path
			});
			pane.tabs = pane.tabs.map((candidate) => candidate.path === path ? {
				...candidate,
				metadata: result.metadata,
				metadataLoading: false,
				highlighting: { status: 'complete', model: result.model, usage: result.usage }
			} : candidate);
		} catch (error) {
			pane.tabs = pane.tabs.map((candidate) => candidate.path === path
				? { ...candidate, highlighting: { status: 'error', error: errorMessage(error) } }
				: candidate);
		}
	}

	async function regenerateMappings(path: string): Promise<void> {
		if (!repository || !isSpecification(path) || review.phase !== 'idle') return;
		if (!specificationSelection || specificationSelection.path !== path || editorPanes[0].activePath !== path) return;
		commandPaletteOpen = false;
		const tab = editorPanes[0].tabs.find((candidate) => candidate.path === path);
		if (!tab || tab.preview?.kind !== 'text' || tab.conflict !== undefined || tab.mapping?.status === 'running') return;
		if (allOpenTabs().some((candidate) => candidate.path !== path &&
			(candidate.dirty || candidate.saving || candidate.conflict !== undefined))) {
			editorPanes[0].tabs = editorPanes[0].tabs.map((candidate) => candidate.path === path ? {
				...candidate,
				mapping: { status: 'error', error: 'Save or resolve all open file changes before regenerating mappings.' }
			} : candidate);
			return;
		}
		if (tab.dirty && !(await saveTab(path, 0))) return;
		projectActionError = '';
		editorPanes[0].tabs = editorPanes[0].tabs.map((candidate) => candidate.path === path
			? { ...candidate, mapping: { status: 'running' } }
			: candidate);
		try {
			const result = await window.desktop.regenerateMappings({
				repositoryPath: repository.path,
				specificationPath: path
			});
			for (const pane of editorPanes) {
				pane.tabs = pane.tabs.map((candidate) => candidate.path === path ? {
					...candidate,
					metadata: result.metadata,
					metadataLoading: false,
					mapping: { status: 'complete', model: result.model, usage: result.usage }
				} : candidate);
			}
		} catch (error) {
			editorPanes[0].tabs = editorPanes[0].tabs.map((candidate) => candidate.path === path
				? { ...candidate, mapping: { status: 'error', error: errorMessage(error) } }
				: candidate);
		}
	}

	async function openRepositoryContextMenu(event: MouseEvent, node: RepositoryTreeNode, paneIndex: number): Promise<void> {
		event.preventDefault();
		activePaneIndex = paneIndex;
		try {
			const action = await window.desktop.showRepositoryContextMenu({ path: node.path, type: node.type });
			switch (action) {
				case 'new-file': showNewFile(node.path, paneIndex); break;
				case 'new-folder': showNewFolder(node.path, paneIndex); break;
				case 'open': await openFile(node, paneIndex); break;
				case 'reveal': await revealFile(node.path); break;
				case 'copy-path': await copyPath(node.path, 'absolute'); break;
				case 'copy-relative-path': await copyPath(node.path, 'relative'); break;
				case 'rename': showRenameFile(node.path); break;
				case 'delete': await deleteFile(node.path); break;
			}
		} catch (error) {
			window.alert(errorMessage(error));
		}
	}

	function openTreeContextMenu(event: MouseEvent, paneIndex: number): void {
		if (event.defaultPrevented) return;
		const root: RepositoryTreeNode = { type: 'directory', name: '', path: paneIndex === 0 ? specDirectory : '' };
		void openRepositoryContextMenu(event, root, paneIndex);
	}

	async function revealFile(path: string): Promise<void> {
		try { await window.desktop.revealFile(path); } catch (error) { window.alert(errorMessage(error)); }
	}

	async function copyPath(path: string, kind: 'absolute' | 'relative'): Promise<void> {
		try { await window.desktop.copyPath({ path, kind }); } catch (error) { window.alert(errorMessage(error)); }
	}

	function showRenameFile(path: string): void {
		renameFilePath = path;
		renameFileName = path.split('/').at(-1) ?? path;
		renameFileError = '';
		renameFileOpen = true;
		void tick().then(() => {
			const input = document.querySelector<HTMLInputElement>('#rename-file-name');
			input?.focus();
			input?.select();
		});
	}

	async function submitRenameFile(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		if (!repository || renamingFile || !renameFileName.trim()) return;
		const originalPath = renameFilePath;
		renamingFile = true;
		renameFileError = '';
		try {
			const nextPath = await window.desktop.renameFile({
				repositoryPath: repository.path,
				path: originalPath,
				name: renameFileName
			});
			let movedTab: OpenTab | undefined;
			let movedWasActive = false;
			for (const [paneIndex, pane] of editorPanes.entries()) {
				const originalIndex = pane.tabs.findIndex((tab) => tab.path === originalPath);
				if (originalIndex < 0) continue;
				const updatedTab: OpenTab = {
					...pane.tabs[originalIndex],
					path: nextPath,
					name: nextPath.split('/').at(-1) ?? nextPath,
					preview: pane.tabs[originalIndex].preview ? { ...pane.tabs[originalIndex].preview, path: nextPath } : undefined,
					metadata: undefined,
					highlighting: undefined
				};
				if (paneAcceptsPath(paneIndex, nextPath)) {
					pane.tabs = pane.tabs.map((tab) => tab.path === originalPath ? updatedTab : tab);
					if (pane.activePath === originalPath) pane.activePath = nextPath;
					continue;
				}
				movedTab = updatedTab;
				movedWasActive ||= pane.activePath === originalPath;
				pane.tabs = pane.tabs.filter((tab) => tab.path !== originalPath);
				if (pane.activePath === originalPath) pane.activePath = pane.tabs[Math.min(originalIndex, pane.tabs.length - 1)]?.path ?? null;
			}
			if (movedTab) {
				const targetPaneIndex = nextPath.toLowerCase().endsWith('.hz') ? 0 : 1;
				const targetPane = editorPanes[targetPaneIndex];
				if (!targetPane.tabs.some((tab) => tab.path === nextPath)) targetPane.tabs = [...targetPane.tabs, movedTab];
				if (movedWasActive) {
					targetPane.activePath = nextPath;
					activePaneIndex = targetPaneIndex;
				}
			}
			renameFileOpen = false;
		} catch (error) {
			renameFileError = errorMessage(error);
		} finally {
			renamingFile = false;
		}
	}

	async function deleteFile(path: string): Promise<void> {
		if (!repository) return;
		const matchingTabs = editorPanes.flatMap((pane) => pane.tabs.filter((tab) => tab.path === path));
		if (matchingTabs.some((tab) => tab.saving)) {
			window.alert('A file save is still in progress. Try again when it finishes.');
			return;
		}
		if (matchingTabs.length > 0 && !confirmDiscardChanges(`and delete ${matchingTabs[0].name}`, matchingTabs)) return;
		if (!window.confirm(`Delete ${path}? This cannot be undone.`)) return;
		try {
			await window.desktop.deleteFile({ repositoryPath: repository.path, path });
			for (const pane of editorPanes) {
				const tabIndex = pane.tabs.findIndex((tab) => tab.path === path);
				pane.tabs = pane.tabs.filter((candidate) => candidate.path !== path);
				if (pane.activePath === path) pane.activePath = pane.tabs[Math.min(tabIndex, pane.tabs.length - 1)]?.path ?? null;
			}
		} catch (error) {
			window.alert(errorMessage(error));
		}
	}

	async function refreshOpenMetadata(): Promise<void> {
		await Promise.all(editorPanes.flatMap((pane, paneIndex) =>
			pane.tabs.filter((tab) => isSpecification(tab.path)).map((tab) => loadTabMetadata(tab.path, paneIndex))
		));
	}

	function staleMetadata(metadata: GeneratedMetadataState | undefined): GeneratedMetadataState | undefined {
		if (!metadata || metadata.artifactStatus !== 'ready') return metadata;
		return {
			...metadata,
			highlighting: metadata.highlighting.status === 'current'
				? { status: 'stale', marks: metadata.highlighting.marks }
				: metadata.highlighting,
			// Unsaved spec edits leave the source untouched, so its ranges stay accurate.
			sourceMaps: metadata.sourceMaps.map((target) => target.status === 'current'
				? { path: target.path, status: 'stale', staleReason: 'specification', mappings: target.mappings }
				: target)
		};
	}

	function preserveEditedHighlighting(
		metadata: GeneratedMetadataState,
		previous: GeneratedMetadataState | undefined
	): GeneratedMetadataState {
		if (metadata.highlighting.status !== 'stale' || !previous?.highlighting.marks?.length) return metadata;
		return { ...metadata, highlighting: previous.highlighting };
	}

	async function openFile(node: RepositoryTreeNode, paneIndex: number): Promise<void> {
		if (node.type !== 'file' || !paneAcceptsPath(paneIndex, node.path)) return;
		activePaneIndex = paneIndex;
		const pane = editorPanes[paneIndex];
		if (pane.tabs.some((tab) => tab.path === node.path)) { pane.activePath = node.path; return; }
		pane.tabs = [...pane.tabs, { path: node.path, name: node.name, state: 'loading' }];
		pane.activePath = node.path;
		try {
			const preview = await window.desktop.readFile(node.path);
			pane.tabs = pane.tabs.map((tab) => tab.path === node.path ? { ...tab, state: 'ready', preview, buffer: preview.kind === 'text' ? preview.content : undefined } : tab);
			void loadTabMetadata(node.path, paneIndex);
		} catch (error) {
			pane.tabs = pane.tabs.map((tab) => tab.path === node.path ? { ...tab, state: 'error', error: errorMessage(error) } : tab);
		}
	}

	async function ensureSourceTab(path: string): Promise<void> {
		if (!paneAcceptsPath(1, path)) return;
		const pane = editorPanes[1];
		if (pane.tabs.some((tab) => tab.path === path)) return;
		pane.tabs = [...pane.tabs, {
			path,
			name: path.split('/').at(-1) ?? path,
			state: 'loading'
		}];
		try {
			const preview = await window.desktop.readFile(path);
			pane.tabs = pane.tabs.map((tab) => tab.path === path ? {
				...tab,
				state: 'ready',
				preview,
				buffer: preview.kind === 'text' ? preview.content : undefined
			} : tab);
		} catch (error) {
			pane.tabs = pane.tabs.map((tab) => tab.path === path ? {
				...tab,
				state: 'error',
				error: errorMessage(error)
			} : tab);
		}
	}

	function editFile(path: string, content: string, paneIndex: number): void {
		activePaneIndex = paneIndex;
		const pane = editorPanes[paneIndex];
		const tab = pane.tabs.find((candidate) => candidate.path === path);
		if (!tab || tab.preview?.kind !== 'text' || tab.conflict !== undefined) return;
		const dirty = content !== tab.preview.content;
		pane.tabs = pane.tabs.map((candidate) => candidate.path === path ? {
			...candidate,
			buffer: content,
			dirty,
			saveError: undefined,
			metadata: dirty ? staleMetadata(candidate.metadata) : candidate.metadata
		} : candidate);
		if (!dirty && isSpecification(path)) void loadTabMetadata(path, paneIndex);
	}

	function updateSpecificationSelection(path: string, range: SourceRange | null): void {
		specificationSelection = range ? { path, range } : null;
	}

	async function saveTab(path: string, paneIndex = activePaneIndex): Promise<boolean> {
		const pane = editorPanes[paneIndex];
		const tab = pane.tabs.find((candidate) => candidate.path === path);
		if (tab?.saving) return false;
		if (!tab?.dirty) return !tab?.conflict && !tab?.saveError;
		if (!repository || tab.preview?.kind !== 'text' || tab.buffer === undefined || tab.conflict !== undefined) return false;
		const content = tab.buffer;
		const expectedRevision = tab.preview.revision;
		pane.tabs = pane.tabs.map((candidate) => candidate.path === path ? { ...candidate, saving: true, saveError: undefined } : candidate);
		try {
			const result = await window.desktop.writeFile({ repositoryPath: repository.path, path, content, expectedRevision });
			if (result.status === 'conflict') {
				pane.tabs = pane.tabs.map((candidate) => candidate.path === path ? { ...candidate, saving: false, dirty: true, conflict: result.disk } : candidate);
				return false;
			}
			pane.tabs = pane.tabs.map((candidate) => {
				if (candidate.path !== path) return candidate;
				const dirty = candidate.buffer !== content;
				return { ...candidate, preview: result.preview, saving: false, dirty, saveError: undefined };
			});
			void refreshOpenMetadata();
			return true;
		} catch (error) {
			pane.tabs = pane.tabs.map((candidate) => candidate.path === path ? { ...candidate, saving: false, dirty: true, saveError: errorMessage(error) } : candidate);
			return false;
		}
	}

	async function closeTab(event: MouseEvent, path: string, paneIndex: number): Promise<void> {
		event.stopPropagation();
		activePaneIndex = paneIndex;
		const pane = editorPanes[paneIndex];
		const tab = pane.tabs.find((candidate) => candidate.path === path);
		if (!tab || tab.saving) return;
		if (hasUnsavedChanges(tab)) {
			const choice = await window.desktop.confirmUnsavedChanges(tab.name);
			if (choice === 'cancel' || (choice === 'save' && !await saveTab(path, paneIndex))) return;
		}
		const originalIndex = pane.tabs.findIndex((candidate) => candidate.path === path);
		if (originalIndex < 0) return;
		const wasActive = pane.activePath === path;
		pane.tabs = pane.tabs.filter((tab) => tab.path !== path);
		if (wasActive) pane.activePath = pane.tabs[Math.min(originalIndex, pane.tabs.length - 1)]?.path ?? null;
	}

	async function handleRepositoryChange(change: RepositoryChange): Promise<void> {
		if (!repository || change.repositoryPath !== repository.path) return;
		if (change.kind === 'tree') {
			const filePaths = new Set(collectFilePaths(change.tree));
			for (const pane of editorPanes) {
				pane.tabs = pane.tabs.map((tab) => {
					if (filePaths.has(tab.path) || tab.state === 'loading') return tab;
					if (tab.dirty || tab.saving) return { ...tab, conflict: null, dirty: true };
					return { ...tab, state: 'error', error: 'This file was renamed or deleted outside Huzzah.' };
				});
			}
			repositoryState = { status: 'ready', repository: { ...repository, tree: change.tree } };
			const removed = [...sourceContents.keys()].filter((path) => !filePaths.has(path));
			if (removed.length > 0) {
				const next = new Map(sourceContents);
				for (const path of removed) next.delete(path);
				sourceContents = next;
			}
			void refreshOpenMetadata();
			return;
		}
		void refreshOpenMetadata();
		if (sourceContents.has(change.path)) void loadSourceContent(change.path);
		const hasOpenTextTab = editorPanes.some((pane) => pane.tabs.some((tab) => tab.path === change.path && tab.preview?.kind === 'text'));
		if (!hasOpenTextTab) return;
		let disk: FilePreview | null = null;
		if (change.change !== 'deleted') {
			try { disk = await window.desktop.readFile(change.path); } catch { disk = null; }
		}
		for (const pane of editorPanes) {
			const current = pane.tabs.find((candidate) => candidate.path === change.path);
			if (!current) continue;
			if (current.dirty || current.saving) {
				pane.tabs = pane.tabs.map((candidate) => candidate.path === change.path ? { ...candidate, conflict: disk, dirty: true } : candidate);
				continue;
			}
			if (disk?.kind === 'text') {
				pane.tabs = pane.tabs.map((candidate) => candidate.path === change.path ? { ...candidate, preview: disk as TextPreview, buffer: disk.content, dirty: false, saveError: undefined } : candidate);
			} else {
				pane.tabs = pane.tabs.map((candidate) => candidate.path === change.path ? { ...candidate, state: 'error', error: change.change === 'deleted' ? 'This file was deleted outside Huzzah.' : 'This file is no longer editable text.' } : candidate);
			}
		}
	}

	function collectFilePaths(nodes: RepositoryTreeNode[]): string[] {
		return nodes.flatMap((node) => node.type === 'file' ? [node.path] : collectFilePaths(node.children ?? []));
	}

	function useDiskVersion(path: string, paneIndex: number): void {
		const pane = editorPanes[paneIndex];
		const tab = pane.tabs.find((candidate) => candidate.path === path);
		if (tab?.conflict?.kind !== 'text') return;
		const disk = tab.conflict;
		pane.tabs = pane.tabs.map((candidate) => candidate.path === path ? { ...candidate, preview: disk, buffer: disk.content, conflict: undefined, dirty: false, saveError: undefined } : candidate);
		void loadTabMetadata(path, paneIndex);
	}

	function keepLocalVersion(path: string, paneIndex: number): void {
		const pane = editorPanes[paneIndex];
		const tab = pane.tabs.find((candidate) => candidate.path === path);
		if (tab?.conflict?.kind !== 'text') return;
		const disk = tab.conflict;
		pane.tabs = pane.tabs.map((candidate) => candidate.path === path ? { ...candidate, preview: disk, conflict: undefined, dirty: true, saveError: undefined } : candidate);
		void saveTab(path, paneIndex);
	}

	function retrySave(path: string, paneIndex: number): void { void saveTab(path, paneIndex); }
	function formatBytes(bytes: number): string {
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}
	onMount(() => {
		const handleKeydown = (event: KeyboardEvent) => {
			if (event.key === 'Escape' && activePage === 'settings') { activePage = 'workspace'; return; }
			if (event.key === 'Escape' && historyOpen) { historyOpen = false; return; }
			const activePane = editorPanes[activePaneIndex];
			const activePath = activePane?.activePath;
			if (event.key === 'Escape' && commandPaletteOpen) { commandPaletteOpen = false; return; }
			if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'p') {
				event.preventDefault(); commandPaletteOpen = true; return;
			}
			if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'b' && repository) {
				event.preventDefault(); rightNavigatorVisible = !rightNavigatorVisible; return;
			}
			if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key === 'Enter') {
				event.preventDefault(); void openReview(); return;
			}
			if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.code === 'KeyM') {
				const selectedPath = specificationSelection?.path;
				if (selectedPath) {
					event.preventDefault();
					event.stopPropagation();
					void regenerateMappings(selectedPath);
				}
				return;
			}
			if (event.key === 'Escape' && newFileOpen) { newFileOpen = false; return; }
			if (event.key === 'Escape' && newFolderOpen) { newFolderOpen = false; return; }
			if (event.key === 'Escape' && renameFileOpen) { renameFileOpen = false; return; }
			// Escape closes an open assumptions or warnings popover first; it must not also reject the review.
			if (event.key === 'Escape' && document.querySelector('.review-popover')) return;
			if (event.key === 'Escape' && reviewProposal) { void rejectReview(); return; }
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'o') { event.preventDefault(); void chooseRepository(); }
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'w' && activePath) { event.preventDefault(); void closeTab(new MouseEvent('click'), activePath, activePaneIndex); }
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's' && activePath) { event.preventDefault(); void saveTab(activePath, activePaneIndex); }
		};
		window.addEventListener('keydown', handleKeydown, true);
		const unsubscribe = window.desktop.onRepositoryChange((change) => void handleRepositoryChange(change));
		const unsubscribeOpenRepository = window.desktop.onOpenRepositoryRequest(() => void chooseRepository());
		const unsubscribeNewProject = window.desktop.onNewProjectRequest(() => void newProject());
		const unsubscribeCloseRepository = window.desktop.onCloseRepositoryRequest(() => void closeRepository());
		const unsubscribeOpenSettings = window.desktop.onOpenSettingsRequest(() => { activePage = 'settings'; });
		const unsubscribeOpenHistory = window.desktop.onOpenHistoryRequest(() => void openHistory());
		const unsubscribeProject = window.desktop.onProjectStateChange((state) => {
			if (repository?.path === state.repositoryPath) {
				projectState = state;
				projectActionError = '';
				void refreshOpenMetadata();
			}
		});
		void window.desktop.getRepositoryState().then(applyRepositoryState).catch((error) => {
			repositoryError = errorMessage(error);
			repositoryState = { status: 'empty' };
		}).finally(() => { loadingRepository = false; });
		return () => { stopSynchronizationProgress(true); finishLayoutResize(); window.removeEventListener('keydown', handleKeydown, true); unsubscribe(); unsubscribeOpenRepository(); unsubscribeNewProject(); unsubscribeCloseRepository(); unsubscribeOpenSettings(); unsubscribeOpenHistory(); unsubscribeProject(); };
	});
</script>

<svelte:head><title>{activePage === 'settings' ? 'Settings — Huzzah' : repository ? `${repository.name} — Huzzah` : 'Huzzah'}</title></svelte:head>

{#if activePage === 'settings'}
	<SettingsPage onDone={() => activePage = 'workspace'} />
{:else}
<main class:has-header={repository !== null} class="app-shell">
	{#if repository}
		<header class="titlebar">
			<button
				class="repository-identity"
				onclick={chooseRepository}
				disabled={loadingRepository}
				aria-label={`Open another project. Current project: ${repository.name}, ${repository.path}`}
			>
				<strong>{repository.name}</strong><span>{repository.path}</span>
			</button>
			{#if !needsInitialization}
				<div class="source-view-toggle" role="group" aria-label="Workspace view">
					<button type="button" aria-pressed={sourceView === 'spec'} title="View the code through your spec" disabled={viewToggleLocked} onclick={() => setSourceView('spec')}>Spec</button>
					<button type="button" aria-pressed={sourceView === 'files'} title="Browse and edit the files on disk directly" disabled={viewToggleLocked} onclick={() => setSourceView('files')}>Files</button>
				</div>
			{/if}
		</header>
	{/if}
	{#if historyOpen}<HistoryPanel {history} loading={historyLoading} error={historyError} onClose={() => historyOpen = false} />{/if}

	{#if repositoryState.status === 'ready' && repository && needsInitialization}
		<Initialize repositoryName={repository.name} plan={shownInitializationPlan} initializing={finishingInitialization} error={projectActionError} onInitialize={initializeProject} onOpenRepository={chooseRepository} />
	{:else if repositoryState.status === 'ready' && repository}
		<div class="workspace">
			<!-- The spec pane stays mounted while hidden so its cursor and undo history survive. -->
			<div class="editor-columns" class:files-only={filesOnly} style={`grid-template-columns: ${filesOnly ? 'minmax(0, 1fr)' : `minmax(0, ${editorSplit}fr) 0px minmax(0, ${100 - editorSplit}fr)`}`}>
				{#each editorPanes as pane, editorIndex}
					{@const activeTab = activeTabFor(pane)}
					{@const displayedTree = displayedTreeFor(editorIndex)}
					<div class:active={activePaneIndex === editorIndex} class:hidden-pane={filesOnly && editorIndex === 0} class="editor-workspace" style={`grid-template-columns: ${editorIndex === 0 || (rightNavigatorVisible && sourceView === 'files') ? `${navigatorWidths[editorIndex]}px 0px ` : ''}minmax(0, 1fr)`} role="group" aria-label={`${editorIndex === 0 ? 'Left' : 'Right'} editor workspace`} onpointerdown={() => { if (editorIndex === 0 || sourceView === 'files') activePaneIndex = editorIndex; }}>
						{#if editorIndex === 1 && review.phase === 'preparing'}
							<section class="synchronization-panel" aria-label="Synchronization in progress">
								<div class="synchronization-sequence" role="status" aria-live="polite" aria-busy="true">
									<div class="synchronization-processes">
										<div class="synchronization-process">
											<span class="synchronization-label">HIGHLIGHTING</span>
											<div class="synchronization-track" role="progressbar" aria-label="Highlighting in progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round(highlightingProgress)}>
												<span class:finishing={synchronizationFinishing} style={`width: ${highlightingProgress}%`}></span>
											</div>
										</div>
										<div class="synchronization-process">
											<span class="synchronization-label">SYNCHRONIZING</span>
											<div class="synchronization-track" role="progressbar" aria-label="Synchronization in progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round(synchronizationProgress)}>
												<span class:finishing={synchronizationFinishing} style={`width: ${synchronizationProgress}%`}></span>
											</div>
										</div>
									</div>
								</div>
							</section>
						{:else if editorIndex === 1 && reviewProposal}
							<ReviewPanel proposal={reviewProposal} busy={review.phase === 'committing' || review.phase === 'refreshing-highlighting' ? review.phase : null} onReject={() => void rejectReview()} onApprove={(message, description) => void approveReview(message, description)} onRetry={() => void openReview()} onRetryHighlighting={(path) => void retryProposalHighlighting(path)} onSelectFile={(file) => selectedReviewFile = file} />
						{:else if editorIndex === 1 && sourceView === 'spec'}
							<SourceExcerpts
								specificationPath={activeSpecificationTab?.state === 'ready' ? activeSpecificationTab.path : null}
								metadata={excerptMetadata}
								metadataLoading={activeSpecificationTab?.metadataLoading}
								contents={sourceContents}
								selected={excerptSelections}
								unsavedPaths={unsavedSourcePaths}
								{mappingShortcut}
								onOpenFile={(path, line) => void openSourceInFull(path, line)}
							/>
						{:else}
						{#if editorIndex === 0 || rightNavigatorVisible}
							<aside class="sidebar">
								<nav class="file-navigator" aria-label={`${editorIndex === 0 ? 'Left' : 'Right'} project files`}>
									<div class="file-tree" role="presentation" oncontextmenu={(event) => openTreeContextMenu(event, editorIndex)}>
										{#if displayedTree.length === 0}<div class="tree-empty">{editorIndex === 0 ? 'No specifications yet.' : 'No source files.'}</div>{:else}
											{#each visibleNodesFor(pane, editorIndex) as node (node.path)}
												<button class:active={node.type === 'file' && pane.activePath === node.path} class="tree-row" style={`--depth: ${node.depth}`} onclick={() => node.type === 'directory' ? toggleDirectory(node.path, editorIndex) : openFile(node, editorIndex)} oncontextmenu={(event) => void openRepositoryContextMenu(event, node, editorIndex)} title={node.path}>
													{#if node.type === 'directory'}<ChevronRight class={`tree-chevron${pane.expandedPaths.has(node.path) ? ' expanded' : ''}`} size={12} strokeWidth={1.5} aria-hidden="true" /><Folder class="tree-icon" size={13} strokeWidth={1.5} aria-hidden="true" />{:else}<span class="tree-spacer"></span><FileIcon class="tree-icon" size={13} strokeWidth={1.5} aria-hidden="true" />{/if}
													<span class="tree-name">{node.name}</span>
												</button>
											{/each}
										{/if}
									</div>
								</nav>
							</aside>
							<button
								class="column-resize navigator-resize"
								class:dragging={layoutDrag?.kind === 'navigator' && layoutDrag.paneIndex === editorIndex}
								aria-label={`Resize ${editorIndex === 0 ? 'left' : 'right'} file navigator`}
								type="button"
								title="Drag to resize file navigator"
								onpointerdown={(event) => beginNavigatorResize(event, editorIndex)}
								onkeydown={(event) => resizeNavigatorWithKeyboard(event, editorIndex)}
								ondblclick={() => navigatorWidths[editorIndex] = 180}
							><span></span><ChevronsLeftRight class="resize-icon" size={16} strokeWidth={1.75} aria-hidden="true" /></button>
						{/if}

						<section class="editor-area" aria-label={editorIndex === 0 ? 'Left editor' : 'Right editor'}>
							{#if pane.tabs.length > 0}<div class="tabs" role="tablist" aria-label="Open files">
								{#each pane.tabs as tab (tab.path)}
									{@const fileIconUrl = fileTypeIconUrl(tab.path)}
									<div class:active={tab.path === pane.activePath} class:attention={tab.conflict !== undefined || !!tab.saveError} class="tab">
										<button class="tab-select" role="tab" aria-selected={tab.path === pane.activePath} onclick={() => { activePaneIndex = editorIndex; pane.activePath = tab.path; }}>
											{#if fileIconUrl}<span class="tab-file-type-icon"><img src={fileIconUrl} alt="" aria-hidden="true" /></span>{:else}<span class="tab-file-mark"></span>{/if}
											<span>{tab.name}</span>
										</button>
										<button class:dirty={hasUnsavedChanges(tab)} class="tab-close" aria-label={`Close ${tab.name}${hasUnsavedChanges(tab) ? ', unsaved changes' : ''}`} onclick={(event) => void closeTab(event, tab.path, editorIndex)}><X size={14} strokeWidth={1.5} aria-hidden="true" /></button>
									</div>
								{/each}
							</div>{/if}

							{#if activeTab}
								<div class="editor-content">
									{#if activeTab.state === 'loading'}
										<div class="loading-file" aria-live="polite"><span class="loader-line"></span><span class="loader-line short"></span><span class="loader-line medium"></span><p>READING {activeTab.name.toUpperCase()}</p></div>
									{:else if activeTab.state === 'error'}
										<div class="message-state error-state"><span class="state-code">FILE / ERROR</span><h2>Couldn’t keep this file open.</h2><p>{activeTab.error}</p></div>
									{:else if activeTab.preview?.kind === 'text'}
										<div class="text-editor-shell" class:unsaved={hasUnsavedChanges(activeTab)}>
											{#if activeTab.conflict !== undefined}
												<div class="conflict-banner" role="alert"><div><strong>FILE CHANGED ON DISK</strong><span>{activeTab.conflict ? 'Choose which version to keep. Huzzah did not overwrite the external edit.' : 'The file was removed outside Huzzah. Your edit remains open and has not been written.'}</span></div>{#if activeTab.conflict?.kind === 'text'}<div class="banner-actions"><button onclick={() => useDiskVersion(activeTab.path, editorIndex)}>USE DISK</button><button class="primary" onclick={() => keepLocalVersion(activeTab.path, editorIndex)}>KEEP MINE</button></div>{/if}</div>
											{:else if activeTab.saveError}
												<div class="conflict-banner save-error" role="alert"><div><strong>SAVE FAILED</strong><span>{activeTab.saveError}</span></div><div class="banner-actions"><button class="primary" onclick={() => retrySave(activeTab.path, editorIndex)}>RETRY</button></div></div>
											{/if}
											{#if activeTab.highlighting?.status === 'error'}<div class="highlight-result error" role="alert"><span>{activeTab.highlighting.error}</span><button onclick={() => regenerateHighlighting(activeTab.path, editorIndex)}>RETRY</button></div>{/if}
											{#if activeTab.mapping?.status === 'running'}<div class="highlight-result" role="status"><span>Regenerating source mappings…</span></div>
											{:else if activeTab.mapping?.status === 'error'}<div class="highlight-result error" role="alert"><span>{activeTab.mapping.error}</span><button onclick={() => regenerateMappings(activeTab.path)}>RETRY</button></div>{/if}
											<CodeViewer
												path={activeTab.path}
												content={activeTab.buffer ?? activeTab.preview.content}
												highlights={highlightsFor(activeTab)}
												reveal={activeTab.reveal}
												onChange={(content) => editFile(activeTab.path, content, editorIndex)}
												onSelectionChange={editorIndex === 0 ? (range) => updateSpecificationSelection(activeTab.path, range) : undefined}
											/>
										</div>
									{:else if activeTab.preview?.kind === 'unsupported'}
										{#if activeTab.preview.content !== null}<div class="unsupported-header"><span>PLAIN TEXT PREVIEW</span>{activeTab.preview.reason}</div><pre class="plain-preview">{activeTab.preview.content}</pre>
										{:else}<div class="message-state unsupported-state"><span class="binary-glyph" aria-hidden="true">01</span><span class="state-code">UNSUPPORTED / {formatBytes(activeTab.preview.size)}</span><h2>Preview unavailable.</h2><p>{activeTab.preview.reason}</p></div>{/if}
									{/if}
								</div>
							{:else}<div class="welcome-state"></div>{/if}
						</section>
						{/if}
					</div>
					{#if editorIndex === 0}
						<div class="editor-divider" class:hidden-pane={filesOnly}>
							<button
								class="column-resize editor-resize"
								class:dragging={layoutDrag?.kind === 'editors'}
								aria-label="Resize editor columns"
								type="button"
								title="Drag to resize editors"
								onpointerdown={beginEditorResize}
								onkeydown={resizeEditorsWithKeyboard}
								ondblclick={() => editorSplit = 50}
							><span></span><ChevronsLeftRight class="resize-icon" size={16} strokeWidth={1.75} aria-hidden="true" /></button>
							{#if canSync && !reviewProposal}
								<button
									class="divider-sync available"
									type="button"
									aria-label={review.phase === 'preparing' ? 'Preparing synchronization review' : 'Synchronize editor panes'}
									title={`Review and synchronize changes (${synchronizationShortcut})`}
									onclick={() => openReview()}
									disabled={review.phase === 'preparing'}
								><span>Sync</span><ChevronsRight size={14} strokeWidth={1.75} aria-hidden="true" /></button>
							{/if}
						</div>
					{/if}
				{/each}
			</div>
		</div>
	{:else}
		<Launch {repositoryState} {repositoryError} {loadingRepository} {newProject} {chooseRepository} />
	{/if}
</main>
{/if}

{#if commandPaletteOpen}
	<div class="palette-backdrop" role="presentation" onclick={(event) => { if (event.target === event.currentTarget) commandPaletteOpen = false; }}>
		<div class="command-palette" role="dialog" aria-modal="true" aria-label="Command palette">
			<header><span>COMMAND PALETTE</span><kbd>{shortcutKey}⇧P</kbd></header>
			<button disabled={!focusedTab || !isSpecification(focusedTab.path) || focusedTab.highlighting?.status === 'running'} onclick={() => focusedTab && regenerateHighlighting(focusedTab.path, activePaneIndex)}>
				<strong>Regenerate Highlighting</strong><span>{focusedTab && isSpecification(focusedTab.path) ? focusedTab.path : 'Open a specification to run this command'}</span>
			</button>
			<button disabled={!specificationSelection || editorPanes[0].activePath !== specificationSelection.path || review.phase !== 'idle'} onclick={() => specificationSelection && regenerateMappings(specificationSelection.path)}>
				<strong>Regenerate Source Mappings</strong><span>{specificationSelection ? `${specificationSelection.path} · ${mappingShortcut}` : 'Place the cursor in a specification to run this command'}</span>
			</button>
		</div>
	</div>
{/if}

{#if newFileOpen}
	<div class="modal-backdrop" role="presentation" onclick={(event) => { if (event.target === event.currentTarget && !creatingFile) newFileOpen = false; }}>
		<div class="new-file-dialog" role="dialog" aria-modal="true" aria-labelledby="new-file-title">
			<form onsubmit={submitNewFile}>
				<header><div><h2 id="new-file-title">New file</h2></div><button type="button" aria-label="Close new file dialog" onclick={() => newFileOpen = false} disabled={creatingFile}><X size={18} strokeWidth={1.5} aria-hidden="true" /></button></header>
				<input id="new-file-path" aria-label="Path relative to project" bind:value={newFilePath} spellcheck="false" autocomplete="off" disabled={creatingFile} />
				{#if newFileError}<p class="new-file-error" role="alert">{newFileError}</p>{/if}
				<footer><button type="button" onclick={() => newFileOpen = false} disabled={creatingFile}>CANCEL</button><button class="primary" type="submit" disabled={creatingFile || !newFilePath.trim()}>{creatingFile ? 'SAVING…' : 'SAVE'}</button></footer>
			</form>
		</div>
	</div>
{/if}

{#if newFolderOpen}
	<div class="modal-backdrop" role="presentation" onclick={(event) => { if (event.target === event.currentTarget && !creatingFolder) newFolderOpen = false; }}>
		<div class="new-file-dialog" role="dialog" aria-modal="true" aria-labelledby="new-folder-title">
			<form onsubmit={submitNewFolder}>
				<header><div><span>FILES / CREATE</span><h2 id="new-folder-title">New folder</h2></div><button type="button" aria-label="Close new folder dialog" onclick={() => newFolderOpen = false} disabled={creatingFolder}><X size={18} strokeWidth={1.5} aria-hidden="true" /></button></header>
				<label for="new-folder-path">PATH RELATIVE TO PROJECT</label>
				<input id="new-folder-path" bind:value={newFolderPath} spellcheck="false" autocomplete="off" disabled={creatingFolder} />
				{#if newFolderError}<p class="new-file-error" role="alert">{newFolderError}</p>{:else}<p>The new folder will be created inside the selected folder.</p>{/if}
				<footer><button type="button" onclick={() => newFolderOpen = false} disabled={creatingFolder}>CANCEL</button><button class="primary" type="submit" disabled={creatingFolder || !newFolderPath.trim()}>{creatingFolder ? 'CREATING…' : 'CREATE FOLDER'}</button></footer>
			</form>
		</div>
	</div>
{/if}

{#if renameFileOpen}
	<div class="modal-backdrop" role="presentation" onclick={(event) => { if (event.target === event.currentTarget && !renamingFile) renameFileOpen = false; }}>
		<div class="new-file-dialog" role="dialog" aria-modal="true" aria-labelledby="rename-file-title">
			<form onsubmit={submitRenameFile}>
				<header><div><span>FILES / RENAME</span><h2 id="rename-file-title">Rename file</h2></div><button type="button" aria-label="Close rename file dialog" onclick={() => renameFileOpen = false} disabled={renamingFile}><X size={18} strokeWidth={1.5} aria-hidden="true" /></button></header>
				<label for="rename-file-name">NEW FILE NAME</label>
				<input id="rename-file-name" bind:value={renameFileName} spellcheck="false" autocomplete="off" disabled={renamingFile} />
				{#if renameFileError}<p class="new-file-error" role="alert">{renameFileError}</p>{:else}<p>{renameFilePath}</p>{/if}
				<footer><button type="button" onclick={() => renameFileOpen = false} disabled={renamingFile}>CANCEL</button><button class="primary" type="submit" disabled={renamingFile || !renameFileName.trim()}>{renamingFile ? 'RENAMING…' : 'RENAME'}</button></footer>
			</form>
		</div>
	</div>
{/if}
