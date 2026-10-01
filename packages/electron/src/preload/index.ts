import { contextBridge, ipcRenderer } from "electron";

import type {
  DesktopApi,
  HuzzahProjectState,
  RepositoryChange,
  RepositoryState,
} from "../shared/desktop";

const desktop: DesktopApi = Object.freeze({
  platform: process.platform,
  getRepositoryState: () =>
    ipcRenderer.invoke("repository:get-state") as Promise<RepositoryState>,
  openRepository: () =>
    ipcRenderer.invoke("repository:open") as Promise<RepositoryState | null>,
  onOpenRepositoryRequest: (listener) => {
    const handler = () => listener();
    ipcRenderer.on("repository:request-open", handler);
    return () => ipcRenderer.removeListener("repository:request-open", handler);
  },
  newProject: () =>
    ipcRenderer.invoke("repository:new") as Promise<RepositoryState | null>,
  onNewProjectRequest: (listener) => {
    const handler = () => listener();
    ipcRenderer.on("repository:request-new", handler);
    return () => ipcRenderer.removeListener("repository:request-new", handler);
  },
  closeRepository: () =>
    ipcRenderer.invoke("repository:close") as Promise<void>,
  onCloseRepositoryRequest: (listener) => {
    const handler = () => listener();
    ipcRenderer.on("repository:request-close", handler);
    return () => ipcRenderer.removeListener("repository:request-close", handler);
  },
  onOpenSettingsRequest: (listener) => {
    const handler = () => listener();
    ipcRenderer.on("app:request-settings", handler);
    return () => ipcRenderer.removeListener("app:request-settings", handler);
  },
  onOpenHistoryRequest: (listener) => {
    const handler = () => listener();
    ipcRenderer.on("app:request-history", handler);
    return () => ipcRenderer.removeListener("app:request-history", handler);
  },
  getHistory: () => ipcRenderer.invoke("history:get"),
  getSettings: () => ipcRenderer.invoke("settings:get"),
  updateProjectSettings: (request) =>
    ipcRenderer.invoke("settings:update-project", request),
  readFile: (path) => ipcRenderer.invoke("repository:read-file", path),
  createFile: (request) =>
    ipcRenderer.invoke("repository:create-file", request),
  createDirectory: (request) =>
    ipcRenderer.invoke("repository:create-directory", request),
  renameFile: (request) =>
    ipcRenderer.invoke("repository:rename-file", request),
  deleteFile: (request) =>
    ipcRenderer.invoke("repository:delete-file", request),
  revealFile: (path) => ipcRenderer.invoke("repository:reveal-file", path),
  copyPath: (request) => ipcRenderer.invoke("repository:copy-path", request),
  showRepositoryContextMenu: (request) =>
    ipcRenderer.invoke("repository:show-context-menu", request),
  confirmUnsavedChanges: (fileName) =>
    ipcRenderer.invoke("dialog:confirm-unsaved-changes", fileName),
  writeFile: (request) => ipcRenderer.invoke("repository:write-file", request),
  getProjectState: () => ipcRenderer.invoke("project:get-state"),
  initializeProject: () => ipcRenderer.invoke("project:initialize"),
  refreshProjectState: () => ipcRenderer.invoke("project:refresh"),
  getSyncSummary: () => ipcRenderer.invoke("project:get-sync-summary"),
  getActiveSynchronization: () =>
    ipcRenderer.invoke("project:get-active-synchronization"),
  startSynchronization: (request) =>
    ipcRenderer.invoke("project:start-synchronization", request),
  approveSynchronization: (request) =>
    ipcRenderer.invoke("project:approve-synchronization", request),
  rejectSynchronization: (request) =>
    ipcRenderer.invoke("project:reject-synchronization", request),
  retryProposalHighlighting: (request) =>
    ipcRenderer.invoke("project:retry-proposal-highlighting", request),
  getGeneratedMetadata: (specificationPath) =>
    ipcRenderer.invoke("project:get-generated-metadata", specificationPath),
  regenerateHighlighting: (request) =>
    ipcRenderer.invoke("project:regenerate-highlighting", request),
  regenerateMappings: (request) =>
    ipcRenderer.invoke("project:regenerate-mappings", request),
  onRepositoryChange: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      change: RepositoryChange,
    ) => listener(change);
    ipcRenderer.on("repository:change", handler);
    return () => ipcRenderer.removeListener("repository:change", handler);
  },
  onProjectStateChange: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      state: HuzzahProjectState,
    ) => listener(state);
    ipcRenderer.on("project:change", handler);
    return () => ipcRenderer.removeListener("project:change", handler);
  },
});

contextBridge.exposeInMainWorld("desktop", desktop);
