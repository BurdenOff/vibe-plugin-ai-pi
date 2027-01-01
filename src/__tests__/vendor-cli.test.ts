import { afterAll, describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bunBinary,
  clearVersionCache,
  cliFailureMessage,
  cliLaunch,
  cliLaunchSync,
  cliVersion,
  commandVersion,
  defaultRunner,
  extraBinDirs,
  FAILED_VERSION_TTL_MS,
  hostEnv,
  installNpmCli,
  isExecutableRegularFile,
  nodeMajor,
  nodeScriptOf,
  nodeVersion,
  parseVersion,
  prereqInstallResult,
  resolveCli,
  resolveOnPath,
  runCliPrompt,
  shortVersion,
  stripAnsi,
  type RunResult,
  VERSION_RETRY_TIMEOUT_MS,
  type VendorCliEnv,
} from "../vendor-cli.js";

function fakeHost(
  files: string[],
  run: (cmd: string[]) => RunResult = () => ({
    exitCode: 0,
    stdout: "",
    stderr: "",
  }),
  overrides: Partial<VendorCliEnv> = {},
): VendorCliEnv & { calls: string[][] } {
  const calls: string[][] = [];
  const set = new Set(files);
  return {
    platform: "linux",
    env: { PATH: "/usr/bin" },
    home: "/home/u",
    exists: (p) => set.has(p),
    execPath: "/opt/agent/vibe",
    ...overrides,
    run: (cmd) => {
      calls.push(cmd);
      return run(cmd);
    },
    runSync: (cmd) => {
      calls.push(cmd);
      return run(cmd);
    },
    calls,
  };
}

describe("resolveCli", () => {
  it("finds a CLI on PATH, then in the extra bin folders", () => {
    expect(resolveCli("gh", fakeHost(["/usr/bin/gh"]))).toBe("/usr/bin/gh");
    expect(resolveCli("amp", fakeHost(["/home/u/.bun/bin/amp"]))).toBe(
      "/home/u/.bun/bin/amp",
    );
    expect(resolveCli("amp", fakeHost([]))).toBeNull();
    expect(
      resolveCli(
        "goose",
        fakeHost([
          join("/home/u", ".boff", "vibecontrols", "tools", "goose", "goose"),
        ]),
      ),
    ).toBe(join("/home/u", ".boff", "vibecontrols", "tools", "goose", "goose"));
  });

  it("uses BUN_INSTALL and Windows extensions and folders", () => {
    const win = fakeHost(
      [join("C:/Users/u/AppData/Roaming", "npm", "amp.cmd")],
      undefined,
      {
        platform: "win32",
        env: {
          Path: "C:/Windows",
          APPDATA: "C:/Users/u/AppData/Roaming",
          LOCALAPPDATA: "C:/L",
        },
      },
    );
    expect(resolveCli("amp", win)).toBe(
      join("C:/Users/u/AppData/Roaming", "npm", "amp.cmd"),
    );
    expect(extraBinDirs(win)).toContain(join("C:/L", "Programs", "bin"));
    const custom = fakeHost([], undefined, {
      env: { PATH: "", BUN_INSTALL: "/b" },
    });
    expect(extraBinDirs(custom)[0]).toBe(join("/b", "bin"));
    expect(extraBinDirs(custom)).toContain("/opt/homebrew/bin");
  });
});

