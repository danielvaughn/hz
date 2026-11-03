export type RepositoryTreeNode = {
  name: string;
  path: string;
  type: "directory" | "file";
  children?: RepositoryTreeNode[];
};

export type Repository = {
  name: string;
  path: string;
  tree: RepositoryTreeNode[];
};

export type RepositoryState =
  | { status: "empty" }
  | { status: "missing"; path: string }
  | { status: "ready"; repository: Repository };

export type FilePreview =
  | {
      kind: "text";
      path: string;
      content: string;
      size: number;
      revision: string;
    }
  | {
      kind: "unsupported";
      path: string;
      content: string | null;
      size: number;
      reason: string;
    };

export type SaveFileRequest = {
  repositoryPath: string;
  path: string;
  content: string;
  expectedRevision: string;
};

export type SaveFileResult =
  | { status: "saved"; preview: Extract<FilePreview, { kind: "text" }> }
  | { status: "conflict"; disk: FilePreview | null };

export type UnsavedChangesChoice = "save" | "discard" | "cancel";

export type CreateFileRequest = {
  repositoryPath: string;
  path: string;
};

export type CreateDirectoryRequest = {
  repositoryPath: string;
  path: string;
};

export type RenameFileRequest = {
  repositoryPath: string;
  path: string;
  name: string;
};

export type DeleteFileRequest = {
  repositoryPath: string;
  path: string;
};

export type CopyPathRequest = {
  path: string;
  kind: "absolute" | "relative";
};

export type RepositoryContextMenuRequest = {
  path: string;
  type: RepositoryTreeNode["type"];
};

export type RepositoryContextMenuAction =
  | "new-file"
  | "new-folder"
  | "open"
  | "reveal"
  | "copy-path"
  | "copy-relative-path"
  | "rename"
  | "delete";

export type RepositoryChange =
  | { repositoryPath: string; kind: "tree"; tree: RepositoryTreeNode[] }
  | {
      repositoryPath: string;
      kind: "file";
      path: string;
      change: "changed" | "deleted";
    };

export type SpecificationChange =
  | { kind: "added" | "modified" | "deleted"; path: string }
  | { kind: "renamed"; path: string; oldPath: string };

export type HuzzahConfigState =
  | { status: "loading" }
  | { status: "missing" }
  | { status: "invalid"; message: string }
  | { status: "ready"; specDirectory: string; specifications: string[] };

export type GitState =
  | { status: "loading" }
  | { status: "ready"; head: string; changes: SpecificationChange[] }
  | { status: "not-repository" }
  | { status: "wrong-root"; repositoryRoot: string }
  | { status: "missing-head" }
  | { status: "unavailable" }
  | { status: "error"; message: string };

export type HuzzahProjectState = {
  repositoryPath: string;
  config: HuzzahConfigState;
  git: GitState;
};

export type SyncSummary = {
  repositoryPath: string;
  head: string;
  changes: SpecificationChange[];
};

export type ProposalOperationKind = "create" | "modify" | "rename" | "delete";
export type ProposalDiffLineKind =
  | "header"
  | "context"
  | "addition"
  | "deletion";

export type ProposalDiffLine = {
  kind: ProposalDiffLineKind;
  text: string;
  oldLine?: number;
  newLine?: number;
};

export type ProposalFileOperation = {
  id: string;
  kind: ProposalOperationKind;
  path: string;
  oldPath?: string;
  generatedMetadata: boolean;
  binary: boolean;
  additions: number;
  deletions: number;
  diff: ProposalDiffLine[];
};

export type ProposedSourceMapping = {
  specificationPath: string;
  sourcePath: string;
  specification: SourceRange;
  source: SourceRange[];
};

export type ProposalHighlighting = {
  specificationPath: string;
  status: "complete" | "error";
  marks?: HighlightMark[];
  message?: string;
  model?: InferenceModel;
  usage?: InferenceUsage;
};

export type ReconciliationProposal = {
  status: "ready";
  id: string;
  capturedHead: string;
  summary: string;
  assumptions: string[];
  warnings: string[];
  model: InferenceModel;
  reconciliationUsage: InferenceUsage;
  usage: InferenceUsage;
  commitMessage: string;
  commitDescription: string;
  operations: ProposalFileOperation[];
  mappings: ProposedSourceMapping[];
  highlighting: ProposalHighlighting[];
};

