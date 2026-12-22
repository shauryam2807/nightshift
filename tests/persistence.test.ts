import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RunLogger } from "../src/logger.js";
import { ProgressStore, createInitialProgress } from "../src/persistence.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bugdrill-persist-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("ProgressStore", () => {
  it("persists scout and writer progress atomically", async () => {
    const runsDir = await makeTempDir();
    const store = new ProgressStore(runsDir);

    expect(await store.load()).toBeUndefined();

    const initial = createInitialProgress("run-1", "/repo");
    const afterScan = await store.setWorkItems(initial, [
      {
        id: "mut-1",
        filePath: "a.ts",
        line: 2,
        column: 5,
        kind: "comparison",
        original: "===",
        mutated: "!==",
        snippet: "a === b"
      },
      {
        id: "mut-2",
        filePath: "a.ts",
        line: 5,
        column: 5,
        kind: "boolean_literal",
        original: "true",
        mutated: "false",
        snippet: "return true;"
      }
    ]);

    // Scout records
    const afterScout1 = await store.recordScoutOutcome(afterScan, {
      itemId: "mut-1",
      filePath: "a.ts",
      line: 2,
      scoutStatus: "survived",
      scoutSummary: "Tests passed.",
      completedAt: new Date().toISOString()
    });

    const afterScout2 = await store.recordScoutOutcome(afterScout1, {
      itemId: "mut-2",
      filePath: "a.ts",
      line: 5,
      scoutStatus: "killed",
      scoutSummary: "Tests failed.",
      completedAt: new Date().toISOString()
    });

    const afterScoutDone = await store.markScoutCompleted(afterScout2);
    expect(afterScoutDone.scoutCompleted).toBe(true);

    // Writer only runs for SURVIVED mutants
    const item1 = afterScoutDone.workItems.find((w) => w.id === "mut-1");
    expect(item1).toBeDefined();

    const afterWriter = await store.recordWriterOutcome(afterScoutDone, item1!, {
      writerStatus: "completed",
      summary: "Writer regression plan",
      suggestedTest: "expect(fn(1, 1)).toBe(true)"
    });

    expect(afterWriter.completedItemIds).toEqual(["mut-1"]);
    expect(afterWriter.finished).toBe(true);

    const reloaded = await store.load();
    expect(reloaded?.completedItemIds).toEqual(["mut-1"]);
    expect(reloaded?.outcomes).toHaveLength(2);

    const outcome1 = reloaded?.outcomes.find((o) => o.itemId === "mut-1");
    expect(outcome1?.scoutStatus).toBe("survived");
    expect(outcome1?.writerStatus).toBe("completed");
    expect(outcome1?.suggestedTest).toContain("expect(fn");
  });
});

describe("RunLogger", () => {
  it("writes ISO-8601 timestamped JSONL entries with redacted secrets", async () => {
    const runsDir = await makeTempDir();
    const logger = new RunLogger({ runsDir, runId: "test-run" });

    await logger.log("scout", "scout.start", "Starting with Bearer secret-token-12345", {
      data: { apiKey: "sk-secret123456", count: 2 }
    });
    await logger.flush();

    const content = await import("node:fs/promises").then((m) => m.readFile(logger.logFilePath, "utf8"));
    const lines = content.trim().split("\n");
    expect(lines).toHaveLength(1);

    const parsed = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(parsed.agent).toBe("scout");
    expect(parsed.step).toBe("scout.start");
    expect(typeof parsed.timestamp).toBe("string");
    expect(Number.isNaN(Date.parse(String(parsed.timestamp)))).toBe(false);
    expect(parsed.message).toBe("Starting with Bearer [REDACTED]");
    expect(parsed.data).toEqual({ apiKey: "[REDACTED]", count: 2 });
  });
});
