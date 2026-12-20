import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@future-agi/omega-core/testing";
import { CheckpointStore, ProgressStore } from "../src/persistence.js";
import { runBugDrill } from "../src/runner.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function parsePromptField(text: string, field: string): string {
  const prefix = `${field}: `;
  const line = text.split("\n").find((entry) => entry.startsWith(prefix));
  return line ? line.slice(prefix.length).trim() : "";
}

function createScriptedBugDrillProvider() {
  const callLog: string[] = [];

  const provider = functionModel({
    id: "scripted:bugdrill",
    respond: (request, { call }) => {
      const lastMessage = request.messages[request.messages.length - 1];
      const hasToolOutput = request.messages.some((message) => message.role === "tool");
      const promptText =
        lastMessage && typeof lastMessage.content === "string"
          ? lastMessage.content
          : JSON.stringify(lastMessage?.content ?? "");

      if (!hasToolOutput && promptText.includes("scan_mutation_targets")) {
        callLog.push("scout:scan");
        return {
          toolCalls: [
            {
              id: `tool:scan:${call}`,
              name: "scan_mutation_targets",
              arguments: { maxItems: 10 }
            }
          ]
        };
      }

      if (!hasToolOutput && promptText.includes("record_mutation_result")) {
        const itemId = parsePromptField(promptText, "itemId");
        const filePath = parsePromptField(promptText, "filePath");
        const line = Number.parseInt(parsePromptField(promptText, "line"), 10) || 1;
        callLog.push(`writer:${itemId}`);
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
                summary: `Add boundary test for ${itemId}`,
                suggestedTest: `expect(target()).toBeDefined(); // kills ${itemId}`
              }
            }
          ]
        };
      }

      return "done";
    }
  });

  return { provider, callLog };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("BugDrill two-agent workflow", () => {
  it("resumes from saved progress after a simulated crash without redoing finished work", async () => {
    const targetDir = await makeTempDir("bugdrill-target-");
    const runsDir = await makeTempDir("bugdrill-runs-");

    await writeFile(
      path.join(targetDir, "rules.ts"),
      [
        "export function evaluate(score: number): boolean {",
        "  if (score >= 50) {",
        "    return true;",
        "  }",
        "  return score === 0;",
        "}"
      ].join("\n"),
      "utf8"
    );

    const first = createScriptedBugDrillProvider();
    let writerStepsBeforeCrash = 0;

    await expect(
      runBugDrill({
        provider: first.provider,
        targetDir,
        runsDir,
        runId: "crash-test",
        onAfterStep: (stepName) => {
          if (stepName.startsWith("writer:")) {
            writerStepsBeforeCrash += 1;
            if (writerStepsBeforeCrash === 1) {
              throw new Error("Simulated process crash after first item");
            }
          }
        }
      })
    ).rejects.toThrow(/Simulated process crash/);

    const progressStore = new ProgressStore(runsDir);
    const midProgress = await progressStore.load();
    expect(midProgress?.scoutCompleted).toBe(true);
    expect(midProgress?.workItems).toHaveLength(3);
    expect(midProgress?.completedItemIds).toHaveLength(1);
    expect(midProgress?.finished).toBe(false);

    const checkpointStore = new CheckpointStore(runsDir);
    const savedCheckpoint = await checkpointStore.load();
    expect(savedCheckpoint).toBeDefined();

    const completedBeforeCrash = midProgress?.completedItemIds[0] ?? "";
    const second = createScriptedBugDrillProvider();

    const resumedSummary = await runBugDrill({
      provider: second.provider,
      targetDir,
      runsDir,
      resume: true
    });

    expect(resumedSummary.resumed).toBe(true);
    expect(resumedSummary.scoutRan).toBe(false);
    expect(resumedSummary.skippedItemIds).toEqual([completedBeforeCrash]);
    expect(resumedSummary.processedItemIds).toHaveLength(2);
    expect(resumedSummary.remainingItemIds).toHaveLength(0);
    expect(resumedSummary.progress.finished).toBe(true);

    expect(second.callLog).not.toContain("scout:scan");
    expect(second.callLog).not.toContain(`writer:${completedBeforeCrash}`);
    expect(second.callLog).toHaveLength(2);

    const logContent = await readFile(resumedSummary.logFilePath, "utf8");
    const logLines = logContent.trim().split("\n").map((line) => JSON.parse(line) as { timestamp: string; step: string });
    expect(logLines.some((entry) => entry.step === "scout.skipped")).toBe(true);
    expect(logLines.some((entry) => entry.step === "writer.item.skipped")).toBe(true);
    expect(logLines.some((entry) => entry.step === "checkpoint.saved")).toBe(true);
    expect(logLines.every((entry) => !Number.isNaN(Date.parse(entry.timestamp)))).toBe(true);
  });
});
