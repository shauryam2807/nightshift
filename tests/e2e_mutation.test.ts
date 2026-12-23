import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@future-agi/omega-core/testing";
import { runBugDrill } from "../src/runner.js";
import { ProgressStore } from "../src/persistence.js";
import type { ModelProvider } from "@future-agi/omega-core";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function copyDirRecursive(from: string, to: string): Promise<void> {
  const fs = await import("node:fs/promises");
  const stat = await fs.stat(from);
  if (!stat.isDirectory()) throw new Error("copyDirRecursive source must be directory");

  await fs.mkdir(to, { recursive: true });
  const entries = await fs.readdir(from, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(src, dst);
    } else {
      await fs.copyFile(src, dst);
    }
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("end-to-end runBugDrill", () => {
  it("executes Scout mutation tests and Writer for SURVIVED mutants", async () => {
    const targetRepoDir = await makeTempDir("bugdrill-e2e-target-");
    const runsDir = await makeTempDir("bugdrill-e2e-runs-");

    const sampleLibRoot = path.resolve(process.cwd(), "examples/sample-lib");
    await copyDirRecursive(sampleLibRoot, targetRepoDir);

    const vitestBin = path.join(process.cwd(), "node_modules/vitest/vitest.mjs");
    const vitestConfig = path.join(process.cwd(), "examples/sample-lib/vitest.config.ts");
    const testCommand = `node ${JSON.stringify(vitestBin)} run --root ${JSON.stringify(
      targetRepoDir
    )} --config ${JSON.stringify(vitestConfig)}`;

    // Fake Tirion for deterministic Writer behavior.
    const fakeTirionDir = await makeTempDir("bugdrill-fake-tirion-e2e-");
    const fakeBinPath = path.join(fakeTirionDir, "fake-tirion.mjs");
    const prevTirionBin = process.env.BUGDRILL_TIRION_BIN;

    await (async () => {
      const script = [
        "import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';",
        "import path from 'node:path';",
        "function getArgValue(flag) {",
        "  const idx = process.argv.indexOf(flag);",
        "  if (idx === -1) return undefined;",
        "  return process.argv[idx + 1];",
        "}",
        "const promptArg = getArgValue('--prompt');",
        "const promptPath = promptArg && promptArg.startsWith('@') ? promptArg.slice(1) : undefined;",
        "if (!promptPath) { process.stderr.write('missing --prompt'); process.exit(1); }",
        "const mutantId = path.basename(promptPath, '.md');",
        "const newTestFilePath = `tests/generated/${mutantId}.test.ts`;",
        "const absOut = path.join(process.cwd(), newTestFilePath);",
        "mkdirSync(path.dirname(absOut), { recursive: true });",
        "const test = [",
        "  \"import { describe, it, expect } from 'vitest';\\n\",",
        "  \"describe('BugDrill generated regression test', () => {\\n\",",
        "  \"  it('dummy', () => { expect(true).toBe(true); });\\n\",",
        "  \"});\\n\"",
        "].join('');",
        "writeFileSync(absOut, test, 'utf8');",
        "const result = {",
        "  final_text: JSON.stringify({ newTestFilePath }),",
        "  outcome: 'succeeded',",
        "  session_id: `sess-fake-${mutantId}` ,",
        "  usage: { cost: 0.123 }",
        "};",
        "process.stdout.write(JSON.stringify(result));",
        "process.exit(0);"
      ].join('\n');
      await (await import('node:fs/promises')).writeFile(fakeBinPath, script, 'utf8');
    })();
    process.env.BUGDRILL_TIRION_BIN = fakeBinPath;

    // Scripted Writer: whenever it sees itemId/filePath/line in the prompt,
    // call run_tirion_for_mutant once. After tool output, return "done".
    const provider = functionModel(
      {
        id: "scripted:writer",
        respond: (request, { call }) => {
          const lastMessage = request.messages[request.messages.length - 1];
          const hasToolOutput = request.messages.some((m) => m.role === "tool");
          const promptText =
            lastMessage && typeof lastMessage.content === "string"
              ? lastMessage.content
              : JSON.stringify(lastMessage?.content ?? "");

          function parsePromptField(text: string, field: string): string {
            const prefix = `${field}: `;
            const line = text.split("\n").find((entry) => entry.startsWith(prefix));
            return line ? line.slice(prefix.length).trim() : "";
          }

          if (!hasToolOutput && promptText.includes("call run_tirion_for_mutant")) {
            const itemId = parsePromptField(promptText, "itemId");
            const filePath = parsePromptField(promptText, "filePath");
            const lineStr = parsePromptField(promptText, "line");
            const columnStr = parsePromptField(promptText, "column");
            const kind = parsePromptField(promptText, "kind");
            const original = parsePromptField(promptText, "original");
            const mutated = parsePromptField(promptText, "mutated");
            const snippet = parsePromptField(promptText, "snippet");

            const line = Number.parseInt(lineStr, 10) || 1;
            const column = Number.parseInt(columnStr, 10) || 1;

            return {
              toolCalls: [
                {
                  id: `tool:tirion:${call}`,
                  name: "run_tirion_for_mutant",
                  arguments: {
                    itemId,
                    filePath,
                    line,
                    column,
                    kind,
                    original,
                    mutated,
                    snippet
                  }
                }
              ]
            };
          }

          return "done";
        }
      } as { id: string; respond: any }
    );

    const summary = await runBugDrill({
      provider: provider as unknown as ModelProvider,
      targetRepoDir,
      sourceGlobs: ["src/**/*.ts"],
      testCommand,
      testTimeoutSec: 20,
      maxMutantsPerNight: 8,
      runsDir,
      runId: "e2e-run",
      maxItemsPerRun: 3,
      resume: false
    });

    expect(summary.progress.scoutCompleted).toBe(true);
    expect(summary.progress.outcomes.some((o) => o.scoutStatus === "survived")).toBe(true);

    // At least one SURVIVED mutant should have become a Writer work item.
    expect(summary.progress.completedItemIds.length).toBeGreaterThan(0);

    // Progress is persisted.
    const store = new ProgressStore(runsDir);
    const reloaded = await store.load();
    expect(reloaded?.completedItemIds.length).toBeGreaterThan(0);

    // Cleanup fake Tirion env.
    if (prevTirionBin === undefined) delete process.env.BUGDRILL_TIRION_BIN;
    else process.env.BUGDRILL_TIRION_BIN = prevTirionBin;
  }, 180_000);
});
