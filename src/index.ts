/**
 * vibe-plugin-pi
 *
 * Pi AI agent provider for VibeControls Agent.
 * CLI-only provider — spawns the CLI binary for prompt execution.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Elysia } from "elysia";
import {
  cliFailureMessage,
  cliLaunch,
  commandVersion,
  hostEnv,
  installNpmCli,
  prereqInstallResult,
  resolveCli,
  runCliPrompt,
  shortVersion,
  type CliErrorHint,
  type InstallOutcome,
  type VendorCliEnv,
} from "./vendor-cli.js";
import type {
  HostServices,
  VibePlugin,
  ProfileContext,
} from "@vibecontrols/plugin-sdk";
import {
  BoundLogger,
  ProviderRegistry,
  TelemetryEmitter,
  createLifecycleHooks,
} from "@vibecontrols/plugin-sdk";

// ── AI Provider Contract Types ──────────────────────────────────────────
// (provider-specific contract — kept inline; not part of the SDK surface)

type ProviderMode = "sdk" | "cli";

type AISessionStatus =
  "active" | "idle" | "processing" | "error" | "terminated";
type AILogType =
  "input" | "output" | "thinking" | "event" | "error" | "metadata";

interface AISessionConfig {
  name: string;
  agentType: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  systemPrompt?: string;
  workingDirectory?: string;
  providerConfig?: Record<string, unknown>;
}

interface AISession {
  id: string;
  name: string;
  status: AISessionStatus;
  agentType: string;
  provider: string;
  config: AISessionConfig;
  stats: AIUsageStats;
  createdAt: string;
  updatedAt: string;
}

interface AIContext {
  id: string;
  type: string;
  content: string;
  metadata?: Record<string, unknown>;
}
interface AIResponse {
  content: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  metadata?: Record<string, unknown>;
}
interface AIStreamChunk {
  type: "text" | "thinking" | "error" | "done";
  content: string;
  tokensUsed?: number;
}
interface AILog {
  id: string;
  sessionId: string;
  type: AILogType;
  content: string;
  tokenCount?: number;
  model?: string;
  durationMs?: number;
  createdAt: string;
}
interface AILogFilter {
  types?: AILogType[];
  startDate?: string;
  endDate?: string;
  search?: string;
  limit?: number;
  offset?: number;
}
interface AIUsageStats {
  inputTokens: number;
  outputTokens: number;
  requestCount: number;
  estimatedCostUsd: number;
}

interface AIAgentProvider {
  readonly name: string;
  createSession(config: AISessionConfig): Promise<AISession>;
  sendPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
  ): Promise<AIResponse>;
  streamPrompt?(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
    onChunk?: (chunk: AIStreamChunk) => void,
  ): Promise<AIResponse>;
  getSessionLogs(sessionId: string, filter?: AILogFilter): Promise<AILog[]>;
  getUsageStats(sessionId: string): Promise<AIUsageStats>;
  configureSession(
    sessionId: string,
    config: Partial<AISessionConfig>,
  ): Promise<void>;
  destroySession(sessionId: string): Promise<void>;
  listSessions(): Promise<AISession[]>;
  getSessionStatus(sessionId: string): Promise<AISessionStatus>;
  healthCheck(): Promise<{ ok: boolean; message?: string }>;
  getCapabilities?(): Record<string, boolean>;
  getMode?(): ProviderMode;
  setMode?(_mode: ProviderMode): void;
}

interface LogIngester {
  append(input: {
    sessionId: string;
    type: AILogType;
    content: string;
    tokenCount?: number;
    model?: string;
    durationMs?: number;
  }): unknown;
}

// ── Provider Implementation ──────────────────────────────────────────────

const PROVIDER_NAME = "pi";
const CLI_COMMAND = "pi";
/**
 * Resolve CLI binary path with platform-correct extension.
 * On Windows, Bun.spawn calls CreateProcess directly (no PATHEXT), so a bare
 * name won't find `name.exe`/`name.cmd`. Bun.which searches PATH like the shell.
 */
function platformExeName(base: string): string {
  return process.platform === "win32" ? `${base}.exe` : base;
}

/**
 * Pi is a Node.js program that needs Node.js 22.19. Where Node.js is missing or older than this, the
 * script runs on the agent's Bun (Linux and macOS; Bun's shim does it on
 * Windows).
 */
