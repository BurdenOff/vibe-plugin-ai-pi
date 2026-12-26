import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLI_ARGS_FN,
  createPlugin,
  createPrereqsRoutes,
  piSignInSource,
  providerReadiness,
} from "../index.js";
import type { VendorCliEnv } from "../vendor-cli.js";

const BIN = "/usr/bin/pi";

function host(version: string | null, present = true): VendorCliEnv {
  return {
    platform: "linux",
    env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "test-key" },
    home: "/home/u",
    execPath: "/usr/bin/bun",
    exists: (p) => present && p === BIN,
    run: () =>
      version === null
        ? { exitCode: 1, stdout: "", stderr: "boom" }
        : { exitCode: 0, stdout: `${version}\n`, stderr: "" },
  };
}

const binDir = mkdtempSync(join(tmpdir(), "pi-cli-"));
afterAll(() => rmSync(binDir, { recursive: true, force: true }));

function fakeCli(script: string): void {
  const file = join(binDir, "pi");
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
}

async function sendWithFakeCli(script: string) {
  fakeCli(script);
  const savedPath = process.env.PATH;
  process.env.PATH = `${binDir}:${savedPath ?? ""}`;
  try {
    const plugin = createPlugin({ name: "t", dataDir: binDir }) as unknown as {
      providers: {
        ai: {
          createSession: (
            c: Record<string, unknown>,
          ) => Promise<{ id: string }>;
          sendPrompt: (id: string, p: string) => Promise<{ content: string }>;
        };
      };
    };
    const ai = plugin.providers.ai;
    const s = await ai.createSession({
      name: "t",
      agentType: "pi",
      workingDirectory: binDir,
    });
    return await ai.sendPrompt(s.id, "hello");
  } finally {
    process.env.PATH = savedPath;
  }
}

describe("pi CLI arguments (BOFF-33913)", () => {
  it("runs one prompt without saving a pi session", () => {
    const base = { name: "t", agentType: "pi" };
    expect(CLI_ARGS_FN(base, "hi")).toEqual([
      "--print",
      "--no-session",
      "--",
      "hi",
    ]);
    expect(
      CLI_ARGS_FN({ ...base, model: "google/gemini-3-flash" }, "hi"),
    ).toEqual([
      "--print",
      "--no-session",
      "--model",
      "google/gemini-3-flash",
      "--",
      "hi",
    ]);
  });
});

describe("pi readiness", () => {
  it("is ready when the CLI runs", async () => {
    expect(await providerReadiness(host("1.11.0"))).toMatchObject({
      installed: true,
      ready: true,
    });
  });

  it("runs the npm package's Node.js script on the agent's Bun without Node.js", async () => {
    const script =
      "/home/u/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js";
    const calls: string[][] = [];
    const ready = await providerReadiness({
      ...host("1.11.0"),
      exists: (p) => p === BIN || p === "/usr/bin/bun",
      realPath: (p) => (p === BIN ? script : p),
      readHead: (p) => (p === script ? "#!/usr/bin/env node\n" : null),
      run: (cmd) => {
        calls.push(cmd);
        return { exitCode: 0, stdout: "1.11.0\n", stderr: "" };
      },
    });
    expect(ready).toMatchObject({ installed: true, ready: true });
    expect(ready.message).toBe(
      "Pi 1.11.0 (runs on the agent's Bun: Node.js 22.19 or newer was not found)",
    );
    expect(calls).toContainEqual(["/usr/bin/bun", script, "--version"]);
  });

  it("names the install step when the CLI is missing or broken", async () => {
    const missing = await providerReadiness(host(null, false));
    expect(missing.installed).toBe(false);
    expect(missing.nextStep).toContain("vibe ai install pi");
    const broken = await providerReadiness(host(null));
    expect(broken).toMatchObject({ installed: true, ready: false });
    expect(broken.nextStep).toBeTruthy();
  });
});