describe("cliVersion / nodeMajor / parseVersion", () => {
  it("returns the first output line, or null when missing or failing", async () => {
    const host = fakeHost(["/usr/bin/tool"], () => ({
      exitCode: 0,
      stdout: "tool 1.2.3\nextra",
      stderr: "",
    }));
    expect(await cliVersion("tool", host)).toBe("tool 1.2.3");
    expect(await cliVersion("missing", host)).toBeNull();
    const failing = fakeHost(["/usr/bin/tool"], () => ({
      exitCode: 1,
      stdout: "",
      stderr: "x",
    }));
    expect(await cliVersion("tool", failing)).toBeNull();
    const silent = fakeHost(["/usr/bin/tool"], () => ({
      exitCode: 0,
      stdout: "",
      stderr: "",
    }));
    expect(await cliVersion("tool", silent)).toBe("installed");
  });

  it("reads the Node major version", async () => {
    const host = fakeHost(["/usr/bin/node"], () => ({
      exitCode: 0,
      stdout: "v18.19.1\n",
      stderr: "",
    }));
    expect(await nodeMajor(host)).toBe(18);
    expect(await nodeMajor(fakeHost([]))).toBeNull();
  });

  it("parses versions", () => {
    expect(parseVersion("opencode v1.19.6")).toEqual([1, 19, 6]);
    expect(parseVersion("none")).toBeNull();
    expect(parseVersion(null)).toBeNull();
  });
});

describe("installNpmCli", () => {
  it("installs with bun first and trusts install scripts when asked", async () => {
    const host = fakeHost(["/usr/bin/bun", "/usr/bin/npm"]);
    const out = await installNpmCli("@ampcode/cli", {
      trust: ["@ampcode/cli"],
      host,
    });
    expect(out.ok).toBe(true);
    expect(host.calls[0]).toEqual([
      "/usr/bin/bun",
      "add",
      "-g",
      "--trust",
      "@ampcode/cli",
    ]);
  });

  it("uses the agent's own Bun when bun is not on PATH", async () => {
    const host = fakeHost([], undefined, { execPath: "/opt/bun/bun" });
    expect((await installNpmCli("x", { host })).ok).toBe(true);
    expect(host.calls[0]?.[0]).toBe("/opt/bun/bun");
  });

  it("falls back to npm with allowed scripts, then to a user prefix on EACCES", async () => {
    const host = fakeHost(["/usr/bin/bun", "/usr/bin/npm"], (cmd) => {
      if (cmd[0] === "/usr/bin/bun")
        return { exitCode: 1, stdout: "", stderr: "bun broke" };
      if (cmd.includes("--prefix"))
        return { exitCode: 0, stdout: "", stderr: "" };
      return { exitCode: 243, stdout: "", stderr: "npm error code EACCES" };
    });
    const out = await installNpmCli("opencode-ai", {
      trust: ["opencode-ai"],
      host,
    });
    expect(out.ok).toBe(true);
    expect(host.calls[1]).toEqual([
      "/usr/bin/npm",
      "install",
      "-g",
      "--allow-scripts=opencode-ai",
      "opencode-ai",
    ]);
    expect(host.calls[2]).toContain("--prefix");
    expect(out.message).toContain("/home/u/.npm-global");
  });

  it("reports every failure and the manual command", async () => {
    const host = fakeHost(["/usr/bin/bun", "/usr/bin/npm"], (cmd) =>
      cmd.includes("--prefix")
        ? { exitCode: 1, stdout: "", stderr: "still no" }
        : cmd[0] === "/usr/bin/npm"
          ? { exitCode: 1, stdout: "E404 not found", stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "" },
    );
    const out = await installNpmCli("pkg", { host });
    expect(out.ok).toBe(false);
    expect(out.message).toContain("bun: exit 1");
    expect(out.message).toContain("npm: E404 not found");
    expect(out.manual).toContain("npm install -g pkg");

    const eacces = fakeHost(["/usr/bin/npm"], (cmd) =>
      cmd.includes("--prefix")
        ? { exitCode: 1, stdout: "", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "EACCES" },
    );
    expect((await installNpmCli("pkg", { host: eacces })).message).toContain(
      "npm: exit 1",
    );
  });

  it("says what to install when neither bun nor npm exists", async () => {
    const out = await installNpmCli("pkg", { host: fakeHost([]) });
    expect(out.ok).toBe(false);
    expect(out.message).toContain("Neither bun nor npm");
  });
});

