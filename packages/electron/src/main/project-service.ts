import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import type {
  GitState,
  HuzzahConfigState,
  HuzzahProjectState,
  GeneratedMetadataState,
  ApproveSynchronizationResult,
  ApprovalMode,
  RegenerateHighlightingResult,
	RegenerateMappingsResult,
	ReconciliationProposal,
  ReviewProposal,
  SpecificationChange,
  SyncSummary,
} from "../shared/desktop";
import {
  GitService,
  type GitFileChange,
  type GitRepositoryState,
} from "./git-service.ts";
import { initializationPlan } from "../shared/initialization.ts";
import {
  CONFIG_PATH,
  discoverHuzzahConfig,
  initializeHuzzahProject,
} from "./huzzah-config.ts";
import {
  loadGeneratedMetadata,
  persistGeneratedHighlighting,
} from "./generated-metadata.ts";
import { HighlightingService } from "./highlighting-service.ts";
import { ReconciliationService } from "./reconciliation-service.ts";

export class ProjectService {
  private repositoryPath: string | null = null;
  private state: HuzzahProjectState | null = null;
  private generation = 0;
  private refreshTimer: NodeJS.Timeout | null = null;

  private readonly onChange: (state: HuzzahProjectState) => void;
  private readonly git: GitService;
  private readonly highlighting: HighlightingService;
  private readonly reconciliation: ReconciliationService;

  constructor(
    onChange: (state: HuzzahProjectState) => void = () => {},
    git = new GitService(),
    highlighting = new HighlightingService(),
    reconciliation = new ReconciliationService(),
  ) {
    this.onChange = onChange;
    this.git = git;
    this.highlighting = highlighting;
    this.reconciliation = reconciliation;
  }

  async open(repositoryPath: string): Promise<void> {
    if (this.repositoryPath && this.repositoryPath !== repositoryPath) {
      await this.close();
    } else {
      this.reset();
    }
    this.repositoryPath = repositoryPath;
    this.state = {
      repositoryPath,
      config: { status: "loading" },
      git: { status: "loading" },
    };
    this.onChange(this.state);
    void this.refresh();
  }

  async close(): Promise<void> {
    this.reset();
    await this.reconciliation.rejectAll();
  }

  suspend(): void {
    this.reset();
  }

  private reset(): void {
    this.generation += 1;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    this.repositoryPath = null;
    this.state = null;
  }

  getState(): HuzzahProjectState | null {
    return this.state;
  }