describe("pi sign-in readiness", () => {
  const signedOut = (
    env: Record<string, string> = {},
    files: Record<string, string> = {},
  ): VendorCliEnv => ({
    ...host("1.11.0"),
    env: { PATH: "/usr/bin", ...env },
    readText: (p) => files[p] ?? null,
  });

  it("is not ready without a model credential, and says how to add one", async () => {
    const r = await providerReadiness(signedOut());
    expect(r).toMatchObject({
      installed: true,
      ready: false,
      version: "1.11.0",
    });
    expect(r.message).toBe(
      "Pi 1.11.0 is installed but has no model sign-in or API key.",
    );
    expect(r.nextStep).toContain("/login");
  });

  it("finds keys in the environment, auth.json and models.json", () => {
    expect(piSignInSource(signedOut())).toBeNull();
    expect(piSignInSource(signedOut({ OPENROUTER_API_KEY: "k" }))).toBe(
      "OPENROUTER_API_KEY",
    );
    expect(piSignInSource(signedOut({ GROQ_API_KEY: "  " }))).toBeNull();
    expect(
      piSignInSource(
        signedOut({}, { "/home/u/.pi/agent/auth.json": '{"anthropic":{}}' }),
      ),
    ).toBe("/home/u/.pi/agent/auth.json");
    expect(
      piSignInSource(signedOut({}, { "/home/u/.pi/agent/auth.json": "{}" })),
    ).toBeNull();
    expect(
      piSignInSource(signedOut({}, { "/home/u/.pi/agent/auth.json": "{bad" })),
    ).toBeNull();
    expect(
      piSignInSource(
        signedOut(
          { PI_CODING_AGENT_DIR: "/data/pi" },
          { "/data/pi/models.json": '{"providers":{"local":{}}}' },
        ),
      ),
    ).toBe("/data/pi/models.json");
  });
});

describe("pi prereq routes", () => {
  it("installs, reports a CLI still not on PATH, and explains failures", async () => {
    let installed = false;
    const ok = createPrereqsRoutes(
      () => {
        installed = true;
        return { ok: true, message: "installed", manual: "" };
      },
      () => (installed ? "1.0.0" : null),
    );
    const status = (await (
      await ok.handle(new Request("http://localhost/prereqs/status"))
    ).json()) as { satisfied: boolean; missing: unknown[] };
    expect(status.satisfied).toBe(false);
    expect(status.missing).toHaveLength(1);
    const res = (await (
      await ok.handle(
        new Request("http://localhost/prereqs/install", { method: "POST" }),
      )
    ).json()) as { ok: boolean };
    expect(res.ok).toBe(true);
    const again = (await (
      await ok.handle(
        new Request("http://localhost/prereqs/install", { method: "POST" }),
      )
    ).json()) as { ok: boolean };
    expect(again.ok).toBe(true);

    const lost = createPrereqsRoutes(
      () => ({ ok: true, message: "installed", manual: "" }),
      () => null,
    );
    const lostBody = (await (
      await lost.handle(
        new Request("http://localhost/prereqs/install", { method: "POST" }),
      )
    ).json()) as { ok: boolean; errors: Array<{ message: string }> };
    expect(lostBody.ok).toBe(false);
    expect(lostBody.errors[0]?.message).toContain("still not found");

    const failing = createPrereqsRoutes(
      () => ({
        ok: false,
        message: "No installer here.",
        manual: "do it by hand",
      }),
      () => null,
    );
    const failBody = (await (
      await failing.handle(
        new Request("http://localhost/prereqs/install", { method: "POST" }),
      )
    ).json()) as { errors: Array<{ message: string }> };
    expect(failBody.errors[0]?.message).toContain("No installer here.");
    expect(failBody.errors[0]?.message).toContain("do it by hand");
  });
});

describe("pi prompt errors", () => {
  it("returns the answer of a successful run", async () => {
    const r = await sendWithFakeCli("echo answer");
    expect(r.content).toBe("answer");
  });

  it("raises a failed run as an error with the next step, even with output", async () => {
    await expect(
      sendWithFakeCli(
        "echo 'No API key found for the selected model.'; echo 'Use /login to log into a provider'; exit 1",
      ),
    ).rejects.toThrow("GEMINI_API_KEY");
  });
});