const MIN_NODE: [number, number] = [22, 19];

/**
 * Resolved on every use, not once at load: a CLI installed by
 * `/prereqs/install` (often into `~/.bun/bin`, which may not be on the
 * agent's PATH) is found without a restart (BOFF-33913).
 */
async function cliCommand(): Promise<string[]> {
  const launch = await cliLaunch(CLI_COMMAND, hostEnv(), { minNode: MIN_NODE });
  return launch?.argv ?? [platformExeName(CLI_COMMAND)];
}

const DISPLAY = "Pi";
const API_PREFIX = `/api/ai-${PROVIDER_NAME}`;
const SUPPORTED_MODES: ProviderMode[] = ["cli"];
/** npm package of the pi coding agent (the @mariozechner name is deprecated). */
const CLI_NPM_PACKAGE = "@earendil-works/pi-coding-agent";
const CLI_INSTALL_KIND = "npm" as const;

interface ManagedSession {
  id: string;
  config: AISessionConfig;
  status: AISessionStatus;
  stats: AIUsageStats;
  createdAt: string;
  updatedAt: string;
}

class ProviderImpl implements AIAgentProvider {
  readonly name = PROVIDER_NAME;
  private sessions = new Map<string, ManagedSession>();
  private logIngester: LogIngester | null = null;
  private logger: BoundLogger | null = null;

  setHostServices(hs: HostServices) {
    this.logger = new BoundLogger(hs.logger, `${PROVIDER_NAME}-provider`);
    const registry = new ProviderRegistry(hs);
    this.logIngester =
      registry.getProvider<LogIngester>("ai", "log-ingester") ?? null;
    this.log("debug", "host services attached");
  }

  dispose(): void {
    this.sessions.clear();
    this.logIngester = null;
    this.logger = null;
  }

  async createSession(config: AISessionConfig): Promise<AISession> {
    const id =
      (config.providerConfig?.["sessionId"] as string) || crypto.randomUUID();
    const now = new Date().toISOString();
    const existing = this.sessions.get(id);
    if (existing) {
      existing.status = "active";
      existing.updatedAt = now;
      return {
        id,
        name: existing.config.name,
        status: "active",
        agentType: existing.config.agentType,
        provider: PROVIDER_NAME,
        config: existing.config,
        stats: existing.stats,
        createdAt: existing.createdAt,
        updatedAt: now,
      };
    }
    const session: ManagedSession = {
      id,
      config,
      status: "active",
      stats: {
        inputTokens: 0,
        outputTokens: 0,
        requestCount: 0,
        estimatedCostUsd: 0,
      },
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(id, session);
    return {
      id,
      name: config.name,
      status: "active",
      agentType: config.agentType,
      provider: PROVIDER_NAME,
      config,
      stats: session.stats,
      createdAt: now,
      updatedAt: now,
    };
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
  ): Promise<AIResponse> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (session.status === "terminated")
      throw new Error("Session is terminated");
    session.status = "processing";
    session.updatedAt = new Date().toISOString();
    const startTime = Date.now();

    let fullPrompt = prompt;
    if (context?.length) {
      fullPrompt =
        prompt +
        "\n\n" +
        context
          .map((c) => `--- Context (${c.type}): ---\n${c.content}`)
          .join("\n\n");
    }

    this.logIngester?.append({ sessionId, type: "input", content: prompt });

    try {
      const args = CLI_ARGS_FN(session.config);
      const result = await runCliPrompt([...(await cliCommand()), ...args], {
        cwd: session.config.workingDirectory || process.cwd(),
        stdin: fullPrompt,
        timeoutMs: PROMPT_TIMEOUT_MS,
      });
      const { stdout, stderr, exitCode } = result;
      const durationMs = Date.now() - startTime;

      // A non-zero exit is an error even when the CLI printed something:
      // sign-in and setup failures used to come back as the model's answer.
      if (exitCode !== 0 || result.timedOut)
        throw new Error(
          cliFailureMessage(
            DISPLAY,
            result,
            CLI_ERROR_HINTS,
            PROMPT_TIMEOUT_MS,
          ),
        );
      const content = stdout.trim() || stderr.trim();
      const inputTokens = Math.ceil(fullPrompt.length / 4);
      const outputTokens = Math.ceil(content.length / 4);
      session.stats.inputTokens += inputTokens;
      session.stats.outputTokens += outputTokens;
      session.stats.requestCount += 1;
      session.status = "active";
      session.updatedAt = new Date().toISOString();
      this.logIngester?.append({
        sessionId,
        type: "output",
        content,
        tokenCount: outputTokens,
        model: "default",
        durationMs,
      });
      return {
        content,
        model: "default",
        inputTokens,
        outputTokens,
        durationMs,
        metadata: { exitCode, provider: PROVIDER_NAME, mode: "cli" },
      };
    } catch (err) {
      session.status = "error";
      session.updatedAt = new Date().toISOString();
      const errorMsg = err instanceof Error ? err.message : "Unknown error";
      this.logIngester?.append({ sessionId, type: "error", content: errorMsg });
      throw err;
    }
  }

