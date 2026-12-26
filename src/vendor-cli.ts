/**
 * Vendor CLI discovery and installation for AI provider plugins (BOFF-33913).
 *
 * The provider plugins used to resolve their CLI once at load time and to
 * install it with a single hard-coded `npm install -g`. That failed in the
 * end-to-end tests on clean machines:
 * - a CLI installed by the plugin was still "missing" until a restart,
 *   because the bin folder (for example `~/.bun/bin`) was not on the agent's
 *   PATH snapshot;
 * - `npm install -g` into `/usr/local` failed with EACCES for normal users,
 *   and on Windows there was often no npm at all, which ended in an empty
 *   error list;
 * - npm 11 and Bun skip install scripts of global packages unless they are
 *   trusted, so CLIs that download their binary in `postinstall` were left
 *   without one.
 * - CLIs published as Node.js scripts (`#!/usr/bin/env node`) failed with
 *   "/usr/bin/env: 'node': No such file or directory" on Linux and macOS
 *   machines without Node.js, and some crashed on an old one, although the
 *   agent's own Bun runs them. `cliLaunch` runs such a script on Bun in that
 *   case. On Windows Bun's global shim already does this by itself.
 *
 * The plugins run inside the agent process, so nothing here may block its
 * event loop: every command runs through an async runner, and the result of
 * `<cli> --version` is cached per binary (keyed on the file's modification
 * time) so the provider list does not start a process per provider on every
 * open. Lookups take an injectable host so they can be tested without
 * touching the machine.
 */

import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";

export interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** True when the command was stopped because it ran past its time limit. */
  timedOut?: boolean;
}

/** How long a timed-out CLI gets to exit after SIGTERM before SIGKILL. */
export const KILL_GRACE_MS = 5_000;

/** Runs a command; may answer synchronously (tests) or asynchronously. */
export type Runner = (
  cmd: string[],
  opts?: { timeoutMs?: number; env?: Record<string, string | undefined> },
) => RunResult | Promise<RunResult>;

export interface VendorCliEnv {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  home: string;
  exists: (path: string) => boolean;
  run: Runner;
  /** Path of the running executable (the agent's Bun). */
  execPath: string;
  /**
   * Modification time of a file, or null when it cannot be read. When set,
   * `cliVersion` caches its answer per binary until the file changes.
   */
  mtimeMs?: (path: string) => number | null;
  /** Text of a small config file, or null when it is missing or unreadable. */
  readText?: (path: string) => string | null;
  /** The first bytes of a file (its `#!` line), or null when unreadable. */
  readHead?: (path: string) => string | null;
  /** The file a symlink points at, or the path itself. */
  realPath?: (path: string) => string;
}

/** How long output may keep flowing after the process itself has exited. */
const DRAIN_GRACE_MS = 1_000;

/**
 * Read a stream to the end, or until `stop` resolves. A child that leaves a
 * grandchild holding the pipe (a shell wrapper, an npm shim) would otherwise
 * keep the reader waiting after the process was stopped.
 */
async function collect(
  stream: ReadableStream<Uint8Array>,
  stop: Promise<void>,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  void stop.then(() => reader.cancel().catch(() => undefined));
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    // The stream was cancelled or broke: keep what was read.
  }
  return text + decoder.decode();
}

interface SpawnedRun extends RunResult {
  timedOut: boolean;
}

/**
 * Spawn a command with stdin closed and collect its output without blocking
 * the event loop. A command that outlives `timeoutMs` gets SIGTERM, then
 * SIGKILL after `KILL_GRACE_MS`. Throws only when it cannot be started.
 */
