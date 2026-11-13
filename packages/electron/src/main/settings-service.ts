import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  ModelRuntime,
  SettingsManager,
  type CreateAgentSessionOptions,
} from "@earendil-works/pi-coding-agent";

import {
  AGENT_TASKS,
  type AgentTask,
  type ProjectSettings,
  type ProviderConnection,
  type ReasoningLevel,
  type SettingsModel,
  type SettingsState,
  type TaskAgentSettings,
  type UpdateProjectSettingsRequest,
} from "../shared/desktop.ts";

type ApplicationSettings = { version: 1; recentRepository?: string };
type SessionConfiguration = Pick<
  CreateAgentSessionOptions,
  "model" | "modelRuntime" | "settingsManager" | "thinkingLevel"
>;

export type AgentSessionSettings = (
  task: AgentTask,
  repositoryPath: string,
) => Promise<SessionConfiguration>;

const PROVIDER_ENVIRONMENT: Record<string, readonly string[]> = {
	"amazon-bedrock": ["AWS_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_BEARER_TOKEN_BEDROCK"],
	"ant-ling": ["ANT_LING_API_KEY"],
  anthropic: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
  "github-copilot": ["COPILOT_GITHUB_TOKEN"],
  openai: ["OPENAI_API_KEY"],
  "azure-openai-responses": ["AZURE_OPENAI_API_KEY"],
  nvidia: ["NVIDIA_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  google: ["GEMINI_API_KEY"],
  "google-vertex": ["GOOGLE_CLOUD_API_KEY"],
  groq: ["GROQ_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  xai: ["XAI_API_KEY"],
  radius: ["RADIUS_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  "vercel-ai-gateway": ["AI_GATEWAY_API_KEY"],
  zai: ["ZAI_API_KEY"],
  "zai-coding-cn": ["ZAI_CODING_CN_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  minimax: ["MINIMAX_API_KEY"],
  "minimax-cn": ["MINIMAX_CN_API_KEY"],
  moonshotai: ["MOONSHOT_API_KEY"],
  "moonshotai-cn": ["MOONSHOT_API_KEY"],
  huggingface: ["HF_TOKEN"],
  fireworks: ["FIREWORKS_API_KEY"],
  together: ["TOGETHER_API_KEY"],
  baseten: ["BASETEN_API_KEY"],
  opencode: ["OPENCODE_API_KEY"],
  "opencode-go": ["OPENCODE_API_KEY"],
  "kimi-coding": ["KIMI_API_KEY"],
  "cloudflare-workers-ai": ["CLOUDFLARE_API_KEY"],
  "cloudflare-ai-gateway": ["CLOUDFLARE_API_KEY"],
  "qwen-token-plan": ["QWEN_TOKEN_PLAN_API_KEY"],
	"qwen-token-plan-cn": ["QWEN_TOKEN_PLAN_CN_API_KEY"],
  "qwen-token-plan-individual": ["QWEN_TOKEN_PLAN_API_KEY"],
  xiaomi: ["XIAOMI_API_KEY"],
  "xiaomi-token-plan-cn": ["XIAOMI_TOKEN_PLAN_CN_API_KEY"],
  "xiaomi-token-plan-ams": ["XIAOMI_TOKEN_PLAN_AMS_API_KEY"],
  "xiaomi-token-plan-sgp": ["XIAOMI_TOKEN_PLAN_SGP_API_KEY"],
};

const MODELS_FILE_SOURCE = "models.json";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reasoning(value: unknown, fallback: ReasoningLevel): ReasoningLevel {
  return value === "low" || value === "medium" || value === "high" ? value : fallback;
}

async function readJson(path: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, path);
}

export class SettingsService {
  private readonly runtime = ModelRuntime.create({ refreshOnCreate: false });
  private readonly configDirectory: () => string;
  private readonly legacySettingsPath: (() => string) | undefined;
  private readonly environment: NodeJS.ProcessEnv;

  constructor(
    configDirectory: () => string,
    legacySettingsPath?: () => string,
    environment: NodeJS.ProcessEnv = process.env,
  ) {
    this.configDirectory = configDirectory;
    this.legacySettingsPath = legacySettingsPath;
    this.environment = environment;
  }

  async getRecentRepository(): Promise<string | undefined> {
    const application = await this.readApplication();
    return application.recentRepository;
  }

  async setRecentRepository(repositoryPath: string | undefined): Promise<void> {
    await atomicWriteJson(this.applicationPath(), { version: 1, recentRepository: repositoryPath });
  }

  async getState(repositoryPath: string | null): Promise<SettingsState> {
    const canonicalPath = repositoryPath ? await realpath(repositoryPath) : null;
    const { connections, models } = await this.catalog();
    return {
      repositoryPath: canonicalPath,
      connections,
      models,
      project: canonicalPath ? await this.readProject(canonicalPath, models) : null,
    };
  }

  async updateProject(request: UpdateProjectSettingsRequest): Promise<SettingsState> {
    const repositoryPath = await realpath(request.repositoryPath);
    const { models } = await this.catalog();
    const allowed = new Set(models.map((model) => `${model.provider}\0${model.id}`));
    const tasks = Object.fromEntries(AGENT_TASKS.map((task) => {
      const value = request.settings.tasks[task];
		if (!value || (!allowed.has(`${value.provider}\0${value.model}`) &&
			!(models.length === 0 && value.provider === "" && value.model === ""))) {
        throw new Error(`Select an available model for ${task}.`);
      }
      return [task, {
        provider: value.provider,
        model: value.model,
        reasoning: reasoning(value.reasoning, "medium"),
      }];
    })) as Record<AgentTask, TaskAgentSettings>;
    const project: ProjectSettings = {
      version: 1,
      repositoryPath,
      tasks,
      retryEnabled: request.settings.retryEnabled === true,
      compactionEnabled: request.settings.compactionEnabled === true,
    };
    await atomicWriteJson(this.projectPath(repositoryPath), project);
    return this.getState(repositoryPath);
  }

  readonly getAgentSessionSettings: AgentSessionSettings = async (task, repositoryPath) => {
    const canonicalPath = await realpath(repositoryPath);
    const runtime = await this.runtime;
    const { models } = await this.catalog(runtime);
    const project = await this.readProject(canonicalPath, models);
    const selected = project.tasks[task];
    return {
      modelRuntime: runtime,
      model: runtime.getModel(selected.provider, selected.model),
      thinkingLevel: selected.reasoning,
      settingsManager: SettingsManager.inMemory({
        retry: { enabled: project.retryEnabled },
        compaction: { enabled: project.compactionEnabled },
      }),
    };
  };

  private async catalog(runtime?: ModelRuntime): Promise<{
    connections: ProviderConnection[];
    models: SettingsModel[];
  }> {
    const modelRuntime = runtime ?? await this.runtime;
    const connections = modelRuntime.getProviders().flatMap((provider): ProviderConnection[] => {
      const key = PROVIDER_ENVIRONMENT[provider.id]?.find((name) => Boolean(this.environment[name]));
      if (key) return [{ provider: provider.id, name: provider.name, environmentVariable: key }];
      // Providers declared in pi's models.json (Ollama and other local servers) carry their own credentials.
      const source = modelRuntime.getProviderAuthStatus(provider.id).source;
      return source === "models_json_key" || source === "models_json_command"
        ? [{ provider: provider.id, name: provider.name, environmentVariable: MODELS_FILE_SOURCE }]
        : [];
    }).sort((left, right) => left.name.localeCompare(right.name));
    const connected = new Set(connections.map((connection) => connection.provider));
    const models = modelRuntime.getModels().filter((model) => connected.has(model.provider)).map((model) => ({
      provider: model.provider,
      id: model.id,
      name: model.name,
    })).sort((left, right) => left.provider.localeCompare(right.provider) || left.name.localeCompare(right.name));
    return { connections, models };
  }

  private async readApplication(): Promise<ApplicationSettings> {
    const current = await readJson(this.applicationPath());
    if (isRecord(current) && current.version === 1) {
      return { version: 1, recentRepository: typeof current.recentRepository === "string" ? current.recentRepository : undefined };
    }
    const legacy = this.legacySettingsPath ? await readJson(this.legacySettingsPath()) : undefined;
    const recentRepository = isRecord(legacy) && typeof legacy.recentRepository === "string"
      ? legacy.recentRepository
      : undefined;
    const migrated: ApplicationSettings = { version: 1, recentRepository };
    if (recentRepository) await atomicWriteJson(this.applicationPath(), migrated);
    return migrated;
  }

  private async readProject(repositoryPath: string, models: SettingsModel[]): Promise<ProjectSettings> {
    const stored = await readJson(this.projectPath(repositoryPath));
    const fallback = models[0] ?? { provider: "", id: "", name: "" };
    const defaultReasoning: Record<AgentTask, ReasoningLevel> = {
      reconciliation: "high",
      mapping: "medium",
      highlighting: "low",
    };
    const available = new Set(models.map((model) => `${model.provider}\0${model.id}`));
    const storedTasks = isRecord(stored) && isRecord(stored.tasks) ? stored.tasks : {};
    const tasks = Object.fromEntries(AGENT_TASKS.map((task) => {
      const value = isRecord(storedTasks[task]) ? storedTasks[task] : {};
      const provider = typeof value.provider === "string" ? value.provider : fallback.provider;
      const model = typeof value.model === "string" ? value.model : fallback.id;
      const valid = available.has(`${provider}\0${model}`);
      return [task, {
        provider: valid ? provider : fallback.provider,
        model: valid ? model : fallback.id,
        reasoning: reasoning(value.reasoning, defaultReasoning[task]),
      }];
    })) as Record<AgentTask, TaskAgentSettings>;
    return {
      version: 1,
      repositoryPath,
      tasks,
      retryEnabled: !isRecord(stored) || stored.retryEnabled !== false,
      compactionEnabled: !isRecord(stored) || stored.compactionEnabled !== false,
    };
  }

  private applicationPath(): string {
    return join(this.configDirectory(), "application.json");
  }

  private projectPath(repositoryPath: string): string {
    const key = createHash("sha256").update(repositoryPath).digest("hex");
    return join(this.configDirectory(), "projects", `${key}.json`);
  }
}
