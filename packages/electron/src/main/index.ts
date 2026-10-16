import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, shell } from 'electron';
import type { MenuItemConstructorOptions, MessageBoxOptions, SaveDialogOptions } from 'electron';
import { mkdir, readdir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
	CreateFileRequest,
	CreateDirectoryRequest,
	ApproveSynchronizationRequest,
	CopyPathRequest,
	DeleteFileRequest,
	RepositoryContextMenuAction,
	RepositoryContextMenuRequest,
	RepositoryChange,
	RepositoryState,
	SaveFileRequest,
	HuzzahProjectState,
	RegenerateHighlightingRequest,
	RegenerateMappingsRequest,
	RenameFileRequest,
	RejectSynchronizationRequest,
	RetryProposalHighlightingRequest,
	StartSynchronizationRequest,
	UpdateProjectSettingsRequest
} from '../shared/desktop';
import { HighlightingService } from './highlighting-service';
import { ProjectService } from './project-service';
import {
	AgentMappingRunner,
	AgentReconciliationRunner,
	ReconciliationService
} from './reconciliation-service';
import { RepositoryService } from './repository-service';
import { SettingsService } from './settings-service';
import { GitService } from './git-service';
import { writeStarterSpecification } from './huzzah-config';

const currentDirectory = dirname(fileURLToPath(import.meta.url));
const LEGACY_SETTINGS_FILE = 'desktop-settings.json';

app.setName('Huzzah');

function requestCloseRepository(window?: BrowserWindow): void {
	const target = window ?? BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
	if (target && !target.isDestroyed()) target.webContents.send('repository:request-close');
}

function requestOpenRepository(window?: BrowserWindow): void {
	const target = window ?? BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
	if (!target) {
		void openRepositoryWithoutWindow();
		return;
	}
	if (!target.isDestroyed()) target.webContents.send('repository:request-open');
}

// On macOS the app stays alive with no windows. A new window restores the most recent
// repository on load, so record the selection as recent and let the window pick it up.
async function openRepositoryWithoutWindow(): Promise<void> {
	const selection = await dialog.showOpenDialog({ properties: ['openDirectory'], title: 'Open project' });
	if (selection.canceled || !selection.filePaths[0]) return;
	await repositoryService.saveRecent(selection.filePaths[0]);
	if (BrowserWindow.getAllWindows().length === 0) createWindow();
}

function requestNewProject(window?: BrowserWindow): void {
	const target = window ?? BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
	if (!target) {
		void newProjectWithoutWindow();
		return;
	}
	if (!target.isDestroyed()) target.webContents.send('repository:request-new');
}

async function newProjectWithoutWindow(): Promise<void> {
	const path = await createProject();
	if (!path) return;
	await repositoryService.saveRecent(path);
	if (BrowserWindow.getAllWindows().length === 0) createWindow();
}