export type ReconciliationProposalError = {
  status: "error";
  capturedHead: string;
  title: string;
  message: string;
  retryable: boolean;
};

export type ReconciliationProposalStale = {
  status: "stale";
  id: string;
  capturedHead: string;
  title: string;
  message: string;
  reasons: string[];
};

export type ReviewProposal =
  | ReconciliationProposal
  | ReconciliationProposalError
  | ReconciliationProposalStale;

export type ApproveSynchronizationRequest = {
  repositoryPath: string;
  proposalId: string;
  commitMessage?: string;
  commitDescription?: string;
};

export type ApproveSynchronizationResult =
  | { status: "committed"; commit: string }
  | ReconciliationProposalStale;

export const DEFAULT_SPEC_DIRECTORY = "hz";
export const GENERATED_ARTIFACT_VERSION = 1 as const;
export const HIGHLIGHT_TAXONOMY_VERSION = 1 as const;

export const HIGHLIGHT_CATEGORIES = [
  "action",
  "object",
  "condition",
  "value",
  "identifier",
  "control",
  "operator",
  "type",
  "comment",
  "directive",
  "resource",
  "modifier",
] as const;

export type HighlightCategory = (typeof HIGHLIGHT_CATEGORIES)[number];

export type HighlightMark = {
  from: number;
  to: number;
  category: HighlightCategory;
  text: string;
};

export type SourcePosition = { line: number; column: number };
export type SourceRange = { from: SourcePosition; to: SourcePosition };

export type SourceMapping = {
  specification: SourceRange;
  source: SourceRange[];
};

export type InferenceModel = {
  provider: string;
  id: string;
};

export type InferenceUsage = {
  tokens: { total: number; input: number; output: number };
  estimatedCostUsd: number;
};

export type HistoryRun = {
  task: "reconciliation" | "highlighting";
  model: InferenceModel;
  usage: InferenceUsage;
};

export type HistoryCommit = {
  hash: string;
  shortHash: string;
  committedAt: string;
  subject: string;
  runs: HistoryRun[];
  estimatedCostUsd: number;
};

export type HuzzahHistory = {
  commits: HistoryCommit[];
  estimatedCostUsd: number;
};

export type GeneratedArtifact = {
  version: typeof GENERATED_ARTIFACT_VERSION;
  specification: { path: string; hash: string };
  highlighting?: {
    taxonomyVersion: typeof HIGHLIGHT_TAXONOMY_VERSION;
    marks: HighlightMark[];
  };
  sourceMaps: Array<{
    path: string;
    hash: string;
    /** The spec snapshot these mappings describe. Absent only on legacy v1 artifacts. */
    specificationHash?: string;
    mappings: SourceMapping[];
  }>;
};

export type MetadataStatus = "current" | "stale" | "missing" | "invalid";

export type GeneratedMetadataState = {
  specificationPath: string;
  artifactPath: string;
  artifactStatus: "ready" | "missing" | "invalid";
  message?: string;
  highlighting: {
    status: MetadataStatus;
    marks?: HighlightMark[];
  };
  sourceMaps: Array<{
    path: string;
    status: Exclude<MetadataStatus, "missing"> | "missing";
    /**
     * Why a stale map is stale. When only the specification changed, the source still
     * matches, so its source ranges remain accurate and `mappings` is included; the
     * specification ranges are not trustworthy. When the source changed, nothing is.
     */
    staleReason?: "specification" | "source";
    mappings?: SourceMapping[];
    message?: string;
  }>;
};

export type RegenerateHighlightingRequest = {
  repositoryPath: string;
  specificationPath: string;
};

export type RegenerateHighlightingResult = {
  metadata: GeneratedMetadataState;
  model: InferenceModel;
  usage: InferenceUsage;
};

export type RegenerateMappingsRequest = {
  repositoryPath: string;
  specificationPath: string;
};

export type RegenerateMappingsResult = {
  metadata: GeneratedMetadataState;
  model: InferenceModel;
  usage: InferenceUsage;
};

export type StartSynchronizationRequest = {
  repositoryPath: string;
};

export type RejectSynchronizationRequest = {
  repositoryPath: string;
  proposalId: string;
};