  scheduleRefresh(delayMs = 250): void {
    if (!this.repositoryPath) return;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh();
    }, delayMs);
  }

  async refresh(): Promise<HuzzahProjectState> {
    const repositoryPath = this.requireRepository();
    const generation = ++this.generation;
    const [config, repositoryGit] = await Promise.all([
      discoverHuzzahConfig(repositoryPath),
      this.git.inspectRepository(repositoryPath),
    ]);
    const nextState: HuzzahProjectState = {
      repositoryPath,
      config,
      git: this.projectGitState(repositoryGit, config),
    };
    if (
      generation === this.generation &&
      repositoryPath === this.repositoryPath
    ) {
      this.state = nextState;
      this.onChange(nextState);
    }
    return nextState;
  }

  async initialize(): Promise<HuzzahProjectState> {
    const repositoryPath = this.requireRepository();
    const [config, repositoryGit] = await Promise.all([
      discoverHuzzahConfig(repositoryPath),
      this.git.inspectRepository(repositoryPath),
    ]);
    const plan = initializationPlan(
      config,
      this.projectGitState(repositoryGit, config),
    );
    if (plan.status === "blocked") {
      throw new Error(
        plan.reason === "invalid-config"
          ? "Fix the existing .huzzah/config.json before initializing."
          : plan.reason === "wrong-root"
            ? "Open the root of the git repository to initialize it."
            : "Git must be installed to initialize this repository.",
      );
    }
    if (plan.status !== "required") {
      throw new Error(
        plan.status === "complete"
          ? "This repository is already initialized for Huzzah."
          : "Wait for Huzzah project discovery to finish.",
      );
    }
    if (plan.steps.includes("create-repository")) {
      await this.git.initializeRepository(repositoryPath);
    }
    // Creates the specification directory and writes the configuration.
    if (plan.steps.includes("write-config")) {
      await initializeHuzzahProject(repositoryPath);
    }
    if (plan.steps.includes("commit-config")) {
      await this.git.commitPaths(
        repositoryPath,
        [CONFIG_PATH],
        "Initialize Huzzah",
      );
    }
    return this.refresh();
  }

  async getSyncSummary(): Promise<SyncSummary> {
    const state = await this.refresh();
    if (state.config.status !== "ready") {
      throw new Error(
        "A valid Huzzah configuration is required before synchronization.",
      );
    }
    if (state.git.status !== "ready") {
      throw new Error("Git status must be available before synchronization.");
    }
    if (state.git.changes.length === 0) {
      throw new Error("No changed specifications were found.");
    }
    return {
      repositoryPath: state.repositoryPath,
      head: state.git.head,
      changes: state.git.changes,
    };
  }

  async startSynchronization(): Promise<ReviewProposal> {
    const summary = await this.getSyncSummary();
    const state = this.state;
    if (!state || state.config.status !== "ready") {
      throw new Error("The Huzzah configuration changed before synchronization started.");
    }
    try {
      return await this.reconciliation.createProposal(
        summary.repositoryPath,
        summary.head,
        state.config.specDirectory,
        summary.changes,
      );
    } catch (error) {
      return {
        status: "error",
        capturedHead: summary.head,
        title: "Proposal could not be prepared",
        message:
          error instanceof Error
            ? error.message
            : "Reconciliation failed without changing source files.",
        retryable: true,
      };
    }
  }

  getActiveSynchronization(): Promise<ReviewProposal | null> {
    return this.reconciliation.getActiveProposal(this.requireRepository());
  }

  rejectSynchronization(proposalId: string): Promise<void> {
    return this.reconciliation.reject(this.requireRepository(), proposalId);
  }

  async approveSynchronization(
    proposalId: string,
    mode: ApprovalMode,
    commitMessage?: string,
    commitDescription?: string,
  ): Promise<ApproveSynchronizationResult> {
    const result = await this.reconciliation.approve(
      this.requireRepository(),
      proposalId,
      mode,
      commitMessage,
      commitDescription,
    );
    if (result.status === "committed" || result.status === "applied") await this.refresh();
    return result;
  }

  retryProposalHighlighting(proposalId: string, specificationPath: string): Promise<ReconciliationProposal> {
    return this.reconciliation.retryHighlighting(this.requireRepository(), proposalId, specificationPath);
  }

  async getGeneratedMetadata(
    specificationPath: string,
  ): Promise<GeneratedMetadataState> {
    const repositoryPath = this.requireRepository();
    const state =
      this.state?.config.status === "ready" ? this.state : await this.refresh();
    if (
      state.config.status !== "ready" ||
      !state.config.specifications.includes(specificationPath)
    ) {
      throw new Error(
        "Generated metadata is available only for configured specification files.",
      );
    }
    return loadGeneratedMetadata(repositoryPath, specificationPath);
  }

  async regenerateHighlighting(
    specificationPath: string,
  ): Promise<RegenerateHighlightingResult> {
    const repositoryPath = this.requireRepository();
    const state = await this.refresh();
    if (
      state.config.status !== "ready" ||
      !state.config.specifications.includes(specificationPath)
    ) {
      throw new Error(
        "Highlighting can be generated only for configured specification files.",
      );
    }
    const specification = await readFile(
      resolve(repositoryPath, specificationPath),
      "utf8",
    );
    const generated = await this.highlighting.generate(specification, repositoryPath);
    const metadata = await persistGeneratedHighlighting(
      repositoryPath,
      specificationPath,
      generated.marks,
    );
    this.scheduleRefresh(0);
    return { metadata, model: generated.model, usage: generated.usage };
  }

  async regenerateMappings(
    specificationPath: string,
  ): Promise<RegenerateMappingsResult> {
    const repositoryPath = this.requireRepository();
    const state = await this.refresh();
    if (
      state.config.status !== "ready" ||
      !state.config.specifications.includes(specificationPath)
    ) {
      throw new Error(
        "Mappings can be generated only for configured specification files.",
      );
    }
    const result = await this.reconciliation.regenerateMappings(
      repositoryPath,
      state.config.specDirectory,
      specificationPath,
    );
    this.scheduleRefresh(0);
    return result;
  }

  private requireRepository(): string {
    if (!this.repositoryPath) throw new Error("Open a repository first.");
    return this.repositoryPath;
  }

  private projectGitState(
    git: GitRepositoryState,
    config: HuzzahConfigState,
  ): GitState {
    if (git.status !== "ready") return git;
    const changes =
      config.status === "ready"
        ? git.changes.flatMap((change) =>
            this.specificationChange(change, config.specDirectory),
          )
        : [];
    return { status: "ready", head: git.head, changes };
  }

  private specificationChange(
    change: GitFileChange,
    specDirectory: string,
  ): SpecificationChange[] {
    const isSpecification = (path: string) =>
      path.startsWith(`${specDirectory}/`) &&
      path.toLowerCase().endsWith(".hz");
    if (change.kind !== "renamed") {
      return isSpecification(change.path) ? [change] : [];
    }
    const oldIsSpecification = isSpecification(change.oldPath);
    const newIsSpecification = isSpecification(change.path);
    if (oldIsSpecification && newIsSpecification) return [change];
    if (oldIsSpecification) return [{ kind: "deleted", path: change.oldPath }];
    if (newIsSpecification) return [{ kind: "added", path: change.path }];
    return [];
  }
}