// Asks where the new project should live, creates that folder, and initializes it so it
// opens straight into the editor. Returns the folder's path, or null if nothing was created.
async function createProject(parent?: BrowserWindow): Promise<string | null> {
	const options: SaveDialogOptions = {
		title: 'New project',
		buttonLabel: 'Create',
		nameFieldLabel: 'Project name:',
		properties: ['createDirectory']
	};
	const selection = parent
		? await dialog.showSaveDialog(parent, options)
		: await dialog.showSaveDialog(options);
	if (selection.canceled || !selection.filePath) return null;
	let path: string;
	try {
		await mkdir(selection.filePath).catch(async (error: NodeJS.ErrnoException) => {
			// An existing empty folder is as good as a new one; anything else is left untouched.
			if (error.code !== 'EEXIST' || (await readdir(selection.filePath)).length > 0) throw error;
		});
		path = await realpath(selection.filePath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		dialog.showErrorBox('Couldn’t create project', code === 'EEXIST' || code === 'ENOTDIR'
			? 'Something with that name already exists there. Choose a different name.'
			: error instanceof Error ? error.message : 'The project folder could not be created.');
		return null;
	}
	await projectService.open(path);
	try {
		await projectService.initialize();
		await writeStarterSpecification(path);
	} catch {
		// The initialize screen lists whatever is left and reports the failure when retried.
		await projectService.refresh();
	}
	return path;
}

function requestOpenSettings(window?: BrowserWindow): void {
	const target = window ?? BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
	if (!target) {
		const created = createWindow();
		created.webContents.once('did-finish-load', () => created.webContents.send('app:request-settings'));
		return;
	}
	if (!target.isDestroyed()) target.webContents.send('app:request-settings');
}

function requestOpenHistory(window?: BrowserWindow): void {
	const target = window ?? BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
	if (target && !target.isDestroyed()) target.webContents.send('app:request-history');
}

function updateRepositoryMenu(): void {
	for (const id of ['close-repository', 'history']) {
		const item = Menu.getApplicationMenu()?.getMenuItemById(id);
		if (item) item.enabled = repositoryService.root !== null;
	}
}

function createApplicationMenu(): void {
	const settingsItem: MenuItemConstructorOptions = {
		label: process.platform === 'darwin' ? 'Settings…' : 'Settings',
		accelerator: 'CmdOrCtrl+,',
		click: (_item, window) => requestOpenSettings(
			window instanceof BrowserWindow ? window : undefined
		)
	};
	const template: MenuItemConstructorOptions[] = [
		...(process.platform === 'darwin' ? [{
			label: app.name,
			submenu: [
				{ role: 'about' as const },
				{ type: 'separator' as const },
				settingsItem,
				{ type: 'separator' as const },
				{ role: 'services' as const },
				{ type: 'separator' as const },
				{ role: 'hide' as const },
				{ role: 'hideOthers' as const },
				{ role: 'unhide' as const },
				{ type: 'separator' as const },
				{ role: 'quit' as const }
			]
		}] : []),
		{
			label: 'File',
			submenu: [
				{
					label: 'New Project…',
					accelerator: 'CmdOrCtrl+Shift+N',
					click: (_item, window) => requestNewProject(
						window instanceof BrowserWindow ? window : undefined
					)
				},
				{
					label: 'Open Project…',
					accelerator: 'CmdOrCtrl+O',
					click: (_item, window) => requestOpenRepository(
						window instanceof BrowserWindow ? window : undefined
					)
				},
				{ type: 'separator' },
				{
					id: 'close-repository',
					label: 'Close Project',
					enabled: false,
					click: (_item, window) => requestCloseRepository(
						window instanceof BrowserWindow ? window : undefined
					)
				},
				...(process.platform === 'darwin'
					? []
					: [
						{ type: 'separator' as const },
						settingsItem,
						{ type: 'separator' as const },
						{ role: 'quit' as const }
					])
			]
		},
		{ role: 'editMenu' },
		{
			label: 'View',
			submenu: [
				{
					id: 'history',
					label: 'History',
					accelerator: 'CmdOrCtrl+Shift+H',
					enabled: false,
					click: (_item, window) => requestOpenHistory(
						window instanceof BrowserWindow ? window : undefined
					)
				},
				{ type: 'separator' },
				{ role: 'reload' },
				{ role: 'forceReload' },
				{ role: 'toggleDevTools' },
				{ type: 'separator' },
				{ role: 'resetZoom' },
				{ role: 'zoomIn' },
				{ role: 'zoomOut' },
				{ type: 'separator' },
				{ role: 'togglefullscreen' }
			]
		},
		{ role: 'windowMenu' }
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function broadcast(channel: string, payload: unknown): void {
	for (const window of BrowserWindow.getAllWindows()) {
		if (!window.isDestroyed()) window.webContents.send(channel, payload);
	}
}

function emitRepositoryChange(change: RepositoryChange): void {
	broadcast('repository:change', change);
}

function emitProjectStateChange(state: HuzzahProjectState): void {
	broadcast('project:change', state);
}

const settingsService = new SettingsService(
	() => join(app.getPath('userData'), 'config'),
	() => join(app.getPath('userData'), LEGACY_SETTINGS_FILE)
);
const highlightingService = new HighlightingService(settingsService.getAgentSessionSettings);
const reconciliationService = new ReconciliationService(
	new AgentReconciliationRunner(settingsService.getAgentSessionSettings),
	join(app.getPath('userData'), 'reconciliation'),
	undefined,
	highlightingService,
	undefined,
	new AgentMappingRunner(settingsService.getAgentSessionSettings)
);
const projectService = new ProjectService(
	emitProjectStateChange,
	undefined,
	highlightingService,
	reconciliationService
);
const repositoryService = new RepositoryService(
	settingsService,
	emitRepositoryChange,
	(delayMs) => projectService.scheduleRefresh(delayMs)
);
const gitService = new GitService();

function isSaveFileRequest(value: unknown): value is SaveFileRequest {
	if (!value || typeof value !== 'object') return false;
	const request = value as Partial<SaveFileRequest>;
	return typeof request.repositoryPath === 'string' && typeof request.path === 'string' &&
		typeof request.content === 'string' && typeof request.expectedRevision === 'string';
}

function isCreateFileRequest(value: unknown): value is CreateFileRequest {
	if (!value || typeof value !== 'object') return false;
	const request = value as Partial<CreateFileRequest>;
	return typeof request.repositoryPath === 'string' && typeof request.path === 'string';
}

function isRepositoryPathRequest(value: unknown): value is CreateDirectoryRequest | DeleteFileRequest {
	if (!value || typeof value !== 'object') return false;
	const request = value as Partial<CreateDirectoryRequest>;
	return typeof request.repositoryPath === 'string' && typeof request.path === 'string';
}

function isRenameFileRequest(value: unknown): value is RenameFileRequest {
	if (!isRepositoryPathRequest(value)) return false;
	return typeof (value as Partial<RenameFileRequest>).name === 'string';
}

function isCopyPathRequest(value: unknown): value is CopyPathRequest {
	if (!value || typeof value !== 'object') return false;
	const request = value as Partial<CopyPathRequest>;
	return typeof request.path === 'string' && (request.kind === 'absolute' || request.kind === 'relative');
}

function isRepositoryContextMenuRequest(value: unknown): value is RepositoryContextMenuRequest {
	if (!value || typeof value !== 'object') return false;
	const request = value as Partial<RepositoryContextMenuRequest>;
	return typeof request.path === 'string' &&
		(request.type === 'directory' || (request.type === 'file' && !!request.path));
}

function isRegenerateHighlightingRequest(value: unknown): value is RegenerateHighlightingRequest {
	if (!value || typeof value !== 'object') return false;
	const request = value as Partial<RegenerateHighlightingRequest>;
	return typeof request.repositoryPath === 'string' && typeof request.specificationPath === 'string';
}

function isRegenerateMappingsRequest(value: unknown): value is RegenerateMappingsRequest {
	if (!value || typeof value !== 'object') return false;
	const request = value as Partial<RegenerateMappingsRequest>;
	return typeof request.repositoryPath === 'string' && typeof request.specificationPath === 'string';
}

function isStartSynchronizationRequest(value: unknown): value is StartSynchronizationRequest {
	return !!value && typeof value === 'object' &&
		typeof (value as Partial<StartSynchronizationRequest>).repositoryPath === 'string';
}

function isRejectSynchronizationRequest(value: unknown): value is RejectSynchronizationRequest {
	if (!value || typeof value !== 'object') return false;
	const request = value as Partial<RejectSynchronizationRequest>;
	return typeof request.repositoryPath === 'string' && typeof request.proposalId === 'string';
}

function isApproveSynchronizationRequest(value: unknown): value is ApproveSynchronizationRequest {
	if (!value || typeof value !== 'object') return false;
	const request = value as Partial<ApproveSynchronizationRequest>;
	return typeof request.repositoryPath === 'string' && typeof request.proposalId === 'string' &&
		['apply', 'commit-sync', 'commit-all'].includes(String(request.mode)) &&
		(request.commitMessage === undefined || typeof request.commitMessage === 'string') &&
		(request.commitDescription === undefined || typeof request.commitDescription === 'string');
}

function isRetryProposalHighlightingRequest(value: unknown): value is RetryProposalHighlightingRequest {
	if (!value || typeof value !== 'object') return false;
	const request = value as Partial<RetryProposalHighlightingRequest>;
	return typeof request.repositoryPath === 'string' && typeof request.proposalId === 'string' &&
		typeof request.specificationPath === 'string';
}

function isUpdateProjectSettingsRequest(value: unknown): value is UpdateProjectSettingsRequest {
	if (!value || typeof value !== 'object') return false;
	const request = value as Partial<UpdateProjectSettingsRequest>;
	return typeof request.repositoryPath === 'string' && !!request.settings &&
		typeof request.settings === 'object';
}

function registerDesktopIpc(): void {
	ipcMain.handle('history:get', () => {
		if (!repositoryService.root) throw new Error('Open a project to view history.');
		return gitService.getHuzzahHistory(repositoryService.root);
	});
	ipcMain.handle('settings:get', () => settingsService.getState(repositoryService.root));
	ipcMain.handle('settings:update-project', (_event, request: unknown) => {
		if (!isUpdateProjectSettingsRequest(request)) throw new Error('Invalid settings update.');
		if (!repositoryService.root || request.repositoryPath !== repositoryService.root) {
			throw new Error('The project changed before settings could be saved.');
		}
		return settingsService.updateProject(request);
	});
	ipcMain.handle('repository:get-state', async () => {
		const state = await repositoryService.getState();
		if (state.status === 'ready') await projectService.open(state.repository.path);
		else await projectService.close();
		updateRepositoryMenu();
		return state;
	});
	ipcMain.handle('repository:open', async (event): Promise<RepositoryState | null> => {
		const parent = BrowserWindow.fromWebContents(event.sender) ?? undefined;
		const selection = parent
			? await dialog.showOpenDialog(parent, {
					properties: ['openDirectory'],
					title: 'Open project'
				})
			: await dialog.showOpenDialog({ properties: ['openDirectory'], title: 'Open project' });
		if (selection.canceled || !selection.filePaths[0]) return null;
		const repository = await repositoryService.open(selection.filePaths[0]);
		await repositoryService.saveRecent(repository.path);
		await projectService.open(repository.path);
		updateRepositoryMenu();
		return { status: 'ready', repository };
	});
	ipcMain.handle('repository:new', async (event): Promise<RepositoryState | null> => {
		const path = await createProject(BrowserWindow.fromWebContents(event.sender) ?? undefined);
		if (!path) return null;
		const repository = await repositoryService.open(path);
		await repositoryService.saveRecent(repository.path);
		updateRepositoryMenu();
		return { status: 'ready', repository };
	});
	ipcMain.handle('repository:close', async () => {
		repositoryService.close();
		await repositoryService.clearRecent();
		await projectService.close();
		updateRepositoryMenu();
	});
	ipcMain.handle('repository:read-file', (_event, path: unknown) => {
		if (typeof path !== 'string' || path.length === 0) throw new Error('A file path is required.');
		return repositoryService.readFile(path);
	});
	ipcMain.handle('repository:create-file', (_event, request: unknown) => {
		if (!isCreateFileRequest(request) || request.path.trim().length === 0) {
			throw new Error('A valid new file request is required.');
		}
		return repositoryService.createFile(request);
	});
	ipcMain.handle('repository:create-directory', (_event, request: unknown) => {
		if (!isRepositoryPathRequest(request) || request.path.trim().length === 0) {
			throw new Error('A valid new folder request is required.');
		}
		return repositoryService.createDirectory(request);
	});
	ipcMain.handle('repository:rename-file', (_event, request: unknown) => {
		if (!isRenameFileRequest(request) || !request.path || !request.name.trim()) {
			throw new Error('A valid file rename request is required.');
		}
		return repositoryService.renameFile(request);
	});
	ipcMain.handle('repository:delete-file', (_event, request: unknown) => {
		if (!isRepositoryPathRequest(request) || !request.path) {
			throw new Error('A valid file deletion request is required.');
		}
		return repositoryService.deleteFile(request);
	});
	ipcMain.handle('repository:reveal-file', async (_event, path: unknown) => {
		if (typeof path !== 'string' || !path) throw new Error('A file path is required.');
		shell.showItemInFolder(await repositoryService.absoluteFilePath(path));
	});
	ipcMain.handle('repository:copy-path', async (_event, request: unknown) => {
		if (!isCopyPathRequest(request) || !request.path) throw new Error('A valid path copy request is required.');
		const text = request.kind === 'relative'
			? request.path
			: await repositoryService.absoluteFilePath(request.path);
		clipboard.writeText(text);
	});
	ipcMain.handle('repository:show-context-menu', (event, request: unknown) => {
		if (!isRepositoryContextMenuRequest(request)) throw new Error('A valid project item is required.');
		const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
		return new Promise<RepositoryContextMenuAction | null>((resolve) => {
			let selectedAction: RepositoryContextMenuAction | null = null;
			const select = (action: RepositoryContextMenuAction) => { selectedAction = action; };
			const template: MenuItemConstructorOptions[] = request.type === 'directory'
				? [
						{ label: 'New File', click: () => select('new-file') },
						{ label: 'New Folder', click: () => select('new-folder') }
					]
				: [
						{ label: 'Open', click: () => select('open') },
						{ label: 'Reveal in Finder', click: () => select('reveal') },
						{ type: 'separator' },
						{ label: 'Copy Path', click: () => select('copy-path') },
						{ label: 'Copy Relative Path', click: () => select('copy-relative-path') },
						{ type: 'separator' },
						{ label: 'Rename', click: () => select('rename') },
						{ label: 'Delete', click: () => select('delete') }
					];
			Menu.buildFromTemplate(template).popup({ window, callback: () => resolve(selectedAction) });
		});
	});
	ipcMain.handle('dialog:confirm-unsaved-changes', async (event, fileName: unknown) => {
		if (typeof fileName !== 'string' || !fileName.trim()) throw new Error('A file name is required.');
		const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
		const options: MessageBoxOptions = {
			type: 'warning',
			buttons: ['Save', "Don't Save", 'Cancel'],
			defaultId: 0,
			cancelId: 2,
			noLink: true,
			title: 'Unsaved Changes',
			message: `Do you want to save the changes you made to ${fileName}?`,
			detail: "Your changes will be lost if you don't save them."
		};
		const result = window
			? await dialog.showMessageBox(window, options)
			: await dialog.showMessageBox(options);
		return (['save', 'discard', 'cancel'] as const)[result.response] ?? 'cancel';
	});
	ipcMain.handle('repository:write-file', (_event, request: unknown) => {
		if (!isSaveFileRequest(request) || request.path.length === 0) {
			throw new Error('A valid file save request is required.');
		}
		return repositoryService.writeFile(request);
	});
	ipcMain.handle('project:get-state', () => projectService.getState());
	ipcMain.handle('project:initialize', () => projectService.initialize());
	ipcMain.handle('project:refresh', () => projectService.refresh());
	ipcMain.handle('project:get-sync-summary', () => projectService.getSyncSummary());
	ipcMain.handle('project:get-active-synchronization', () => projectService.getActiveSynchronization());
	ipcMain.handle('project:start-synchronization', (_event, request: unknown) => {
		if (!repositoryService.root || !isStartSynchronizationRequest(request) ||
			request.repositoryPath !== repositoryService.root) {
			throw new Error('A valid synchronization request for the open project is required.');
		}
		return projectService.startSynchronization();
	});
	ipcMain.handle('project:reject-synchronization', (_event, request: unknown) => {
		if (!repositoryService.root || !isRejectSynchronizationRequest(request) ||
			request.repositoryPath !== repositoryService.root || !request.proposalId) {
			throw new Error('A valid proposal rejection request is required.');
		}
		return projectService.rejectSynchronization(request.proposalId);
	});
	ipcMain.handle('project:approve-synchronization', (_event, request: unknown) => {
		if (!repositoryService.root || !isApproveSynchronizationRequest(request) ||
			request.repositoryPath !== repositoryService.root || !request.proposalId) {
			throw new Error('A valid proposal approval request is required.');
		}
			return projectService.approveSynchronization(
				request.proposalId,
				request.mode,
				request.commitMessage,
			request.commitDescription
		);
	});
	ipcMain.handle('project:retry-proposal-highlighting', (_event, request: unknown) => {
		if (!repositoryService.root || !isRetryProposalHighlightingRequest(request) ||
			request.repositoryPath !== repositoryService.root || !request.proposalId || !request.specificationPath) {
			throw new Error('A valid proposal highlighting retry request is required.');
		}
		return projectService.retryProposalHighlighting(request.proposalId, request.specificationPath);
	});
	ipcMain.handle('project:get-generated-metadata', (_event, specificationPath: unknown) => {
		if (typeof specificationPath !== 'string' || specificationPath.length === 0) {
			throw new Error('A specification path is required.');
		}
		return projectService.getGeneratedMetadata(specificationPath);
	});
	ipcMain.handle('project:regenerate-highlighting', (_event, request: unknown) => {
		if (!repositoryService.root || !isRegenerateHighlightingRequest(request) ||
			request.repositoryPath !== repositoryService.root || request.specificationPath.length === 0) {
			throw new Error('A valid highlighting request for the open project is required.');
		}
		return projectService.regenerateHighlighting(request.specificationPath);
	});
	ipcMain.handle('project:regenerate-mappings', (_event, request: unknown) => {
		if (!repositoryService.root || !isRegenerateMappingsRequest(request) ||
			request.repositoryPath !== repositoryService.root || request.specificationPath.length === 0) {
			throw new Error('A valid mapping request for the open project is required.');
		}
		return projectService.regenerateMappings(request.specificationPath);
	});
}

function createWindow(): BrowserWindow {
	const window = new BrowserWindow({
		title: 'Huzzah',
		titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
		width: 1440,
		height: 900,
		minWidth: 900,
		minHeight: 600,
		show: false,
		backgroundColor: '#09090b',
		webPreferences: {
			preload: join(currentDirectory, '../preload/index.cjs'),
			contextIsolation: true,
			nodeIntegration: false
		}
	});

	window.once('ready-to-show', () => window.show());

	window.webContents.setWindowOpenHandler(({ url }) => {
		void shell.openExternal(url);
		return { action: 'deny' };
	});

	const rendererUrl = process.env.ELECTRON_RENDERER_URL;
	if (rendererUrl) {
		void window.loadURL(rendererUrl);
	} else {
		void window.loadFile(join(currentDirectory, '../renderer/index.html'));
	}
	return window;
}

app.whenReady().then(() => {
	registerDesktopIpc();
	createApplicationMenu();
	createWindow();

	app.on('activate', () => {
		if (BrowserWindow.getAllWindows().length === 0) createWindow();
	});
});

let quitting = false;
app.on('before-quit', () => { quitting = true; });

app.on('window-all-closed', () => {
	repositoryService.close();
	projectService.suspend();
	updateRepositoryMenu();
	// Elsewhere, closing the last window is how the app quits, so the repository should
	// still be restored on the next launch.
	if (process.platform !== 'darwin') app.quit();
	else if (!quitting) void repositoryService.clearRecent();
});