export type RetryProposalHighlightingRequest = {
  repositoryPath: string;
  proposalId: string;
  specificationPath: string;
};

export const AGENT_TASKS = ["reconciliation", "mapping", "highlighting"] as const;
export type AgentTask = (typeof AGENT_TASKS)[number];
export type ReasoningLevel = "low" | "medium" | "high";

export type TaskAgentSettings = {
  provider: string;
  model: string;
  reasoning: ReasoningLevel;
};

export type ProjectSettings = {
  version: 1;
  repositoryPath: string;
  tasks: Record<AgentTask, TaskAgentSettings>;
  retryEnabled: boolean;
  compactionEnabled: boolean;
};

export type ProviderConnection = {
  provider: string;
  name: string;
  environmentVariable: string;
};

export type SettingsModel = {
  provider: string;
  id: string;
  name: string;
};

export type SettingsState = {
  repositoryPath: string | null;
  connections: ProviderConnection[];
  models: SettingsModel[];
  project: ProjectSettings | null;
};

export type UpdateProjectSettingsRequest = {
  repositoryPath: string;
  settings: Omit<ProjectSettings, "version" | "repositoryPath">;
};

export type DesktopApi = Readonly<{
  platform: string;
  getRepositoryState: () => Promise<RepositoryState>;
  openRepository: () => Promise<RepositoryState | null>;
  onOpenRepositoryRequest: (listener: () => void) => () => void;
  newProject: () => Promise<RepositoryState | null>;
  onNewProjectRequest: (listener: () => void) => () => void;
  closeRepository: () => Promise<void>;
  onCloseRepositoryRequest: (listener: () => void) => () => void;
  onOpenSettingsRequest: (listener: () => void) => () => void;
  onOpenHistoryRequest: (listener: () => void) => () => void;
  getHistory: () => Promise<HuzzahHistory>;
  getSettings: () => Promise<SettingsState>;
  updateProjectSettings: (
    request: UpdateProjectSettingsRequest,
  ) => Promise<SettingsState>;
  readFile: (path: string) => Promise<FilePreview>;
  createFile: (
    request: CreateFileRequest,
  ) => Promise<Extract<FilePreview, { kind: "text" }>>;
  createDirectory: (request: CreateDirectoryRequest) => Promise<string>;
  renameFile: (request: RenameFileRequest) => Promise<string>;
  deleteFile: (request: DeleteFileRequest) => Promise<void>;
  revealFile: (path: string) => Promise<void>;
  copyPath: (request: CopyPathRequest) => Promise<void>;
  showRepositoryContextMenu: (
    request: RepositoryContextMenuRequest,
  ) => Promise<RepositoryContextMenuAction | null>;
  confirmUnsavedChanges: (fileName: string) => Promise<UnsavedChangesChoice>;
  writeFile: (request: SaveFileRequest) => Promise<SaveFileResult>;
  onRepositoryChange: (
    listener: (change: RepositoryChange) => void,
  ) => () => void;
  getProjectState: () => Promise<HuzzahProjectState | null>;
  initializeProject: () => Promise<HuzzahProjectState>;
  refreshProjectState: () => Promise<HuzzahProjectState>;
  getSyncSummary: () => Promise<SyncSummary>;
  getActiveSynchronization: () => Promise<ReviewProposal | null>;
  startSynchronization: (
    request: StartSynchronizationRequest,
  ) => Promise<ReviewProposal>;
  approveSynchronization: (
    request: ApproveSynchronizationRequest,
  ) => Promise<ApproveSynchronizationResult>;
  rejectSynchronization: (
    request: RejectSynchronizationRequest,
  ) => Promise<void>;
  retryProposalHighlighting: (
    request: RetryProposalHighlightingRequest,
  ) => Promise<ReconciliationProposal>;
  getGeneratedMetadata: (
    specificationPath: string,
  ) => Promise<GeneratedMetadataState>;
  regenerateHighlighting: (
    request: RegenerateHighlightingRequest,
  ) => Promise<RegenerateHighlightingResult>;
  regenerateMappings: (
    request: RegenerateMappingsRequest,
  ) => Promise<RegenerateMappingsResult>;
  onProjectStateChange: (
    listener: (state: HuzzahProjectState) => void,
  ) => () => void;
}>;