  async getSessionLogs(
    _sessionId: string,
    _filter?: AILogFilter,
  ): Promise<AILog[]> {
    return [];
  }
  async getUsageStats(sessionId: string): Promise<AIUsageStats> {
    return (
      this.sessions.get(sessionId)?.stats ?? {
        inputTokens: 0,
        outputTokens: 0,
        requestCount: 0,
        estimatedCostUsd: 0,
      }
    );
  }
  async configureSession(
    sessionId: string,
    config: Partial<AISessionConfig>,
  ): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (s) {
      Object.assign(s.config, config);
      s.updatedAt = new Date().toISOString();
    }
  }
  async destroySession(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (s) {
      s.status = "terminated";
      s.updatedAt = new Date().toISOString();
    }
  }
  async listSessions(): Promise<AISession[]> {
    return Array.from(this.sessions.values()).map((s) => ({
      id: s.id,
      name: s.config.name,
      status: s.status,
      agentType: s.config.agentType,
      provider: PROVIDER_NAME,
      config: s.config,
      stats: s.stats,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    }));
  }
  async getSessionStatus(sessionId: string): Promise<AISessionStatus> {
    return this.sessions.get(sessionId)?.status ?? "terminated";
  }

  async healthCheck(): Promise<{ ok: boolean; message?: string }> {
    if (!resolveCli(CLI_COMMAND))
      return { ok: false, message: `${DISPLAY} not installed` };
    const version = await getCliVersion();
    return version
      ? { ok: true, message: `${DISPLAY} ${version}` }
      : { ok: false, message: `${DISPLAY} not available` };
  }

  getCapabilities() {
    return {
      streaming: false,
      vision: false,
      fileAttachments: false,
      toolUse: false,
      mcpSupport: false,
      voiceMode: false,
      cancelSupport: true,
      modelListing: false,
    };
  }
  getSupportedModes(): ProviderMode[] {
    return [...SUPPORTED_MODES];
  }
  getDisplayName(): string {
    return DISPLAY;
  }
  getPrereqApiPrefix(): string {
    return API_PREFIX;
  }
  async getReadiness() {
    return providerReadiness();
  }
  getMode(): ProviderMode {
    return "cli";
  }
  setMode(mode: ProviderMode) {
    if (mode !== "cli") throw new Error(`${DISPLAY} only supports CLI mode`);
  }

  private log(level: "info" | "error" | "debug", msg: string) {
    this.logger?.[level](msg);
  }
}

// ── CLI Args Builder ─────────────────────────────────────────────────────

/**
 * `pi --print` runs one prompt and exits; `--no-session` keeps the run from
 * filling pi's session list. `--model` accepts `provider/id`. pi reads a
 * piped stdin as the message.
 * The prompt goes on stdin (see runCliPrompt), never on the command line,
 * where every local user could read it in the process list (BOFF-36880).
 */
export function CLI_ARGS_FN(config: AISessionConfig): string[] {
  return [
    "--print",
    "--no-session",
    ...(config.model ? ["--model", config.model] : []),
  ];
}

/** Longest a one-shot prompt may run before it is stopped. */
const PROMPT_TIMEOUT_MS = 300_000;

const SIGN_IN_STEP =
  "Run `pi` in a terminal and use /login, or give the agent the API key of the model's provider (for example GEMINI_API_KEY, ANTHROPIC_API_KEY or OPENAI_API_KEY).";

