<script lang="ts">
	import { onMount, tick } from 'svelte';
	import type {
		FilePreview,
		GeneratedMetadataState,
		HuzzahProjectState,
		InferenceModel,
		InferenceUsage,
		RepositoryChange,
		RepositoryState,
		RepositoryTreeNode,
		ReviewProposal
	} from '../../shared/desktop';
	import CodeViewer from './CodeViewer.svelte';
	import ReviewPanel from './ReviewPanel.svelte';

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
		metadata?: GeneratedMetadataState;
		metadataLoading?: boolean;
		metadataRequest?: number;
		highlighting?: {
			status: 'running' | 'complete' | 'error';
			model?: InferenceModel;
			usage?: InferenceUsage;
			error?: string;
		};
	};
	type VisibleNode = RepositoryTreeNode & { depth: number };

	let repositoryState = $state<RepositoryState>({ status: 'empty' });
	let loadingRepository = $state(true);
	let repositoryError = $state('');
	let tabs = $state<OpenTab[]>([]);
	let activePath = $state<string | null>(null);
	let expandedPaths = $state(new Set<string>());
	let showAllFiles = $state(false);
	let projectState = $state<HuzzahProjectState | null>(null);
	let projectActionError = $state('');
	let initializingProject = $state(false);
	let loadingReview = $state(false);
	let reviewProposal = $state<ReviewProposal | null>(null);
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
	let metadataRequest = 0;
	let synchronizationFrame: number | undefined;
	let synchronizationRun = 0;

	let repository = $derived(repositoryState.status === 'ready' ? repositoryState.repository : null);
	let activeTab = $derived(tabs.find((tab) => tab.path === activePath) ?? null);
	let hasSpecifications = $derived(treeContainsSpecification(repository?.tree ?? []));
	let displayedTree = $derived(showAllFiles || !hasSpecifications
		? repository?.tree ?? []
		: specificationTree(repository?.tree ?? []));
	let visibleNodes = $derived(flattenTree(displayedTree, expandedPaths));
	let shortcutKey = $derived(window.desktop.platform === 'darwin' ? '⌘' : 'Ctrl');
	let specificationChanges = $derived(projectState?.git.status === 'ready' ? projectState.git.changes : []);
	let canSync = $derived(projectState?.config.status === 'ready' && projectState?.git.status === 'ready' && specificationChanges.length > 0);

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

	function specificationTree(nodes: RepositoryTreeNode[]): RepositoryTreeNode[] {
		return nodes.flatMap((node): RepositoryTreeNode[] => {
			if (isSpecificationFile(node)) return [node];
			if (node.type !== 'directory') return [];
			const children = specificationTree(node.children ?? []);
			return children.length > 0 ? [{ ...node, children }] : [];
		});
	}

	function specificationDirectoryPaths(nodes: RepositoryTreeNode[]): string[] {
		return nodes.flatMap((node) => node.type === 'directory' && treeContainsSpecification(node.children ?? [])
			? [node.path, ...specificationDirectoryPaths(node.children ?? [])]
			: []);
	}

	function errorMessage(error: unknown): string {
		return error instanceof Error ? error.message : 'An unexpected desktop error occurred.';
	}

	function prefersReducedMotion(): boolean {
		return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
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
		loadingReview = false;
		repositoryState = nextState;
		repositoryError = '';
		if (nextState.status === 'ready') {
			newFileOpen = false;
			reviewProposal = null;
			showAllFiles = false;
			tabs = [];
			activePath = null;
			const specificationDirectories = specificationDirectoryPaths(nextState.repository.tree);
			expandedPaths = new Set(specificationDirectories.length > 0
				? specificationDirectories
				: nextState.repository.tree.filter((node) => node.type === 'directory').slice(0, 2).map((node) => node.path));
			projectState = null;
			void loadProjectState(nextState.repository.path);
		}
	}

	async function loadProjectState(repositoryPath: string): Promise<void> {
		try {
			const state = await window.desktop.getProjectState();
			if (state?.repositoryPath === repositoryPath && repository?.path === repositoryPath) {
				projectState = state;
				void refreshOpenMetadata();
			}
		} catch (error) {
			projectActionError = errorMessage(error);
		}
	}

	function confirmDiscardChanges(scope: string, candidates = tabs): boolean {
		if (candidates.some((tab) => tab.saving)) {
			window.alert('A file save is still in progress. Try again when it finishes.');
			return false;
		}
		const changed = candidates.filter((tab) => tab.dirty || tab.conflict !== undefined || !!tab.saveError);
		if (changed.length === 0) return true;
		return window.confirm(`Discard unsaved changes ${scope}?`);
	}

	async function chooseRepository(): Promise<void> {
		if (loadingRepository || !confirmDiscardChanges('before opening another repository')) return;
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

	async function closeRepository(): Promise<void> {
		if (!confirmDiscardChanges('and close this repository')) return;
		try {
			await window.desktop.closeRepository();
			stopSynchronizationProgress(true);
			loadingReview = false;
			repositoryState = { status: 'empty' };
			projectState = null;
			reviewProposal = null;
			newFileOpen = false;
			tabs = [];
			activePath = null;
			expandedPaths = new Set();
			repositoryError = '';
		} catch (error) {
			repositoryError = errorMessage(error);
		}
	}

	function suggestedFilePath(directory?: string): string {
		if (directory !== undefined) return `${directory ? `${directory}/` : ''}untitled.hz`;
		if (projectState?.config.status === 'ready' && projectState.config.specifications.length === 0) {
			return `${projectState.config.specDirectory}/untitled.hz`;
		}
		const activeDirectory = activePath?.split('/').slice(0, -1).join('/') ?? '';
		const extension = activePath?.toLowerCase().endsWith('.hz') ? '.hz' : '.txt';
		return `${activeDirectory ? `${activeDirectory}/` : ''}untitled${extension}`;
	}

	function showNewFile(directory?: string): void {
		newFilePath = suggestedFilePath(directory);
		newFileError = '';
		newFileOpen = true;
		void tick().then(() => {
			const input = document.querySelector<HTMLInputElement>('#new-file-path');
			input?.focus();
			input?.select();
		});
	}

	function showNewFolder(directory: string): void {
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
			expandedPaths = new Set([...expandedPaths, path]);
			showAllFiles = true;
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
			expandedPaths = new Set([...expandedPaths, ...directories]);
			tabs = [...tabs, {
				path: preview.path,
				name: pathParts.at(-1) ?? preview.path,
				state: 'ready',
				preview,
				buffer: preview.content,
				dirty: false
			}];
			activePath = preview.path;
			newFileOpen = false;
		} catch (error) {
			newFileError = errorMessage(error);
		} finally {
			creatingFile = false;
		}
	}

	async function initializeProject(): Promise<void> {
		if (!repository || initializingProject) return;
		initializingProject = true;
		projectActionError = '';
		try {
			projectState = await window.desktop.initializeProject();
		} catch (error) {
			projectActionError = errorMessage(error);
		} finally {
			initializingProject = false;
		}
	}

	async function openReview(): Promise<void> {
		if (!repository || !canSync || loadingReview) return;
		if (tabs.some((tab) => tab.dirty || tab.saving || tab.conflict !== undefined)) {
			projectActionError = 'Save or resolve all open file changes before reviewing synchronization.';
			return;
		}
		loadingReview = true;
		projectActionError = '';
		const repositoryPath = repository.path;
		const progressRun = startSynchronizationProgress();
		try {
			const proposal = await window.desktop.startSynchronization({ repositoryPath });
			await Promise.all([finishSynchronizationProgress(progressRun), refreshOpenMetadata()]);
			if (progressRun === synchronizationRun && repository?.path === repositoryPath) reviewProposal = proposal;
		} catch (error) {
			if (progressRun === synchronizationRun) {
				stopSynchronizationProgress();
				projectActionError = errorMessage(error);
				loadingReview = false;
				synchronizationRun += 1;
			}
		} finally {
			if (progressRun === synchronizationRun) loadingReview = false;
		}
	}

	async function rejectReview(): Promise<void> {
		const proposal = reviewProposal;
		if (!repository || !proposal || proposal.status === 'error') {
			reviewProposal = null;
			return;
		}
		try {
			await window.desktop.rejectSynchronization({ repositoryPath: repository.path, proposalId: proposal.id });
			reviewProposal = null;
		} catch (error) {
			projectActionError = errorMessage(error);
		}
	}

	async function approveReview(mode: import('../../shared/desktop').ApprovalMode, commitMessage: string, commitDescription: string): Promise<void> {
		const proposal = reviewProposal;
		if (!repository || !proposal || proposal.status !== 'ready' || loadingReview) return;
		loadingReview = true;
		projectActionError = '';
		try {
			const result = await window.desktop.approveSynchronization({
				repositoryPath: repository.path,
				proposalId: proposal.id,
				mode,
				commitMessage,
				commitDescription
			});
			if (result.status === 'stale') reviewProposal = result;
			else reviewProposal = null;
		} catch (error) {
			projectActionError = errorMessage(error);
		} finally {
			loadingReview = false;
		}
	}

	async function retryProposalHighlighting(specificationPath: string): Promise<void> {
		const proposal = reviewProposal;
		if (!repository || !proposal || proposal.status !== 'ready' || loadingReview) return;
		loadingReview = true;
		projectActionError = '';
		try {
			reviewProposal = await window.desktop.retryProposalHighlighting({
				repositoryPath: repository.path,
				proposalId: proposal.id,
				specificationPath
			});
			await refreshOpenMetadata();
		} catch (error) {
			projectActionError = errorMessage(error);
		} finally {
			loadingReview = false;
		}
	}

	function toggleDirectory(path: string): void {
		const next = new Set(expandedPaths);
		if (next.has(path)) next.delete(path);
		else next.add(path);
		expandedPaths = next;
	}

	function isSpecification(path: string): boolean {
		return projectState?.config.status === 'ready' && projectState.config.specifications.includes(path);
	}

	async function loadTabMetadata(path: string): Promise<void> {
		if (!isSpecification(path) || !tabs.some((tab) => tab.path === path)) return;
		const request = ++metadataRequest;
		tabs = tabs.map((tab) => tab.path === path ? { ...tab, metadataLoading: true, metadataRequest: request } : tab);
		try {
			const metadata = await window.desktop.getGeneratedMetadata(path);
			tabs = tabs.map((tab) => {
				if (tab.path !== path || tab.metadataRequest !== request) return tab;
				const nextMetadata = tab.dirty ? staleMetadata(metadata) : preserveEditedHighlighting(metadata, tab.metadata);
				return { ...tab, metadata: nextMetadata, metadataLoading: false };
			});
		} catch {
			tabs = tabs.map((tab) => tab.path === path && tab.metadataRequest === request ? { ...tab, metadataLoading: false } : tab);
		}
	}

	async function regenerateHighlighting(path: string): Promise<void> {
		if (!repository || !isSpecification(path)) return;
		commandPaletteOpen = false;
		const tab = tabs.find((candidate) => candidate.path === path);
		if (!tab || tab.preview?.kind !== 'text' || tab.conflict !== undefined) return;
		if (tab.dirty && !(await saveTab(path))) return;
		tabs = tabs.map((candidate) => candidate.path === path
			? { ...candidate, highlighting: { status: 'running' } }
			: candidate);
		try {
			const result = await window.desktop.regenerateHighlighting({
				repositoryPath: repository.path,
				specificationPath: path
			});
			tabs = tabs.map((candidate) => candidate.path === path ? {
				...candidate,
				metadata: result.metadata,
				metadataLoading: false,
				highlighting: { status: 'complete', model: result.model, usage: result.usage }
			} : candidate);
		} catch (error) {
			tabs = tabs.map((candidate) => candidate.path === path
				? { ...candidate, highlighting: { status: 'error', error: errorMessage(error) } }
				: candidate);
		}
	}

	async function openRepositoryContextMenu(event: MouseEvent, node: RepositoryTreeNode): Promise<void> {
		event.preventDefault();
		try {
			const action = await window.desktop.showRepositoryContextMenu({ path: node.path, type: node.type });
			switch (action) {
				case 'new-file': showNewFile(node.path); break;
				case 'new-folder': showNewFolder(node.path); break;
				case 'open': await openFile(node); break;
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
			tabs = tabs.map((tab) => tab.path === originalPath ? {
				...tab,
				path: nextPath,
				name: nextPath.split('/').at(-1) ?? nextPath,
				preview: tab.preview ? { ...tab.preview, path: nextPath } : undefined,
				metadata: undefined,
				highlighting: undefined
			} : tab);
			if (activePath === originalPath) activePath = nextPath;
			renameFileOpen = false;
		} catch (error) {
			renameFileError = errorMessage(error);
		} finally {
			renamingFile = false;
		}
	}

	async function deleteFile(path: string): Promise<void> {
		if (!repository) return;
		const tabIndex = tabs.findIndex((tab) => tab.path === path);
		const tab = tabs[tabIndex];
		if (tab?.saving) {
			window.alert('A file save is still in progress. Try again when it finishes.');
			return;
		}
		if (tab && !confirmDiscardChanges(`and delete ${tab.name}`, [tab])) return;
		if (!window.confirm(`Delete ${path}? This cannot be undone.`)) return;
		try {
			await window.desktop.deleteFile({ repositoryPath: repository.path, path });
			tabs = tabs.filter((candidate) => candidate.path !== path);
			if (activePath === path) activePath = tabs[Math.min(tabIndex, tabs.length - 1)]?.path ?? null;
		} catch (error) {
			window.alert(errorMessage(error));
		}
	}

	async function refreshOpenMetadata(): Promise<void> {
		await Promise.all(tabs.filter((tab) => isSpecification(tab.path)).map((tab) => loadTabMetadata(tab.path)));
	}

	function staleMetadata(metadata: GeneratedMetadataState | undefined): GeneratedMetadataState | undefined {
		if (!metadata || metadata.artifactStatus !== 'ready') return metadata;
		return {
			...metadata,
			highlighting: metadata.highlighting.status === 'current'
				? { status: 'stale', marks: metadata.highlighting.marks }
				: metadata.highlighting,
			sourceMaps: metadata.sourceMaps.map((target) => target.status === 'current'
				? { path: target.path, status: 'stale' }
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

	async function openFile(node: RepositoryTreeNode): Promise<void> {
		if (node.type !== 'file') return;
		if (tabs.some((tab) => tab.path === node.path)) { activePath = node.path; return; }
		tabs = [...tabs, { path: node.path, name: node.name, state: 'loading' }];
		activePath = node.path;
		try {
			const preview = await window.desktop.readFile(node.path);
			tabs = tabs.map((tab) => tab.path === node.path ? { ...tab, state: 'ready', preview, buffer: preview.kind === 'text' ? preview.content : undefined } : tab);
			void loadTabMetadata(node.path);
		} catch (error) {
			tabs = tabs.map((tab) => tab.path === node.path ? { ...tab, state: 'error', error: errorMessage(error) } : tab);
		}
	}

	function editFile(path: string, content: string): void {
		const tab = tabs.find((candidate) => candidate.path === path);
		if (!tab || tab.preview?.kind !== 'text' || tab.conflict !== undefined) return;
		const dirty = content !== tab.preview.content;
		tabs = tabs.map((candidate) => candidate.path === path ? {
			...candidate,
			buffer: content,
			dirty,
			saveError: undefined,
			metadata: dirty ? staleMetadata(candidate.metadata) : candidate.metadata
		} : candidate);
		if (!dirty && isSpecification(path)) void loadTabMetadata(path);
	}

	async function saveTab(path: string): Promise<boolean> {
		const tab = tabs.find((candidate) => candidate.path === path);
		if (tab?.saving) return false;
		if (!tab?.dirty) return !tab?.conflict && !tab?.saveError;
		if (!repository || tab.preview?.kind !== 'text' || tab.buffer === undefined || tab.conflict !== undefined) return false;
		const content = tab.buffer;
		const expectedRevision = tab.preview.revision;
		tabs = tabs.map((candidate) => candidate.path === path ? { ...candidate, saving: true, saveError: undefined } : candidate);
		try {
			const result = await window.desktop.writeFile({ repositoryPath: repository.path, path, content, expectedRevision });
			if (result.status === 'conflict') {
				tabs = tabs.map((candidate) => candidate.path === path ? { ...candidate, saving: false, dirty: true, conflict: result.disk } : candidate);
				return false;
			}
			tabs = tabs.map((candidate) => {
				if (candidate.path !== path) return candidate;
				const dirty = candidate.buffer !== content;
				return { ...candidate, preview: result.preview, saving: false, dirty, saveError: undefined };
			});
			void refreshOpenMetadata();
			return true;
		} catch (error) {
			tabs = tabs.map((candidate) => candidate.path === path ? { ...candidate, saving: false, dirty: true, saveError: errorMessage(error) } : candidate);
			return false;
		}
	}

	async function closeTab(event: MouseEvent, path: string): Promise<void> {
		event.stopPropagation();
		const originalIndex = tabs.findIndex((tab) => tab.path === path);
		const tab = tabs[originalIndex];
		if (!tab || tab.saving || !confirmDiscardChanges(`in ${tab.name}`, [tab])) return;
		const wasActive = activePath === path;
		tabs = tabs.filter((tab) => tab.path !== path);
		if (wasActive) activePath = tabs[Math.min(originalIndex, tabs.length - 1)]?.path ?? null;
	}

	async function handleRepositoryChange(change: RepositoryChange): Promise<void> {
		if (!repository || change.repositoryPath !== repository.path) return;
		if (change.kind === 'tree') {
			const filePaths = new Set(collectFilePaths(change.tree));
			tabs = tabs.map((tab) => {
				if (filePaths.has(tab.path) || tab.state === 'loading') return tab;
				if (tab.dirty || tab.saving) return { ...tab, conflict: null, dirty: true };
				return { ...tab, state: 'error', error: 'This file was renamed or deleted outside Huzzah.' };
			});
			repositoryState = { status: 'ready', repository: { ...repository, tree: change.tree } };
			void refreshOpenMetadata();
			return;
		}
		void refreshOpenMetadata();
		const tab = tabs.find((candidate) => candidate.path === change.path);
		if (!tab || tab.preview?.kind !== 'text') return;
		let disk: FilePreview | null = null;
		if (change.change !== 'deleted') {
			try { disk = await window.desktop.readFile(change.path); } catch { disk = null; }
		}
		const current = tabs.find((candidate) => candidate.path === change.path);
		if (!current) return;
		if (current.dirty || current.saving) {
			tabs = tabs.map((candidate) => candidate.path === change.path ? { ...candidate, conflict: disk, dirty: true } : candidate);
			return;
		}
		if (disk?.kind === 'text') {
			tabs = tabs.map((candidate) => candidate.path === change.path ? { ...candidate, preview: disk as TextPreview, buffer: disk.content, dirty: false, saveError: undefined } : candidate);
		} else {
			tabs = tabs.map((candidate) => candidate.path === change.path ? { ...candidate, state: 'error', error: change.change === 'deleted' ? 'This file was deleted outside Huzzah.' : 'This file is no longer editable text.' } : candidate);
		}
	}

	function collectFilePaths(nodes: RepositoryTreeNode[]): string[] {
		return nodes.flatMap((node) => node.type === 'file' ? [node.path] : collectFilePaths(node.children ?? []));
	}

	function useDiskVersion(path: string): void {
		const tab = tabs.find((candidate) => candidate.path === path);
		if (tab?.conflict?.kind !== 'text') return;
		const disk = tab.conflict;
		tabs = tabs.map((candidate) => candidate.path === path ? { ...candidate, preview: disk, buffer: disk.content, conflict: undefined, dirty: false, saveError: undefined } : candidate);
		void loadTabMetadata(path);
	}

	function keepLocalVersion(path: string): void {
		const tab = tabs.find((candidate) => candidate.path === path);
		if (tab?.conflict?.kind !== 'text') return;
		const disk = tab.conflict;
		tabs = tabs.map((candidate) => candidate.path === path ? { ...candidate, preview: disk, conflict: undefined, dirty: true, saveError: undefined } : candidate);
		void saveTab(path);
	}

	function retrySave(path: string): void { void saveTab(path); }
	function formatBytes(bytes: number): string {
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}
	function displayPath(path: string): string { return path.split('/').slice(0, -1).join('/') || 'repository root'; }
	onMount(() => {
		const handleKeydown = (event: KeyboardEvent) => {
			if (event.key === 'Escape' && commandPaletteOpen) { commandPaletteOpen = false; return; }
			if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'p') {
				event.preventDefault(); commandPaletteOpen = true; return;
			}
			if (event.key === 'Escape' && newFileOpen) { newFileOpen = false; return; }
			if (event.key === 'Escape' && newFolderOpen) { newFolderOpen = false; return; }
			if (event.key === 'Escape' && renameFileOpen) { renameFileOpen = false; return; }
			if (event.key === 'Escape' && reviewProposal) { void rejectReview(); return; }
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'o') { event.preventDefault(); void chooseRepository(); }
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'w' && activePath) { event.preventDefault(); void closeTab(new MouseEvent('click'), activePath); }
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's' && activePath) { event.preventDefault(); void saveTab(activePath); }
		};
		window.addEventListener('keydown', handleKeydown);
		const unsubscribe = window.desktop.onRepositoryChange((change) => void handleRepositoryChange(change));
		const unsubscribeOpenRepository = window.desktop.onOpenRepositoryRequest(() => void chooseRepository());
		const unsubscribeCloseRepository = window.desktop.onCloseRepositoryRequest(() => void closeRepository());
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
		return () => { stopSynchronizationProgress(true); window.removeEventListener('keydown', handleKeydown); unsubscribe(); unsubscribeOpenRepository(); unsubscribeCloseRepository(); unsubscribeProject(); };
	});
