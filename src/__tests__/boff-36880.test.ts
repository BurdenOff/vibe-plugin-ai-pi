/**
 * BOFF-36880: the prompt, which carries the whole conversation from the
 * second message of a session on, must never be an argument of the vendor
 * CLI, because every local user can read process arguments (`ps`,
 * `/proc/<pid>/cmdline`). The fake CLI below fails when any argument holds
 * the marker and records what it received on stdin.
 */
import { afterAll, describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlugin } from "../index.js";

const MARK = "MARK-36880";
const binDir = mkdtempSync(join(tmpdir(), "pi-argv-"));
afterAll(() => rmSync(binDir, { recursive: true, force: true }));

const FAKE_CLI = `#!/bin/sh
dir="$(dirname "$0")"
printf '%s\\n' "$@" > "$dir/last-args"
for a in "$@"; do
  case "$a" in *MARK-36880*) echo "prompt passed as an argument" >&2; exit 9 ;; esac
done
cat > "$dir/last-input"
printf 'bytes=%s' "$(wc -c < "$dir/last-input" | tr -d ' ')"
`;

interface Ai {
  createSession: (c: Record<string, unknown>) => Promise<{ id: string }>;
  sendPrompt: (
    id: string,
    p: string,
    context?: { id: string; type: string; content: string }[],
  ) => Promise<{ content: string }>;
}

async function send(
  prompt: string,
  context?: { id: string; type: string; content: string }[],
): Promise<string> {
  const file = join(binDir, "pi");
  writeFileSync(file, FAKE_CLI);
  chmodSync(file, 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${binDir}:${savedPath ?? ""}`;
  try {
    const plugin = createPlugin({ name: "t", dataDir: binDir }) as unknown as {
      providers: { ai: Ai };
    };
    const ai = plugin.providers.ai;
    const s = await ai.createSession({
      name: "t",
      agentType: "pi",
      workingDirectory: binDir,
    });
    return (await ai.sendPrompt(s.id, prompt, context)).content;
  } finally {
    process.env.PATH = savedPath;
  }
}

describe.skipIf(process.platform === "win32")("pi prompt transport", () => {
  it("sends the prompt on stdin and never in the argument list (BOFF-36880)", async () => {
    const prompt = `-leading dash, "double" and 'single' quotes, $HOME and \`ticks\` ${MARK}\nsecond line`;
    const context = [
      {
        id: "c1",
        type: "selection",
        content: `--flag-like ${MARK}\r\nwindows line`,
      },
    ];
    const reply = await send(prompt, context);
    const args = readFileSync(join(binDir, "last-args"), "utf8");
    expect(args).not.toContain(MARK);
    const input = readFileSync(join(binDir, "last-input"), "utf8");
    expect(input.startsWith(prompt)).toBe(true);
    expect(input).toContain(`--flag-like ${MARK}\r\nwindows line`);
    expect(reply).toBe(`bytes=${Buffer.byteLength(input)}`);
  });

  it("passes a prompt longer than one command-line argument may be", async () => {
    // Linux refuses a single argument over 128 KiB (E2BIG), so a long
    // conversation could not be sent at all as an argument.
    const prompt = `${MARK} ${"x".repeat(400_000)} ü 日本`;
    const reply = await send(prompt);
    const input = readFileSync(join(binDir, "last-input"), "utf8");
    expect(input).toBe(prompt);
    expect(reply).toBe(`bytes=${Buffer.byteLength(prompt)}`);
  });
});