/** Known failure causes and what the user should do (BOFF-33913). */
const CLI_ERROR_HINTS: CliErrorHint[] = [
  {
    match: /no api key|\/login|not logged in|unauthori[sz]ed|\b401\b/i,
    nextStep: SIGN_IN_STEP,
  },
  {
    match: /could not be started|not found in \$PATH|ENOENT/i,
    nextStep: `Install it with \`vibe ai install ${PROVIDER_NAME}\` (or Plugins > ${DISPLAY} > Prerequisites).`,
  },
];

/** How to install the CLI by hand. */
const INSTALL_HINT =
  "npm install -g @earendil-works/pi-coding-agent   (needs Node.js 22.19 or newer)";

// ── Plugin Export ────────────────────────────────────────────────────────

async function getCliVersion(): Promise<string | null> {
  const launch = await cliLaunch(CLI_COMMAND, hostEnv(), { minNode: MIN_NODE });
  return launch ? commandVersion(launch.argv) : null;
}

/**
 * Provider credentials Pi reads from the environment (from
 * @earendil-works/pi-ai's provider table), plus the AWS credentials of its
 * Amazon Bedrock provider.
 */
const PI_CREDENTIAL_ENV = [
  "AI_GATEWAY_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANT_LING_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_PROFILE",
  "AZURE_OPENAI_API_KEY",
  "BASETEN_API_KEY",
  "CEREBRAS_API_KEY",
  "CLOUDFLARE_API_KEY",
  "COPILOT_GITHUB_TOKEN",
  "DEEPSEEK_API_KEY",
  "FIREWORKS_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_CLOUD_API_KEY",
  "GROQ_API_KEY",
  "HF_TOKEN",
  "KIMI_API_KEY",
  "META_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CN_API_KEY",
  "MISTRAL_API_KEY",
  "MOONSHOT_API_KEY",
  "NVIDIA_API_KEY",
  "OPENAI_API_KEY",
  "OPENCODE_API_KEY",
  "OPENROUTER_API_KEY",
  "QWEN_TOKEN_PLAN_API_KEY",
  "QWEN_TOKEN_PLAN_CN_API_KEY",
  "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY",
  "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY",
  "QWEN_TOKEN_PLAN_TEAM_API_KEY",
  "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY",
  "RADIUS_API_KEY",
  "TOGETHER_API_KEY",
  "TYPESAFE_API_KEY",
  "XAI_API_KEY",
  "XIAOMI_API_KEY",
  "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
  "XIAOMI_TOKEN_PLAN_CN_API_KEY",
  "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY",
];

function hasEntries(text: string | null): boolean {
  if (!text) return false;
  try {
    const parsed: unknown = JSON.parse(text);
    return (
      Boolean(parsed) &&
      typeof parsed === "object" &&
      Object.keys(parsed as object).length > 0
    );
  } catch {
    return false;
  }
}

/**
 * Where Pi would find a model credential, or null when it has none and every
 * prompt would stop with "No API key found for the selected model". Pi reads
 * provider keys from the environment, sign-ins made with /login from
 * `auth.json`, and custom providers from `models.json`, both in its agent
 * folder (`~/.pi/agent`, or `PI_CODING_AGENT_DIR`).
 */
export function piSignInSource(host: VendorCliEnv): string | null {
  for (const key of PI_CREDENTIAL_ENV) {
    if (host.env[key]?.trim()) return key;
  }
  const agentDir =
    host.env.PI_CODING_AGENT_DIR?.trim() || join(host.home, ".pi", "agent");
  const read = host.readText ?? (() => null);
  for (const file of ["auth.json", "models.json"]) {
    const path = join(agentDir, file);
    if (hasEntries(read(path))) return path;
  }
  return null;
}

/**
 * Install/readiness state for the provider picker and `vibe ai list`
 * (BOFF-33913): installed, runnable, and signed in to a model provider.
 */