async function spawnAndCollect(
  cmd: string[],
  opts: {
    cwd?: string;
    timeoutMs: number;
    env?: Record<string, string | undefined>;
  },
): Promise<SpawnedRun> {
  const proc = Bun.spawn(cmd, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.env ? { env: opts.env } : {}),
  });
  let timedOut = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGTERM");
    // A CLI that ignores SIGTERM would otherwise keep the caller waiting.
    killTimer = setTimeout(() => proc.kill("SIGKILL"), KILL_GRACE_MS);
  }, opts.timeoutMs);
  const drained = proc.exited.then(
    () =>
      new Promise<void>((resolve) => {
        drainTimer = setTimeout(resolve, DRAIN_GRACE_MS);
      }),
  );
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      collect(proc.stdout as ReadableStream<Uint8Array>, drained),
      collect(proc.stderr as ReadableStream<Uint8Array>, drained),
      proc.exited,
    ]);
    // A run that finished cleanly as the timer fired is not a timeout.
    return { exitCode, stdout, stderr, timedOut: timedOut && exitCode !== 0 };
  } finally {
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    if (drainTimer) clearTimeout(drainTimer);
  }
}

/** Run a command without blocking the event loop (5 s unless told). */
export const defaultRunner: Runner = async (cmd, opts = {}) => {
  try {
    const { exitCode, stdout, stderr, timedOut } = await spawnAndCollect(cmd, {
      timeoutMs: opts.timeoutMs ?? 5000,
      ...(opts.env ? { env: opts.env } : {}),
    });
    return { exitCode, stdout, stderr, ...(timedOut ? { timedOut } : {}) };
  } catch (err) {
    return {
      exitCode: null,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
};

function fileMtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Enough bytes for any `#!` line, without reading a large bundle. */
const HEAD_BYTES = 256;

function readFileHead(path: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = readSync(fd, buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function resolveRealPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function hostEnv(): VendorCliEnv {
  return {
    platform: process.platform,
    env: process.env,
    // HOME first: Bun's os.homedir() reads the passwd entry, so an agent
    // started with a different HOME would look in the wrong place.
    home: process.env.HOME || process.env.USERPROFILE || homedir(),
    exists: existsSync,
    run: defaultRunner,
    execPath: process.execPath,
    mtimeMs: fileMtimeMs,
    readText: readTextFile,
    readHead: readFileHead,
    realPath: resolveRealPath,
  };
}

/**
 * Folders global CLIs are installed into that are often missing from the
 * agent's PATH: Bun's global bin, npm's per-user prefix, pipx/uv/Claude's
 * `~/.local/bin`, and on Windows npm's `%APPDATA%\npm`.
 */
export function extraBinDirs(host: VendorCliEnv): string[] {
  const dirs: string[] = [];
  const bunInstall = host.env.BUN_INSTALL;
  dirs.push(join(bunInstall || join(host.home, ".bun"), "bin"));
  dirs.push(join(host.home, ".local", "bin"));
  dirs.push(join(host.home, ".npm-global", "bin"));
  if (host.platform === "win32") {
    if (host.env.APPDATA) dirs.push(join(host.env.APPDATA, "npm"));
    if (host.env.LOCALAPPDATA)
      dirs.push(join(host.env.LOCALAPPDATA, "Programs", "bin"));
  } else {
    dirs.push("/usr/local/bin", "/opt/homebrew/bin");
  }
  return dirs;
}

function candidateNames(command: string, platform: NodeJS.Platform): string[] {
  if (platform !== "win32") return [command];
  return [`${command}.exe`, `${command}.cmd`, `${command}.bat`, command];
}

/**
 * Find a CLI by absolute path: the current PATH first (read now, not at
 * load time), then the extra bin folders. Null when it is not installed.
 */
export function resolveCli(
  command: string,
  host: VendorCliEnv = hostEnv(),
): string | null {
  const pathDirs = (host.env.PATH ?? host.env.Path ?? "")
    .split(host.platform === "win32" ? ";" : delimiter)
    .filter(Boolean);
  // Last: the per-tool cache that @vibecontrols/plugin-sdk/install
  // downloads release binaries into.
  const toolCache = join(host.home, ".boff", "vibecontrols", "tools", command);
  for (const dir of [...pathDirs, ...extraBinDirs(host), toolCache]) {
    for (const name of candidateNames(command, host.platform)) {
      const full = join(dir, name);
      if (host.exists(full)) return full;
    }
  }
  return null;
}

/** How long a failed version check is remembered before it is retried. */
export const FAILED_VERSION_TTL_MS = 15_000;

interface VersionCacheEntry {
  mtimeMs: number;
  at: number;
  value: Promise<string | null>;
}

const versionCache = new Map<string, VersionCacheEntry>();

/** Forget cached version checks (after an install, and in tests). */
export function clearVersionCache(): void {
  versionCache.clear();
}

/**
 * Time limit for the second try of a version check that timed out. The first
 * start of a CLI can be slow: Windows Defender scans a new binary, and the
 * agent checks every provider at once when it starts (BOFF-33913).
 */
export const VERSION_RETRY_TIMEOUT_MS = 30_000;

async function runVersion(
  launch: string[],
  args: string[],
  host: VendorCliEnv,
  timeoutMs: number,
): Promise<string | null> {
  let res = await host.run([...launch, ...args], { timeoutMs });
  if (res.timedOut && timeoutMs < VERSION_RETRY_TIMEOUT_MS) {
    res = await host.run([...launch, ...args], {
      timeoutMs: VERSION_RETRY_TIMEOUT_MS,
    });
  }
  if (res.exitCode !== 0) return null;
  const line = (res.stdout.trim() || res.stderr.trim()).split("\n")[0] ?? "";
  return line.trim() || "installed";
}

/**
 * First line of `<cli> --version`, or null when it cannot run. A working
 * answer is cached until the binary changes; a failure for
 * `FAILED_VERSION_TTL_MS`. Concurrent callers share one run.
 */
export async function cliVersion(
  command: string,
  host: VendorCliEnv = hostEnv(),
  args: string[] = ["--version"],
  timeoutMs = 8000,
): Promise<string | null> {
  const bin = resolveCli(command, host);
  if (!bin) return null;
  return commandVersion([bin], host, args, timeoutMs);
}

/**
 * Like `cliVersion`, for a launch command from `cliLaunch` (for example
 * `[bun, script]`). The cache follows the last part, the file that runs.
 */
export async function commandVersion(
  launch: string[],
  host: VendorCliEnv = hostEnv(),
  args: string[] = ["--version"],
  timeoutMs = 8000,
): Promise<string | null> {
  const file = launch[launch.length - 1];
  if (!file) return null;
  const mtimeMs = host.mtimeMs?.(file) ?? null;
  if (mtimeMs === null) return runVersion(launch, args, host, timeoutMs);
  const key = `${launch.join("\u0000")}\u0000\u0000${args.join("\u0000")}`;
  const cached = versionCache.get(key);
  if (cached && cached.mtimeMs === mtimeMs) {
    const value = await cached.value;
    if (value !== null || Date.now() - cached.at < FAILED_VERSION_TTL_MS)
      return value;
  }
  const entry: VersionCacheEntry = {
    mtimeMs,
    at: Date.now(),
    value: runVersion(launch, args, host, timeoutMs),
  };
  versionCache.set(key, entry);
  return entry.value;
}

/** Major version of the Node.js on PATH, or null when there is none. */
export async function nodeMajor(
  host: VendorCliEnv = hostEnv(),
): Promise<number | null> {
  const version = await cliVersion("node", host);
  const m = /v?(\d+)\./.exec(version ?? "");
  return m ? Number(m[1]) : null;
}

/** `[major, minor]` of the Node.js on PATH, or null when there is none. */
export async function nodeVersion(
  host: VendorCliEnv = hostEnv(),
): Promise<[number, number] | null> {
  const m = /v?(\d+)\.(\d+)/.exec((await cliVersion("node", host)) ?? "");
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** The agent's Bun: `bun` on PATH, else the running executable if it is Bun. */
export function bunBinary(host: VendorCliEnv = hostEnv()): string | null {
  return (
    resolveCli("bun", host) ??
    (/^bun(\.exe)?$/i.test(basename(host.execPath)) ? host.execPath : null)
  );
}

/**
 * The script behind a CLI when it is a Node.js script (`#!` line that runs
 * `node`), following the symlink Bun and npm put in their bin folder.
 */
export function nodeScriptOf(
  bin: string,
  host: VendorCliEnv = hostEnv(),
): string | null {
  const real = host.realPath ? host.realPath(bin) : bin;
  const head = host.readHead?.(real) ?? null;
  const firstLine = head?.split("\n")[0] ?? "";
  return /^#!.*\bnode(\s|$)/.test(firstLine) ? real : null;
}

export interface CliLaunch {
  /** The command to run, before the CLI's own arguments. */
  argv: string[];
  /** True when a Node.js script runs on the agent's Bun. */
  viaBun: boolean;
}

/**
 * How to run an installed CLI, or null when it is not installed. A CLI that
 * is a Node.js script runs on the agent's Bun when Node.js is missing or
 * older than `minNode` (`[major, minor]`), on Linux and macOS. On Windows the
 * shim Bun installs does that already, so the CLI runs as it is.
 */
export async function cliLaunch(
  command: string,
  host: VendorCliEnv = hostEnv(),
  options: { minNode?: [number, number] } = {},
): Promise<CliLaunch | null> {
  const bin = resolveCli(command, host);
  if (!bin) return null;
  const direct = { argv: [bin], viaBun: false };
  if (host.platform === "win32") return direct;
  const script = nodeScriptOf(bin, host);
  if (!script) return direct;
  const node = await nodeVersion(host);
  const [minMajor, minMinor] = options.minNode ?? [0, 0];
  const nodeOk =
    node !== null &&
    (node[0] > minMajor || (node[0] === minMajor && node[1] >= minMinor));
  if (nodeOk) return direct;
  const bun = bunBinary(host);
  return bun ? { argv: [bun, script], viaBun: true } : direct;
}

/** Parse the first `major.minor.patch` in a version string. */
export function parseVersion(
  text: string | null | undefined,
): [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text ?? "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** `1.2.1` out of "crush version v1.2.1", else the text as it is. */
export function shortVersion(text: string): string {
  const v = parseVersion(text);
  return v ? v.join(".") : text;
}

export interface InstallOutcome {
  ok: boolean;
  /** The command that worked, or the reason nothing did. */
  message: string;
  /** What the user can run by hand when `ok` is false. */
  manual: string;
}

function lastLines(text: string, count = 4): string {
  return text.trim().split("\n").slice(-count).join("\n").trim();
}

/**
 * Install a global npm package that provides a CLI. Bun comes first because
 * the agent always has it (it runs on Bun) and it installs into the user's
 * `~/.bun/bin` without sudo; npm is the fallback. Packages that fetch their
 * binary in an install script are trusted explicitly (`trust`).
 */
export async function installNpmCli(
  pkg: string,
  options: { trust?: string[]; host?: VendorCliEnv; timeoutMs?: number } = {},
): Promise<InstallOutcome> {
  const host = options.host ?? hostEnv();
  const trust = options.trust ?? [];
  const timeoutMs = options.timeoutMs ?? 240_000;
  const manual = `bun add -g ${trust.length ? "--trust " : ""}${pkg}   (or: npm install -g ${pkg})`;
  const failures: string[] = [];

  // The agent runs on Bun: use it when no `bun` is on PATH.
  const bun = bunBinary(host);
  if (bun) {
    const cmd = [bun, "add", "-g", ...(trust.length ? ["--trust"] : []), pkg];
    const res = await host.run(cmd, { timeoutMs });
    if (res.exitCode === 0) {
      clearVersionCache();
      return { ok: true, message: cmd.join(" "), manual };
    }
    failures.push(
      `bun: ${lastLines(res.stderr || res.stdout) || `exit ${res.exitCode}`}`,
    );
  }

  const npm = resolveCli("npm", host);
  if (npm) {
    const allow = trust.length ? [`--allow-scripts=${trust.join(",")}`] : [];
    const cmd = [npm, "install", "-g", ...allow, pkg];
    const res = await host.run(cmd, { timeoutMs });
    if (res.exitCode === 0) {
      clearVersionCache();
      return { ok: true, message: cmd.join(" "), manual };
    }
    const out = res.stderr || res.stdout;
    if (/EACCES|permission denied/i.test(out) && host.platform !== "win32") {
      // The global prefix is root-owned: install into the user's prefix.
      const prefix = join(host.home, ".npm-global");
      const userCmd = [npm, "install", "-g", "--prefix", prefix, ...allow, pkg];
      const retry = await host.run(userCmd, { timeoutMs });
      if (retry.exitCode === 0) {
        clearVersionCache();
        return { ok: true, message: userCmd.join(" "), manual };
      }
      failures.push(
        `npm: ${lastLines(retry.stderr || retry.stdout) || `exit ${retry.exitCode}`}`,
      );
    } else {
      failures.push(`npm: ${lastLines(out) || `exit ${res.exitCode}`}`);
    }
  }

  if (!bun && !npm) {
    return {
      ok: false,
      message: `Neither bun nor npm was found on this machine, so ${pkg} cannot be installed automatically. Install Bun (https://bun.sh) or Node.js, then try again.`,
      manual,
    };
  }
  return {
    ok: false,
    message: `Installing ${pkg} failed. ${failures.join(" | ")}`,
    manual,
  };
}

/** Prereq-route payloads in the shape the agent's prereqs runner reads. */
export function prereqInstallResult(
  name: string,
  outcome: { ok: boolean; message: string; manual?: string },
) {
  if (outcome.ok) {
    return { ok: true, installed: [name], pendingSudo: [], errors: [] };
  }
  return {
    ok: false,
    installed: [],
    pendingSudo: [],
    errors: [
      {
        name,
        message: outcome.manual
          ? `${outcome.message} To install it yourself: ${outcome.manual}`
          : outcome.message,
      },
    ],
  };
}

export interface CliPromptResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Run a one-shot CLI prompt. Stdin is closed, so a CLI that stops to ask a
 * question (sign-in, "open the browser?") gets end-of-input instead of
 * waiting until the timeout; a run that still hangs is stopped and reported.
 */
export async function runCliPrompt(
  cmd: string[],
  opts: {
    cwd?: string;
    timeoutMs?: number;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<CliPromptResult> {
  try {
    return await spawnAndCollect(cmd, {
      timeoutMs: opts.timeoutMs ?? 300_000,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.env ? { env: opts.env } : {}),
    });
  } catch (err) {
    return {
      exitCode: null,
      stdout: "",
      stderr: `${cmd[0] ?? "The CLI"} could not be started (${err instanceof Error ? err.message : String(err)}); it is not installed or not on PATH.`,
      timedOut: false,
    };
  }
}

export interface CliErrorHint {
  /** Matched against the CLI's output. */
  match: RegExp;
  /** What the user should do. */
  nextStep: string;
}

/** Strip colour codes so error text reads cleanly in the app. */
const ANSI_PATTERN = new RegExp(
  // CSI sequences (colours, cursor moves) and two-byte escapes such as
  // ESC 7 / ESC 8 (save and restore the cursor).
  `${String.fromCharCode(27)}(?:\\[[0-9;?]*[ -/]*[@-~]|[0-_])`,
  "g",
);
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/**
 * The error for a failed CLI run: the CLI's own last lines plus the next
 * step when the output matches a known cause (not signed in, no provider
 * configured, ...). Sign-in failures used to come back as model output with
 * exit code 1; now they are errors (BOFF-33913).
 */
export function cliFailureMessage(
  display: string,
  result: CliPromptResult,
  hints: CliErrorHint[] = [],
  timeoutMs = 300_000,
): string {
  const output = stripAnsi(`${result.stderr}\n${result.stdout}`).trim();
  const tail = output.split("\n").filter(Boolean).slice(-6).join("\n");
  const hint = hints.find((h) => h.match.test(output));
  const head = result.timedOut
    ? `${display} did not finish within ${Math.round(timeoutMs / 1000)} s and was stopped.`
    : result.exitCode === null
      ? `${display} could not be run.`
      : `${display} exited with code ${result.exitCode}.`;
  return [head, tail, hint ? `Next step: ${hint.nextStep}` : ""]
    .filter(Boolean)
    .join("\n");
}
