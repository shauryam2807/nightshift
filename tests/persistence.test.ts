import { mkdtemp, readFile, rm } from "node:fs/promises";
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
    const afterScout = await store.recordScoutResult(initial, [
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

    expect(afterScout.scoutCompleted).toBe(true);
    expect(afterScout.finished).toBe(false);

    const afterFirst = await store.recordWriterOutcome(afterScout, {
      itemId: "mut-1",
      filePath: "a.ts",
      line: 2,
      status: "completed",
      summary: "Check equality boundary",
      suggestedTest: "expect(fn(1, 1)).toBe(true)",
      completedAt: new Date().toISOString()
    });

    expect(afterFirst.completedItemIds).toEqual(["mut-1"]);
    expect(afterFirst.finished).toBe(false);

    const reloaded = await store.load();
    expect(reloaded?.completedItemIds).toEqual(["mut-1"]);

    const afterSecond = await store.recordWriterOutcome(afterFirst, {
      itemId: "mut-2",
      filePath: "a.ts",
      line: 5,
      status: "completed",
      summary: "Assert false branch",
      suggestedTest: "expect(fn(1, 2)).toBe(false)",
      completedAt: new Date().toISOString()
    });

    expect(afterSecond.finished).toBe(true);
    expect(afterSecond.outcomes).toHaveLength(2);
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

    const content = await readFile(logger.logFilePath, "utf8");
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