</script>

<svelte:head><title>{repository ? `${repository.name} — Huzzah` : 'Huzzah'}</title></svelte:head>

<main class:has-header={repository !== null} class="app-shell">
	{#if repository}
		<header class="titlebar">
			<button
				class="repository-identity"
				onclick={chooseRepository}
				disabled={loadingRepository}
				aria-label={`Open another repository. Current repository: ${repository.name}, ${repository.path}`}
			>
				<strong>{repository.name}</strong><span>{repository.path}</span>
			</button>
			<div class="repository-actions">
				{#if projectState?.config.status === 'missing'}<button class="project-button initialize-button" onclick={initializeProject} disabled={initializingProject}>{initializingProject ? 'INITIALIZING…' : 'INITIALIZE'}</button>{/if}
				<button class="project-button sync-button" class:available={canSync} onclick={() => openReview()} disabled={!canSync || loadingReview}>{loadingReview ? 'PREPARING…' : 'SYNC'}</button>
			</div>
		</header>
	{/if}

	{#if repositoryState.status === 'ready' && repository}
		<div class:review-open={reviewProposal !== null || (loadingReview && reviewProposal === null)} class="workspace">
			<aside class="sidebar">
				<nav class="file-navigator" aria-label="Repository files">
					<div class="file-navigator-toolbar">
						<button class="new-file-button" onclick={() => showNewFile()} aria-label="Create a new file"><span aria-hidden="true">+</span> NEW FILE</button>
						{#if hasSpecifications}<button class="file-filter-button" aria-pressed={showAllFiles} aria-label={showAllFiles ? 'Show only .hz files' : 'Show all repository files'} onclick={() => showAllFiles = !showAllFiles}>{showAllFiles ? '.HZ ONLY' : 'SHOW ALL'}</button>{/if}
					</div>
					<div class="file-tree">
						{#if displayedTree.length === 0}<div class="tree-empty">This repository is empty.</div>{:else}
							{#each visibleNodes as node (node.path)}
								<button class:active={node.type === 'file' && activePath === node.path} class="tree-row" style={`--depth: ${node.depth}`} onclick={() => node.type === 'directory' ? toggleDirectory(node.path) : openFile(node)} oncontextmenu={(event) => void openRepositoryContextMenu(event, node)} title={node.path}>
									{#if node.type === 'directory'}<svg class:expanded={expandedPaths.has(node.path)} viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg><span class="folder-icon" aria-hidden="true"></span>{:else}<span class="tree-spacer"></span><span class="file-icon" aria-hidden="true"></span>{/if}
									<span class="tree-name">{node.name}</span>
								</button>
							{/each}
						{/if}
					</div>
				</nav>
			</aside>

			<section class="editor-area">
				{#if tabs.length > 0}<div class="tabs" role="tablist" aria-label="Open files">
					{#each tabs as tab (tab.path)}<div class:active={tab.path === activePath} class:attention={tab.conflict !== undefined || !!tab.saveError} class="tab">
						<button class="tab-select" role="tab" aria-selected={tab.path === activePath} onclick={() => activePath = tab.path}><span class:dirty={tab.dirty} class="tab-file-mark"></span><span>{tab.name}</span></button>
						<button class="tab-close" aria-label={`Close ${tab.name}`} onclick={(event) => void closeTab(event, tab.path)}>×</button>
					</div>{/each}
				</div>{/if}

				{#if activeTab}
					<div class="file-bar"><div><span class="breadcrumb">{displayPath(activeTab.path)}</span><span class="breadcrumb-separator">/</span><strong>{activeTab.name}</strong></div><div class="file-bar-actions">{#if isSpecification(activeTab.path)}<button class="highlight-button" onclick={() => regenerateHighlighting(activeTab.path)} disabled={activeTab.highlighting?.status === 'running' || activeTab.conflict !== undefined}>{activeTab.highlighting?.status === 'running' ? 'HIGHLIGHTING…' : 'REGENERATE HIGHLIGHTING'}</button>{/if}</div></div>
					<div class="editor-content">
						{#if activeTab.state === 'loading'}
							<div class="loading-file" aria-live="polite"><span class="loader-line"></span><span class="loader-line short"></span><span class="loader-line medium"></span><p>READING {activeTab.name.toUpperCase()}</p></div>
						{:else if activeTab.state === 'error'}
							<div class="message-state error-state"><span class="state-code">FILE / ERROR</span><h2>Couldn’t keep this file open.</h2><p>{activeTab.error}</p></div>
						{:else if activeTab.preview?.kind === 'text'}
							<div class="text-editor-shell">
								{#if activeTab.conflict !== undefined}
									<div class="conflict-banner" role="alert"><div><strong>FILE CHANGED ON DISK</strong><span>{activeTab.conflict ? 'Choose which version to keep. Huzzah did not overwrite the external edit.' : 'The file was removed outside Huzzah. Your edit remains open and has not been written.'}</span></div>{#if activeTab.conflict?.kind === 'text'}<div class="banner-actions"><button onclick={() => useDiskVersion(activeTab.path)}>USE DISK</button><button class="primary" onclick={() => keepLocalVersion(activeTab.path)}>KEEP MINE</button></div>{/if}</div>
								{:else if activeTab.saveError}
									<div class="conflict-banner save-error" role="alert"><div><strong>SAVE FAILED</strong><span>{activeTab.saveError}</span></div><div class="banner-actions"><button class="primary" onclick={() => retrySave(activeTab.path)}>RETRY</button></div></div>
								{/if}
								{#if activeTab.highlighting?.status === 'error'}<div class="highlight-result error" role="alert"><span>{activeTab.highlighting.error}</span><button onclick={() => regenerateHighlighting(activeTab.path)}>RETRY</button></div>{/if}
								<CodeViewer path={activeTab.path} content={activeTab.buffer ?? activeTab.preview.content} highlights={activeTab.metadata?.highlighting.marks ?? []} onChange={(content) => editFile(activeTab.path, content)} />
							</div>
						{:else if activeTab.preview?.kind === 'unsupported'}
							{#if activeTab.preview.content !== null}<div class="unsupported-header"><span>PLAIN TEXT PREVIEW</span>{activeTab.preview.reason}</div><pre class="plain-preview">{activeTab.preview.content}</pre>
							{:else}<div class="message-state unsupported-state"><span class="binary-glyph" aria-hidden="true">01</span><span class="state-code">UNSUPPORTED / {formatBytes(activeTab.preview.size)}</span><h2>Preview unavailable.</h2><p>{activeTab.preview.reason}</p></div>{/if}
						{/if}
					</div>
				{:else}<div class="welcome-state"></div>{/if}
			</section>
			{#if loadingReview && reviewProposal === null}
				<aside class="synchronization-panel" aria-label="Synchronization in progress">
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
				</aside>
			{:else if reviewProposal}<ReviewPanel proposal={reviewProposal} loading={loadingReview} onReject={() => void rejectReview()} onApprove={(mode, message, description) => void approveReview(mode, message, description)} onRetry={() => void openReview()} onRetryHighlighting={(path) => void retryProposalHighlighting(path)} />{/if}
		</div>
	{:else}
		<section class="launch-screen">
			<div class="launch-copy">
				<h1>Welcome to Huzzah</h1>
				<p>Open a local repository to browse and edit supported text files in a focused workspace.</p>
				<button class="launch-action" onclick={chooseRepository} disabled={loadingRepository}><span>{loadingRepository ? 'RESTORING WORKSPACE…' : 'OPEN A REPOSITORY'}</span><strong>↗</strong></button>
				{#if repositoryState.status === 'missing'}<div class="notice"><strong>RECENT REPOSITORY NOT FOUND</strong><span>{repositoryState.path}</span></div>{/if}
				{#if repositoryError}<div class="notice error-notice"><strong>COULDN’T OPEN REPOSITORY</strong><span>{repositoryError}</span></div>{/if}
			</div>
		</section>
	{/if}
</main>

{#if commandPaletteOpen}
	<div class="palette-backdrop" role="presentation" onclick={(event) => { if (event.target === event.currentTarget) commandPaletteOpen = false; }}>
		<div class="command-palette" role="dialog" aria-modal="true" aria-label="Command palette">
			<header><span>COMMAND PALETTE</span><kbd>{shortcutKey}⇧P</kbd></header>
			<button disabled={!activeTab || !isSpecification(activeTab.path) || activeTab.highlighting?.status === 'running'} onclick={() => activeTab && regenerateHighlighting(activeTab.path)}>
				<strong>Regenerate Highlighting</strong><span>{activeTab && isSpecification(activeTab.path) ? activeTab.path : 'Open a specification to run this command'}</span>
			</button>
		</div>
	</div>
{/if}

{#if newFileOpen}
	<div class="modal-backdrop" role="presentation" onclick={(event) => { if (event.target === event.currentTarget && !creatingFile) newFileOpen = false; }}>
		<div class="new-file-dialog" role="dialog" aria-modal="true" aria-labelledby="new-file-title">
			<form onsubmit={submitNewFile}>
				<header><div><span>FILES / CREATE</span><h2 id="new-file-title">New file</h2></div><button type="button" aria-label="Close new file dialog" onclick={() => newFileOpen = false} disabled={creatingFile}>×</button></header>
				<label for="new-file-path">PATH RELATIVE TO REPOSITORY</label>
				<input id="new-file-path" bind:value={newFilePath} spellcheck="false" autocomplete="off" disabled={creatingFile} />
				{#if newFileError}<p class="new-file-error" role="alert">{newFileError}</p>{:else}<p>Missing parent directories will be created automatically.</p>{/if}
				<footer><button type="button" onclick={() => newFileOpen = false} disabled={creatingFile}>CANCEL</button><button class="primary" type="submit" disabled={creatingFile || !newFilePath.trim()}>{creatingFile ? 'CREATING…' : 'CREATE FILE'}</button></footer>
			</form>
		</div>
	</div>
{/if}

{#if newFolderOpen}
	<div class="modal-backdrop" role="presentation" onclick={(event) => { if (event.target === event.currentTarget && !creatingFolder) newFolderOpen = false; }}>
		<div class="new-file-dialog" role="dialog" aria-modal="true" aria-labelledby="new-folder-title">
			<form onsubmit={submitNewFolder}>
				<header><div><span>FILES / CREATE</span><h2 id="new-folder-title">New folder</h2></div><button type="button" aria-label="Close new folder dialog" onclick={() => newFolderOpen = false} disabled={creatingFolder}>×</button></header>
				<label for="new-folder-path">PATH RELATIVE TO REPOSITORY</label>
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
				<header><div><span>FILES / RENAME</span><h2 id="rename-file-title">Rename file</h2></div><button type="button" aria-label="Close rename file dialog" onclick={() => renameFileOpen = false} disabled={renamingFile}>×</button></header>
				<label for="rename-file-name">NEW FILE NAME</label>
				<input id="rename-file-name" bind:value={renameFileName} spellcheck="false" autocomplete="off" disabled={renamingFile} />
				{#if renameFileError}<p class="new-file-error" role="alert">{renameFileError}</p>{:else}<p>{renameFilePath}</p>{/if}
				<footer><button type="button" onclick={() => renameFileOpen = false} disabled={renamingFile}>CANCEL</button><button class="primary" type="submit" disabled={renamingFile || !renameFileName.trim()}>{renamingFile ? 'RENAMING…' : 'RENAME'}</button></footer>
			</form>
		</div>
	</div>
{/if}
