import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@future-agi/omega-core/testing";
import type { ModelProvider } from "@future-agi/omega-core";
import { runBugDrill } from "../src/runner.js";
import { scanDirectoryForMutations } from "../src/scanner.js";
import { ProgressStore, createInitialProgress } from "../src/persistence.js";
import { applyMutantAndTest, restorePendingMutantIfAny, mutateSourceTextForItemForTest } from "../src/mutation/applyMutant.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function copyDirRecursive(from: string, to: string): Promise<void> {
  const info = await stat(from);
  if (!info.isDirectory()) throw new Error("copyDirRecursive source must be directory");

  await mkdir(to, { recursive: true });
  const entries = await readdir(from, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(src, dst);
    } else {
      await copyFile(src, dst);
    }
  }
}

async function initGitRepoWithCommit(dir: string): Promise<void> {
  await execFileAsync("git", ["-C", dir, "init"]);
  await execFileAsync("git", ["-C", dir, "add", "."]);
  await execFileAsync(
    "git",
    ["-C", dir, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "initial"],
    { maxBuffer: 10_000_000 }
  );
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("real mutation testing", () => {
  it("detects killed vs survived mutants on examples/sample-lib", async () => {
    const targetRepoDir = await makeTempDir("bugdrill-target-");
    const runsDir = await makeTempDir("bugdrill-runs-");

    const sampleLibRoot = path.resolve(process.cwd(), "examples/sample-lib");
    await copyDirRecursive(sampleLibRoot, targetRepoDir);

    const progressStore = new ProgressStore(runsDir);
    const progress = await progressStore.save(createInitialProgress("run-sample", targetRepoDir));

    // Sample-lib is tiny; scan more so we can deterministically select mutants.
    const items = await scanDirectoryForMutations(targetRepoDir, ["src/**/*.ts"], 200);
    expect(items.length).toBeGreaterThan(0);

    const killedCandidate = items.find(
      (i) => i.kind === "comparison" && i.original === ">=" && i.mutated === "<"
    );
    const survivedCandidate = items.find(
      (i) =>
        i.kind === "boolean_literal" &&
        i.original === "true" &&
        i.mutated === "false" &&
        i.snippet.includes("DEFAULT_FLAG")
    );

    expect(killedCandidate).toBeDefined();
    expect(survivedCandidate).toBeDefined();

    // IMPORTANT: run the workspace vitest binary with the repo's vitest.config.ts
    // because applyMutantAndTest executes with cwd = targetRepoDir (which has no node_modules).
    const vitestBin = path.join(process.cwd(), "node_modules/vitest/vitest.mjs");
    const vitestConfig = path.join(process.cwd(), "examples/sample-lib/vitest.config.ts");
    const testCommand = `node ${JSON.stringify(vitestBin)} run --root ${JSON.stringify(targetRepoDir)} --config ${JSON.stringify(vitestConfig)}`;

    const killedRun = await applyMutantAndTest({
      progress,
      progressStore,
      runsDir,
      targetRepoDir,
      item: killedCandidate!,
      testCommand,
      testTimeoutSec: 30
    });

    const survivedRun = await applyMutantAndTest({
      progress: killedRun.progress,
      progressStore,
      runsDir,
      targetRepoDir,
      item: survivedCandidate!,
      testCommand,
      testTimeoutSec: 30
    });

    expect(killedRun.status).toBe("killed");
    if (survivedRun.status !== "survived") {
      // eslint-disable-next-line no-console
      console.error("survivedCandidate stderr:\n" + survivedRun.stderr);
    }
    expect(survivedRun.status).toBe("survived");

    // Final sanity: pending mutation marker should be cleared both in memory and on disk.
    expect(killedRun.progress.pendingMutation).toBeUndefined();
    expect(survivedRun.progress.pendingMutation).toBeUndefined();
    const reloaded = await progressStore.load();
    expect(reloaded?.pendingMutation).toBeUndefined();
  }, 120_000);

  it("restores files after a simulated crash between apply and restore", async () => {
    const targetRepoDir = await makeTempDir("bugdrill-git-target-");
    const runsDir = await makeTempDir("bugdrill-runs-");

    const sampleLibRoot = path.resolve(process.cwd(), "examples/sample-lib");
    await copyDirRecursive(sampleLibRoot, targetRepoDir);

    // Initialize a git repo so restorePendingMutantIfAny can fall back to `git restore` when no backup exists.
    await initGitRepoWithCommit(targetRepoDir);

    const progressStore = new ProgressStore(runsDir);
    let progress = await progressStore.save(createInitialProgress("run-crash", targetRepoDir));

    const items = await scanDirectoryForMutations(targetRepoDir, ["src/**/*.ts"], 5);
    const item = items[0];
    expect(item).toBeDefined();

    const absFilePath = path.resolve(targetRepoDir, item.filePath);
    const original = await readFile(absFilePath, "utf8");
    const mutated = mutateSourceTextForItemForTest({ fileContent: original, filePath: item.filePath, item });

    // Simulate crash: mutated file + pending marker.
    await writeFile(absFilePath, mutated, "utf8");
    const marker = `mutant-applied ${item.filePath} ${item.id}`;
    progress = await progressStore.setPendingMutation(progress, { marker, filePath: item.filePath, itemId: item.id });

    // Simulate restart: reload progress and restore pending mutant.
    const loaded = await progressStore.load();
    expect(loaded?.pendingMutation).toBeDefined();

    if (!loaded) throw new Error("progress did not load");

    await restorePendingMutantIfAny({
      progress: loaded,
      progressStore,
      targetRepoDir,
      runsDir
    });

    const restored = await readFile(absFilePath, "utf8");
    const normalize = (s: string) => s.replace(/\r\n/g, "\n");
    expect(normalize(restored)).toBe(normalize(original));

    const after = await progressStore.load();
    expect(after?.pendingMutation).toBeUndefined();
  }, 60_000);

  it("preserves uncommitted edits when applying and restoring a mutant in a git repo", async () => {
    const targetRepoDir = await makeTempDir("bugdrill-uncommitted-");
    const runsDir = await makeTempDir("bugdrill-runs-");

    const sampleLibRoot = path.resolve(process.cwd(), "examples/sample-lib");
    await copyDirRecursive(sampleLibRoot, targetRepoDir);
    await initGitRepoWithCommit(targetRepoDir);

    const items = await scanDirectoryForMutations(targetRepoDir, ["src/**/*.ts"], 5);
    const item = items[0];
    expect(item).toBeDefined();

    const absFilePath = path.resolve(targetRepoDir, item.filePath);
    const original = await readFile(absFilePath, "utf8");
    const edited = `${original}\n// uncommitted user edit\n`;
    await writeFile(absFilePath, edited, "utf8");

    const progressStore = new ProgressStore(runsDir);
    const progress = await progressStore.save(createInitialProgress("run-uncommitted", targetRepoDir));

    const result = await applyMutantAndTest({
      progress,
      progressStore,
      runsDir,
      targetRepoDir,
      item,
      testCommand: 'node -e "process.exit(0)"',
      testTimeoutSec: 10
    });

    expect(result.status).toBe("survived");
    const afterContent = await readFile(absFilePath, "utf8");
    expect(afterContent).toBe(edited);

    const backupPath = path.join(runsDir, "mutant-backups", "run-uncommitted", `${item.id}.bak`);
    expect(await readFile(backupPath, "utf8")).toBe(edited);
    expect((await progressStore.load())?.pendingMutation).toBeUndefined();
  }, 60_000);

  it("keeps the pending marker and throws when restore fails", async () => {
    const targetRepoDir = await makeTempDir("bugdrill-restore-fail-");
    const runsDir = await makeTempDir("bugdrill-runs-");

    const sampleLibRoot = path.resolve(process.cwd(), "examples/sample-lib");
    await copyDirRecursive(sampleLibRoot, targetRepoDir);

    const items = await scanDirectoryForMutations(targetRepoDir, ["src/**/*.ts"], 5);
    const item = items[0];
    expect(item).toBeDefined();

    const progressStore = new ProgressStore(runsDir);
    const initial = await progressStore.save(createInitialProgress("run-restore-fail", targetRepoDir));
    const pendingMarker = {
      marker: `mutant-applied ${item.filePath} ${item.id}`,
      filePath: item.filePath,
      itemId: item.id,
      backupFile: "missing-backup.bak"
    };
    const withPending = await progressStore.setPendingMutation(initial, pendingMarker);

    await expect(
      restorePendingMutantIfAny({
        progress: withPending,
        progressStore,
        targetRepoDir,
        runsDir
      })
    ).rejects.toThrow(/Failed to restore/);

    const reloaded = await progressStore.load();
    expect(reloaded?.pendingMutation).toEqual(pendingMarker);
  }, 60_000);

  it("reports error when the test command cannot be spawned", async () => {
    const targetRepoDir = await makeTempDir("bugdrill-missing-cmd-");
    const runsDir = await makeTempDir("bugdrill-runs-");

    const sampleLibRoot = path.resolve(process.cwd(), "examples/sample-lib");
    await copyDirRecursive(sampleLibRoot, targetRepoDir);

    const items = await scanDirectoryForMutations(targetRepoDir, ["src/**/*.ts"], 5);
    const item = items[0];
    expect(item).toBeDefined();

    const absFilePath = path.resolve(targetRepoDir, item.filePath);
    const original = await readFile(absFilePath, "utf8");

    const progressStore = new ProgressStore(runsDir);
    const progress = await progressStore.save(createInitialProgress("run-missing-cmd", targetRepoDir));

    const result = await applyMutantAndTest({
      progress,
      progressStore,
      runsDir,
      targetRepoDir,
      item,
      testCommand: "definitely_missing_command --help",
      testTimeoutSec: 10
    });

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBeNull();
    expect(result.status).toBe("error");
    expect(await readFile(absFilePath, "utf8")).toBe(original);
    expect((await progressStore.load())?.pendingMutation).toBeUndefined();
  }, 60_000);

  it("stops scout when baseline tests fail (and does not mutate any files)", async () => {
    const targetRepoDir = await makeTempDir("bugdrill-baseline-fail-");
    const runsDir = await makeTempDir("bugdrill-runs-");

    const sampleLibRoot = path.resolve(process.cwd(), "examples/sample-lib");
    await copyDirRecursive(sampleLibRoot, targetRepoDir);

    const items = await scanDirectoryForMutations(targetRepoDir, ["src/**/*.ts"], 5);
    const item = items[0];
    expect(item).toBeDefined();

    const absFilePath = path.resolve(targetRepoDir, item.filePath);
    const original = await readFile(absFilePath, "utf8");

    const provider = functionModel({ id: "scripted:noop", respond: () => "done" } as { id: string; respond: any });

    await expect(
      runBugDrill({
        provider: provider as unknown as ModelProvider,
        targetRepoDir,
        sourceGlobs: ["src/**/*.ts"],
        testCommand: "node -e \"process.exit(1)\"",
        testTimeoutSec: 10,
        maxMutantsPerNight: 1,
        runsDir,
        runId: "run-baseline-fail",
        scoutOnly: true,
        resume: false
      })
    ).rejects.toThrow("baseline tests fail - fix the target's tests first");

    // No mutation should have occurred.
    expect(await readFile(absFilePath, "utf8")).toBe(original);

    const store = new ProgressStore(runsDir);
    const loaded = await store.load();
    expect(loaded?.baselineTests).toBeDefined();
    expect(loaded?.baselineTests?.outcome).not.toBe("survived");
  }, 60_000);

  it("records baseline when baseline tests pass and scan finds no mutants", async () => {
    const targetRepoDir = await makeTempDir("bugdrill-baseline-pass-empty-");
    const runsDir = await makeTempDir("bugdrill-runs-");

    const sampleLibRoot = path.resolve(process.cwd(), "examples/sample-lib");
    await copyDirRecursive(sampleLibRoot, targetRepoDir);

    const provider = functionModel({ id: "scripted:noop", respond: () => "done" } as { id: string; respond: any });

    const summary = await runBugDrill({
      provider: provider as unknown as ModelProvider,
      targetRepoDir,
      sourceGlobs: ["__no_such_glob__/**/*.ts"],
      testCommand: "node -e \"process.exit(0)\"",
      testTimeoutSec: 10,
      maxMutantsPerNight: 1,
      runsDir,
      runId: "run-baseline-pass-empty",
      scoutOnly: true,
      resume: false
    });

    expect(summary.progress.baselineTests).toBeDefined();
    expect(summary.progress.baselineTests?.outcome).toBe("survived");
    expect(summary.remainingItemIds.length).toBe(0);
  }, 60_000);

  it("stops scout with a clear error when the test command cannot be spawned", async () => {
    const targetRepoDir = await makeTempDir("bugdrill-scout-error-");
    const runsDir = await makeTempDir("bugdrill-runs-");

    const sampleLibRoot = path.resolve(process.cwd(), "examples/sample-lib");
    await copyDirRecursive(sampleLibRoot, targetRepoDir);

    const provider = functionModel(
      {
        id: "scripted:noop",
        respond: () => "done"
      } as { id: string; respond: any }
    );

    await expect(
      runBugDrill({
        provider: provider as unknown as ModelProvider,
        targetRepoDir,
        sourceGlobs: ["src/**/*.ts"],
        testCommand: "definitely_missing_command --help",
        testTimeoutSec: 10,
        maxMutantsPerNight: 1,
        runsDir,
        runId: "run-scout-error",
        scoutOnly: true,
        resume: false
      })
    ).rejects.toThrow("baseline tests fail - fix the target's tests first");

    const store = new ProgressStore(runsDir);
    const loaded = await store.load();
    expect(loaded?.pendingMutation).toBeUndefined();
  }, 60_000);

  it("crash-resumes after the first Writer item without redoing finished work", async () => {
    const targetRepoDir = await makeTempDir("bugdrill-crash-resume-target-");
    const runsDir = await makeTempDir("bugdrill-crash-resume-runs-");

    const sampleLibRoot = path.resolve(process.cwd(), "examples/sample-lib");
    await copyDirRecursive(sampleLibRoot, targetRepoDir);

    const progressStore = new ProgressStore(runsDir);
    const runId = "run-crash-resume";

    const scanItems = await scanDirectoryForMutations(targetRepoDir, ["src/**/*.ts"], 30);
    const survivedWorkItems = scanItems.slice(0, 3);
    expect(survivedWorkItems.length).toBe(3);

    // Fake Tirion: reads runs/tasks/<mutantId>.md, writes exactly one new Vitest test file, and
    // returns final_text JSON containing {"newTestFilePath": ...}.
    const fakeTirionDir = await makeTempDir("bugdrill-fake-tirion-crash-resume-");
    const fakeBinPath = path.join(fakeTirionDir, "fake-tirion.mjs");
    await writeFile(
      fakeBinPath,
      `import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
}

const promptArg = getArgValue('--prompt');
const promptPath = promptArg && promptArg.startsWith('@') ? promptArg.slice(1) : undefined;

if (!promptPath) {
  process.stderr.write('missing --prompt');
  process.exit(1);
}

const mutantId = path.basename(promptPath, '.md');

const failId = process.env.FAKE_TIRION_FAIL_ITEM_ID;
if (failId && failId === mutantId) {
  process.stderr.write('forced failure');
  process.exit(1);
}

const promptText = readFileSync(promptPath, 'utf8');

function match1(re) {
  const m = promptText.match(re);
  if (!m) return '';
  return m[1];
}

const filePath = match1(/file:\\s*([^\\n]+)/);
const lineStr = match1(/line:\\s*(\\d+)/);
const line = Number.parseInt(lineStr, 10) || 1;

const original = match1(/Original code:[\\s\\S]*?\`\`\`([\\s\\S]*?)\`\`\`/);
const mutated = match1(/Mutated code:[\\s\\S]*?\`\`\`([\\s\\S]*?)\`\`\`/);

const newTestFilePath = "tests/generated/" + mutantId + ".test.ts";

const repoRoot = process.cwd();
const absOut = path.join(repoRoot, newTestFilePath);
mkdirSync(path.dirname(absOut), { recursive: true });

const originalEsc = JSON.stringify(original.trim());
const mutatedEsc = JSON.stringify(mutated.trim());

const test = [
  "import { describe, it, expect } from 'vitest';",
  "import { readFileSync } from 'node:fs';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  "",
  "describe('BugDrill generated regression test', () => {",
  "  it('guards the mutated line content', () => {",
  "    const __filename = fileURLToPath(import.meta.url);",
  "    const __dirname = path.dirname(__filename);",
  "    const repoRoot = path.resolve(__dirname, '..');",
  "    const targetFile = path.join(repoRoot, " + JSON.stringify(filePath) + ");",
  "    const content = readFileSync(targetFile, 'utf8');",
  "    const lines = content.split(/\\r?\\n/);",
  "    const lineText = lines[" + (line - 1) + "] ?? '';",
  "    expect(lineText).toContain(" + originalEsc + ");",
  "    expect(lineText).not.toContain(" + mutatedEsc + ");",
  "  });",
  "});",
  ""
].join("\n");

writeFileSync(absOut, test, 'utf8');

const result = {
  final_text: JSON.stringify({ newTestFilePath }),
  outcome: 'succeeded',
  session_id: "sess-fake-" + mutantId,
  usage: { cost: 0.123 }
};

process.stdout.write(JSON.stringify(result));
process.exit(0);
      `,
      'utf8'
    );
    const prevTirionBin = process.env.BUGDRILL_TIRION_BIN;
    process.env.BUGDRILL_TIRION_BIN = fakeBinPath;

    const nowIso = new Date().toISOString();
    const seededOutcomes = survivedWorkItems.map((w) => ({
      itemId: w.id,
      filePath: w.filePath,
      line: w.line,
      scoutStatus: "survived" as const,
      scoutSummary: "Tests passed after applying mutant.",
      completedAt: nowIso
    }));

    // Seed saved progress so runner skips the scout phase and immediately runs writer.
    const seededProgress = await progressStore.save({
      ...createInitialProgress(runId, targetRepoDir),
      scoutCompleted: true,
      scoutCompletedAt: nowIso,
      workItems: survivedWorkItems,
      completedItemIds: [],
      outcomes: seededOutcomes
    });

    expect(seededProgress.scoutCompleted).toBe(true);
    expect(seededProgress.completedItemIds.length).toBe(0);

    // Scripted writer: whenever it sees itemId/filePath/line in the prompt,
    // call record_mutation_result once.
    const provider = functionModel(
      {
        id: "scripted:writer",
        respond: (request: any, { call }: any) => {
          const lastMessage = request.messages[request.messages.length - 1];
          const hasToolOutput = request.messages.some((m: any) => m.role === "tool");
          const promptText =
            lastMessage && typeof lastMessage.content === "string" ? lastMessage.content : JSON.stringify(lastMessage?.content ?? "");

          function parsePromptField(text: string, field: string): string {
            const prefix = `${field}: `;
            const line = text.split("\n").find((entry: string) => entry.startsWith(prefix));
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

    // 1) Crash after the first writer item completes.
    const firstWriterItemId = survivedWorkItems[0].id;
    await expect(
      runBugDrill({
        provider: provider as unknown as ModelProvider,
        targetRepoDir,
        sourceGlobs: ["src/**/*.ts"],
        testCommand: "node -e \"process.exit(0)\"",
        testTimeoutSec: 10,
        maxMutantsPerNight: 30,
        runsDir,
        runId,
        maxItemsPerRun: 10,
        resume: true,
        onAfterStep: (stepName) => {
          if (stepName.startsWith(`writer:${firstWriterItemId}`)) {
            throw new Error("Simulated crash");
          }
        }
      })
    ).rejects.toThrow("Simulated crash");

    const afterCrash = await progressStore.load();
    expect(afterCrash?.completedItemIds).toContain(firstWriterItemId);

    // 2) Restart: scout should be skipped and already-completed writer item should be skipped.
    const summary = await runBugDrill({
      provider: provider as unknown as ModelProvider,
      targetRepoDir,
      sourceGlobs: ["src/**/*.ts"],
      testCommand: "node -e \"process.exit(0)\"",
      testTimeoutSec: 10,
      maxMutantsPerNight: 30,
      runsDir,
      runId,
      maxItemsPerRun: 10,
      resume: true
    });

    expect(summary.skippedItemIds).toContain(firstWriterItemId);
    expect(summary.processedItemIds).not.toContain(firstWriterItemId);

    const logText = await readFile(summary.logFilePath, "utf8");
    expect(logText).toContain("scout.skipped");
    expect(logText).toContain("writer.item.skipped");

    // Cleanup fake Tirion env.
    if (prevTirionBin === undefined) delete process.env.BUGDRILL_TIRION_BIN;
    else process.env.BUGDRILL_TIRION_BIN = prevTirionBin;
  }, 180_000);

  it("kills a hanging test command after the timeout and reports timeout status", async () => {
    const targetRepoDir = await makeTempDir("bugdrill-timeout-");
    const runsDir = await makeTempDir("bugdrill-runs-");

    const sampleLibRoot = path.resolve(process.cwd(), "examples/sample-lib");
    await copyDirRecursive(sampleLibRoot, targetRepoDir);

    const items = await scanDirectoryForMutations(targetRepoDir, ["src/**/*.ts"], 5);
    const item = items[0];
    expect(item).toBeDefined();

    const absFilePath = path.resolve(targetRepoDir, item.filePath);
    const original = await readFile(absFilePath, "utf8");

    const progressStore = new ProgressStore(runsDir);
    const progress = await progressStore.save(createInitialProgress("run-timeout", targetRepoDir));

    const startedAt = Date.now();
    const result = await applyMutantAndTest({
      progress,
      progressStore,
      runsDir,
      targetRepoDir,
      item,
      testCommand: 'node -e "setTimeout(() => {}, 30000)"',
      testTimeoutSec: 1
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result.timedOut).toBe(true);
    expect(result.status).toBe("timeout");
    expect(elapsedMs).toBeLessThan(15_000);
    expect(await readFile(absFilePath, "utf8")).toBe(original);
    expect((await progressStore.load())?.pendingMutation).toBeUndefined();
  }, 30_000);
});
