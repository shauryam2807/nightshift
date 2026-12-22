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

    // Scripted Writer: whenever it sees itemId/filePath/line in the prompt,
    // call record_mutation_result once. After tool output, return "done".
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

          if (!hasToolOutput && promptText.includes("call record_mutation_result")) {
            const itemId = parsePromptField(promptText, "itemId");
            const filePath = parsePromptField(promptText, "filePath");
            const lineStr = parsePromptField(promptText, "line");
            const line = Number.parseInt(lineStr, 10) || 1;

            return {
              toolCalls: [
                {
                  id: `tool:record:${call}`,
                  name: "record_mutation_result",
                  arguments: {
                    itemId,
                    filePath,
                    line,
                    status: "completed",
                    summary: "Writer recorded regression plan.",
                    suggestedTest: "expect(true).toBe(true)"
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
  }, 180_000);
});