export async function providerReadiness(
  host: VendorCliEnv = hostEnv(),
): Promise<{
  installed: boolean;
  ready: boolean;
  version?: string;
  message: string;
  nextStep?: string;
}> {
  const bin = resolveCli(CLI_COMMAND, host);
  if (!bin) {
    return {
      installed: false,
      ready: false,
      message: `${DISPLAY} CLI (${CLI_COMMAND}) not found on PATH or in ~/.bun/bin.`,
      nextStep: `Run \`vibe ai install ${PROVIDER_NAME}\` (or Plugins > ${DISPLAY} > Prerequisites). By hand: ${INSTALL_HINT}`,
    };
  }
  const launch = (await cliLaunch(CLI_COMMAND, host, {
    minNode: MIN_NODE,
  })) ?? {
    argv: [bin],
    viaBun: false,
  };
  const version = await commandVersion(launch.argv, host);
  if (!version) {
    return {
      installed: true,
      ready: false,
      message: `${DISPLAY} is installed at ${bin} but \`${CLI_COMMAND} --version\` failed${launch.viaBun ? " (also on the agent's Bun)" : ""}.`,
      nextStep:
        "Reinstall it with `vibe ai install pi`. If it still fails, install Node.js 22.19 or newer (Pi is a Node.js program) and press Check again.",
    };
  }
  if (!piSignInSource(host)) {
    return {
      installed: true,
      ready: false,
      version,
      message: `${DISPLAY} ${shortVersion(version)} is installed but has no model sign-in or API key.`,
      nextStep: SIGN_IN_STEP,
    };
  }
  return {
    installed: true,
    ready: true,
    version,
    message: `${DISPLAY} ${shortVersion(version)}${launch.viaBun ? " (runs on the agent's Bun: Node.js 22.19 or newer was not found)" : ""}`,
  };
}

function installCli(): Promise<InstallOutcome> {
  return installNpmCli(CLI_NPM_PACKAGE);
}

export function createPrereqsRoutes(
  install: () => InstallOutcome | Promise<InstallOutcome> = installCli,
  version: () => string | null | Promise<string | null> = getCliVersion,
) {
  return new Elysia({ prefix: "/prereqs" })
    .get("/status", async () => {
      const found = await version();
      return {
        satisfied: Boolean(found),
        missing: found
          ? []
          : [
              {
                name: CLI_COMMAND,
                kind: CLI_INSTALL_KIND,
                requiresSudo: false,
                description: `${DISPLAY} CLI. By hand: ${INSTALL_HINT}`,
              },
            ],
      };
    })
    .post("/install", async () => {
      if (await version())
        return prereqInstallResult(CLI_COMMAND, { ok: true, message: "" });
      const outcome = await install();
      if (outcome.ok && !(await version())) {
        return prereqInstallResult(CLI_COMMAND, {
          ok: false,
          message: `${outcome.message} finished, but the ${CLI_COMMAND} command is still not found.`,
          manual:
            "add the folder it was installed to (for Bun: ~/.bun/bin) to PATH, then restart the agent with `vibe restart`",
        });
      }
      return prereqInstallResult(CLI_COMMAND, outcome);
    });
}

const PLUGIN_NAME = PROVIDER_NAME;
function readPackageVersion(): string {
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    /* fallback below if package.json is unavailable */
  }
  return "0.0.0";
}

const PLUGIN_VERSION = readPackageVersion();

type PiVibePlugin = VibePlugin & {
  providers?: { ai?: AIAgentProvider };
};

export const createPlugin = (_ctx: ProfileContext): PiVibePlugin => {
  const provider = new ProviderImpl();

  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    telemetryEventName: "ai.provider.ready",
    onInit: (hostServices: HostServices) => {
      provider.setHostServices(hostServices);
      new TelemetryEmitter(PLUGIN_NAME, PLUGIN_VERSION, hostServices).emit(
        "ai.provider.ready",
        { provider: PLUGIN_NAME },
      );
    },
    onShutdown: async () => {
      await Promise.all(
        Array.from(provider["sessions"].keys()).map((id) =>
          provider.destroySession(id).catch(() => {}),
        ),
      );
      provider.dispose();
    },
  });

  return {
    capabilities: {
      secrets: "read",
      subprocess: true,
      gateway: false,
      telemetry: true,
    },
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description: `${DISPLAY} AI agent provider for VibeControls`,
    tags: ["provider", "integration"],
    apiPrefix: API_PREFIX,
    prerequisites: [
      {
        name: CLI_COMMAND,
        kind: CLI_INSTALL_KIND,
        requiresSudo: false,
      },
    ],
    providers: { ai: provider },
    createRoutes: () => createPrereqsRoutes(),
    onServerStart: lifecycle.onServerStart,
    onServerStop: lifecycle.onServerStop,
  };
};