describe("cliVersion cache", () => {
  it("caches a working answer per binary until the file changes", async () => {
    clearVersionCache();
    let mtime = 1;
    let runs = 0;
    const host = fakeHost(
      ["/usr/bin/tool"],
      () => {
        runs += 1;
        return { exitCode: 0, stdout: `tool ${runs}.0.0`, stderr: "" };
      },
      { mtimeMs: () => mtime },
    );
    const [a, b] = await Promise.all([
      cliVersion("tool", host),
      cliVersion("tool", host),
    ]);
    expect(a).toBe("tool 1.0.0");
    expect(b).toBe("tool 1.0.0");
    expect(await cliVersion("tool", host)).toBe("tool 1.0.0");
    expect(runs).toBe(1);
    mtime = 2;
    expect(await cliVersion("tool", host)).toBe("tool 2.0.0");
    expect(runs).toBe(2);
    clearVersionCache();
  });

  it("retries a failed check only after the failure TTL", async () => {
    clearVersionCache();
    let runs = 0;
    const host = fakeHost(
      ["/usr/bin/tool"],
      () => {
        runs += 1;
        return { exitCode: 1, stdout: "", stderr: "broken" };
      },
      { mtimeMs: () => 5 },
    );
    expect(await cliVersion("tool", host)).toBeNull();
    expect(await cliVersion("tool", host)).toBeNull();
    expect(runs).toBe(1);
    const realNow = Date.now;
    Date.now = () => realNow() + FAILED_VERSION_TTL_MS + 1;
    try {
      expect(await cliVersion("tool", host)).toBeNull();
      expect(runs).toBe(2);
    } finally {
      Date.now = realNow;
      clearVersionCache();
    }
  });

  it("does not block the event loop while a command runs", async () => {
    let ticks = 0;
    const interval = setInterval(() => {
      ticks += 1;
    }, 10);
    try {
      const res = await defaultRunner(["sh", "-c", "sleep 0.3"], {
        timeoutMs: 5000,
      });
      expect(res.exitCode).toBe(0);
      expect(ticks).toBeGreaterThan(5);
    } finally {
      clearInterval(interval);
    }
  });

  it("stops a command whose child keeps the pipe open", async () => {
    const started = Date.now();
    const res = await defaultRunner(["sh", "-c", "sleep 30"], {
      timeoutMs: 100,
    });
    expect(res.exitCode).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe("prereqInstallResult", () => {
  it("maps outcomes to the prereq protocol", () => {
    expect(prereqInstallResult("x", { ok: true, message: "" })).toEqual({
      ok: true,
      installed: ["x"],
      pendingSudo: [],
      errors: [],
    });
    const bad = prereqInstallResult("x", {
      ok: false,
      message: "No.",
      manual: "do it",
    });
    expect(bad.errors[0]?.message).toBe("No. To install it yourself: do it");
    expect(
      prereqInstallResult("x", { ok: false, message: "No." }).errors[0]
        ?.message,
    ).toBe("No.");
  });
});

describe("host defaults", () => {
  it("runs real commands and reports spawn failures", async () => {
    const host = hostEnv();
    expect(host.run).toBe(defaultRunner);
    expect(host.readText?.("/nonexistent/definitely-not-33913")).toBeNull();
    expect(host.readText?.(import.meta.path)).toContain("host defaults");
    expect(host.mtimeMs?.("/nonexistent/definitely-not-33913")).toBeNull();
    expect(host.mtimeMs?.(import.meta.path)).toBeGreaterThan(0);
    expect((await defaultRunner(["bun", "--version"])).exitCode).toBe(0);
    const missing = await defaultRunner(["definitely-not-a-binary-33913"]);
    expect(missing.exitCode).toBeNull();
    expect(missing.stderr.length).toBeGreaterThan(0);
  });
});

describe("runCliPrompt / cliFailureMessage / stripAnsi", () => {
  it("captures output and exit code with stdin closed", async () => {
    const res = await runCliPrompt([
      "bun",
      "-e",
      "process.stdout.write('hi'); process.stderr.write('warn'); process.exit(3)",
    ]);
    expect(res).toEqual({
      exitCode: 3,
      stdout: "hi",
      stderr: "warn",
      timedOut: false,
    });
    const eof = await runCliPrompt([
      "bun",
      "-e",
      "for await (const c of process.stdin) {} console.log('eof')",
    ]);
    expect(eof.stdout.trim()).toBe("eof");
  });

  it("kills a CLI that ignores SIGTERM", async () => {
    const started = Date.now();
    const res = await runCliPrompt(
      ["sh", "-c", "trap '' TERM; while :; do sleep 0.1; done"],
      { timeoutMs: 200 },
    );
    expect(res.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 15_000);

  it("reports a CLI that cannot start", async () => {
    const res = await runCliPrompt(["/nonexistent/definitely-not-33913"]);
    expect(res.exitCode).toBeNull();
    expect(res.stderr).toContain("could not be started");
    expect(cliFailureMessage("X", res)).toStartWith("X could not be run.");
  });

  it("stops a run that hangs", async () => {
    const res = await runCliPrompt(
      ["bun", "-e", "setTimeout(() => {}, 60000)"],
      { timeoutMs: 200 },
    );
    expect(res.timedOut).toBe(true);
    expect(cliFailureMessage("Tool", res, [], 200)).toContain(
      "did not finish within 0 s",
    );
  });

  it("names the cause and the next step", () => {
    const msg = cliFailureMessage(
      "Goose",
      {
        exitCode: 1,
        stdout: "",
        stderr:
          "\u001b[31mError:\u001b[0m No provider configured. Run 'goose configure' first",
        timedOut: false,
      },
      [
        {
          match: /No provider configured/i,
          nextStep: "Run `goose configure`.",
        },
      ],
    );
    expect(msg).toContain("Goose exited with code 1.");
    expect(msg).toContain("Error: No provider configured");
    expect(msg).not.toContain("\u001b[");
    expect(msg).toContain("Next step: Run `goose configure`.");
    expect(
      cliFailureMessage("X", {
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
      }),
    ).toBe("X could not be run.");
    expect(stripAnsi("\u001b[1mA\u001b[0m")).toBe("A");
    expect(stripAnsi("\u001b7\u001b[1A\u001b[0GB\u001b8\u001b[?25h")).toBe("B");
  });
});

describe("cliLaunch: Node.js scripts on the agent's Bun", () => {
  const SCRIPT = "/home/u/.bun/install/global/node_modules/x/cli.js";
  const BIN = "/home/u/.bun/bin/x";
  const BUN = "/home/u/.bun/bin/bun";
  function scriptHost(
    node: string | null,
    overrides: Partial<VendorCliEnv> = {},
    shebang = "#!/usr/bin/env node\n",
  ) {
    return fakeHost(
      [BIN, BUN, ...(node ? ["/usr/bin/node"] : [])],
      (cmd) =>
        cmd[0] === "/usr/bin/node"
          ? { exitCode: 0, stdout: `${node}\n`, stderr: "" }
          : { exitCode: 0, stdout: "x 1.2.3\n", stderr: "" },
      {
        realPath: (p) => (p === BIN ? SCRIPT : p),
        readHead: (p) => (p === SCRIPT ? `${shebang}console.log(1)` : null),
        ...overrides,
      },
    );
  }

  it("runs the script on Bun when Node.js is missing", async () => {
    const launch = await cliLaunch("x", scriptHost(null));
    expect(launch).toEqual({ argv: [BUN, SCRIPT], viaBun: true });
  });

  it("runs the script on Bun when Node.js is older than needed", async () => {
    expect(
      (await cliLaunch("x", scriptHost("v18.19.1"), { minNode: [20, 0] }))
        ?.viaBun,
    ).toBe(true);
    expect(
      (await cliLaunch("x", scriptHost("v22.12.0"), { minNode: [22, 19] }))
        ?.viaBun,
    ).toBe(true);
  });

  it("runs the CLI as it is when Node.js is new enough", async () => {
    expect(
      await cliLaunch("x", scriptHost("v22.19.0"), { minNode: [22, 19] }),
    ).toEqual({ argv: [BIN], viaBun: false });
    expect(
      await cliLaunch("x", scriptHost("v24.1.0"), { minNode: [22, 19] }),
    ).toEqual({ argv: [BIN], viaBun: false });
  });

  it("runs native binaries, Windows shims and Bun-less hosts as they are", async () => {
    expect(
      await cliLaunch("x", scriptHost(null, {}, "\u007fELF\u0002\u0001")),
    ).toEqual({ argv: [BIN], viaBun: false });
    const winShim = `${BIN}.cmd`;
    expect(
      await cliLaunch(
        "x",
        fakeHost([winShim, BUN], undefined, {
          platform: "win32",
          realPath: () => SCRIPT,
          readHead: () => "#!/usr/bin/env node\n",
        }),
      ),
    ).toEqual({ argv: [winShim], viaBun: false });
    const noBun = fakeHost([BIN], undefined, {
      realPath: () => SCRIPT,
      readHead: () => "#!/usr/bin/env node\n",
    });
    expect(await cliLaunch("x", noBun)).toEqual({ argv: [BIN], viaBun: false });
    expect(await cliLaunch("missing", scriptHost(null))).toBeNull();
  });

  it("uses the agent's own Bun when bun is not on PATH", () => {
    expect(bunBinary(fakeHost([], undefined, { execPath: "/opt/bun" }))).toBe(
      "/opt/bun",
    );
    expect(bunBinary(fakeHost([]))).toBeNull();
  });

  it("detects node shebangs only", () => {
    const h = (head: string) =>
      fakeHost([], undefined, { readHead: () => head });
    expect(nodeScriptOf("/b/x", h("#!/usr/bin/env node\n"))).toBe("/b/x");
    expect(nodeScriptOf("/b/x", h("#!/usr/local/bin/node --flag\n"))).toBe(
      "/b/x",
    );
    expect(nodeScriptOf("/b/x", h("#!/bin/sh\nnode x.js\n"))).toBeNull();
    expect(nodeScriptOf("/b/x", h("#!/usr/bin/env nodemon\n"))).toBeNull();
    expect(nodeScriptOf("/b/x", fakeHost([]))).toBeNull();
  });

  it("reads Node.js versions and short CLI versions", async () => {
    expect(await nodeVersion(scriptHost("v22.19.0"))).toEqual([22, 19]);
    expect(await nodeVersion(scriptHost(null))).toBeNull();
    expect(shortVersion("crush version v1.2.1")).toBe("1.2.1");
    expect(shortVersion("GitHub Copilot CLI 1.0.129.")).toBe("1.0.129");
    expect(shortVersion("dev build")).toBe("dev build");
  });

  it("checks the version through the launch command", async () => {
    const h = scriptHost(null);
    expect(await commandVersion([BUN, SCRIPT], h)).toBe("x 1.2.3");
    expect(h.calls).toContainEqual([BUN, SCRIPT, "--version"]);
    expect(await commandVersion([], h)).toBeNull();
  });
});

describe("hostEnv file helpers", () => {
  const dir = mkdtempSync(join(tmpdir(), "vendor-cli-head-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("follows bin symlinks and reads only the #! line", () => {
    const script = join(dir, "cli.js");
    writeFileSync(script, `#!/usr/bin/env node\n${"x".repeat(10_000)}`);
    const link = join(dir, "cli");
    symlinkSync(script, link);
    const host = hostEnv();
    expect(nodeScriptOf(link, host)).toBe(host.realPath?.(script) ?? script);
    expect((host.readHead?.(script) ?? "").length).toBeLessThanOrEqual(256);
    expect(host.readHead?.(join(dir, "missing"))).toBeNull();
    expect(host.realPath?.(join(dir, "missing"))).toBe(join(dir, "missing"));
  });
});

describe("version check retry after a timeout (BOFF-33913)", () => {
  function slowHost(results: RunResult[]) {
    const timeouts: (number | undefined)[] = [];
    const host: VendorCliEnv = {
      platform: "win32",
      env: { PATH: "C:\\bin" },
      home: "C:\\Users\\u",
      exists: (p) => p === join("C:\\bin", "slowtool.exe"),
      execPath: "C:\\agent\\bun.exe",
      run: (_cmd, opts) => {
        timeouts.push(opts?.timeoutMs);
        return (
          results.shift() ?? { exitCode: 1, stdout: "", stderr: "no more" }
        );
      },
    };
    return { host, timeouts };
  }

  it("tries once more with a longer limit when the first start timed out", async () => {
    clearVersionCache();
    const { host, timeouts } = slowHost([
      { exitCode: null, stdout: "", stderr: "", timedOut: true },
      { exitCode: 0, stdout: "slowtool 2.0.0\n", stderr: "" },
    ]);
    expect(await cliVersion("slowtool", host)).toBe("slowtool 2.0.0");
    expect(timeouts).toEqual([8000, VERSION_RETRY_TIMEOUT_MS]);
  });

  it("does not retry a CLI that answered with an error", async () => {
    clearVersionCache();
    const { host, timeouts } = slowHost([
      { exitCode: 1, stdout: "", stderr: "broken" },
    ]);
    expect(await cliVersion("slowtool", host)).toBeNull();
    expect(timeouts).toEqual([8000]);
  });

  it("reports a timeout from the default runner", async () => {
    const res = await defaultRunner(
      [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
      { timeoutMs: 100 },
    );
    expect(res.timedOut).toBe(true);
    const quick = await defaultRunner([process.execPath, "-e", "0"], {
      timeoutMs: 10_000,
    });
    expect(quick.timedOut).toBeUndefined();
  });
});

describe("resolveCli only accepts runnable files (review of PR #9)", () => {
  const dir = mkdtempSync(join(tmpdir(), "vendor-cli-exec-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("skips a directory and a non-executable file earlier on PATH", () => {
    const a = join(dir, "a");
    const b = join(dir, "b");
    const c = join(dir, "c");
    mkdirSync(join(a, "codex"), { recursive: true });
    mkdirSync(b, { recursive: true });
    writeFileSync(join(b, "codex"), "not a program");
    chmodSync(join(b, "codex"), 0o644);
    mkdirSync(c, { recursive: true });
    writeFileSync(join(c, "codex"), "#!/bin/sh\necho ok\n");
    chmodSync(join(c, "codex"), 0o755);
    const h = {
      ...hostEnv(),
      platform: "linux" as const,
      env: { PATH: [a, b, c].join(":") },
      home: join(dir, "home"),
    };
    expect(resolveCli("codex", h)).toBe(join(c, "codex"));
    expect(isExecutableRegularFile(join(a, "codex"), "linux")).toBe(false);
    expect(isExecutableRegularFile(join(b, "codex"), "linux")).toBe(false);
    expect(isExecutableRegularFile(join(dir, "missing"), "linux")).toBe(false);
  });

  it("tries only PATHEXT names Bun can start on Windows, never a bare name", () => {
    const files = ["/w/codex", "/w/codex.ps1", "/w/codex.cmd"];
    const h = fakeHost(files, undefined, {
      platform: "win32",
      env: { Path: "/w", PATHEXT: ".COM;.EXE;.BAT;.CMD;.PS1" },
    });
    expect(resolveCli("codex", h)).toBe(join("/w", "codex.cmd"));
    expect(
      resolveCli(
        "codex",
        fakeHost(["/w/codex"], undefined, {
          platform: "win32",
          env: { Path: "/w" },
        }),
      ),
    ).toBeNull();
  });

  it("asks isExecutableFile when the host has one", () => {
    const h = fakeHost(
      ["/usr/bin/codex", "/home/u/.bun/bin/codex"],
      undefined,
      {
        isExecutableFile: (p) => p === "/home/u/.bun/bin/codex",
      },
    );
    expect(resolveCli("codex", h)).toBe("/home/u/.bun/bin/codex");
  });

  it("resolveOnPath looks at PATH only", () => {
    const h = fakeHost(["/opt/homebrew/bin/node"], undefined, {
      env: { PATH: "/usr/bin:/bin" },
    });
    expect(resolveOnPath("node", h)).toBeNull();
    expect(resolveCli("node", h)).toBe("/opt/homebrew/bin/node");
  });
});

describe("Node.js outside PATH (review of PR #9)", () => {
  const SCRIPT = "/home/u/.bun/install/global/node_modules/x/cli.js";
  const BIN = "/home/u/.bun/bin/x";
  const BUN = "/home/u/.bun/bin/bun";
  const BREW_NODE = "/opt/homebrew/bin/node";
  const PATH_NODE = "/usr/bin/node";

  /** launchd's PATH: Homebrew's Node.js is installed but not on it. */
  function launchdHost(nodes: Record<string, string>, withBun = true) {
    return fakeHost(
      [BIN, ...(withBun ? [BUN] : []), ...Object.keys(nodes)],
      (cmd) => {
        const version = nodes[cmd[0] ?? ""];
        if (version !== undefined)
          return { exitCode: 0, stdout: `${version}\n`, stderr: "" };
        return { exitCode: 0, stdout: "x 1.2.3\n", stderr: "" };
      },
      {
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
        realPath: (p) => (p === BIN ? SCRIPT : p),
        readHead: (p) => (p === SCRIPT ? "#!/usr/bin/env node\n" : null),
      },
    );
  }

  it("starts the script with the absolute Node.js path", async () => {
    const h = launchdHost({ [BREW_NODE]: "v22.3.0" });
    const expected = { argv: [BREW_NODE, SCRIPT], viaBun: false };
    expect(await cliLaunch("x", h, { minNode: [16, 0] })).toEqual(expected);
    clearVersionCache();
    expect(cliLaunchSync("x", h, { minNode: [16, 0] })).toEqual(expected);
  });

  it("uses a new-enough Node.js outside PATH over an old one on PATH", async () => {
    const h = launchdHost({ [PATH_NODE]: "v14.21.0", [BREW_NODE]: "v22.3.0" });
    expect(await cliLaunch("x", h, { minNode: [16, 0] })).toEqual({
      argv: [BREW_NODE, SCRIPT],
      viaBun: false,
    });
  });

  it("falls back to Bun when the Node.js outside PATH is too old", async () => {
    const h = launchdHost({ [BREW_NODE]: "v14.21.0" });
    expect(await cliLaunch("x", h, { minNode: [16, 0] })).toEqual({
      argv: [BUN, SCRIPT],
      viaBun: true,
    });
    clearVersionCache();
    expect(cliLaunchSync("x", h, { minNode: [16, 0] })).toEqual({
      argv: [BUN, SCRIPT],
      viaBun: true,
    });
  });

  it("runs the CLI directly when the Node.js on PATH is new enough", () => {
    const h = launchdHost({ [PATH_NODE]: "v20.1.0" });
    expect(cliLaunchSync("x", h, { minNode: [16, 0] })).toEqual({
      argv: [BIN],
      viaBun: false,
    });
  });

  it("checks each Node.js once in the sync path until it changes", () => {
    clearVersionCache();
    const h = launchdHost({ [BREW_NODE]: "v22.3.0" });
    const withMtime = { ...h, mtimeMs: () => 1 };
    cliLaunchSync("x", withMtime, { minNode: [16, 0] });
    cliLaunchSync("x", withMtime, { minNode: [16, 0] });
    expect(h.calls.filter((c) => c[0] === BREW_NODE)).toHaveLength(1);
  });
});
