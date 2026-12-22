import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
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
  await import("node:fs/promises").then(async (fs) => {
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
  });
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

    // IMPORTANT: use the repo's real vitest.config.ts so `vitest/config` can be resolved.
    const testCommand = `npx vitest run --root ${JSON.stringify(targetRepoDir)} --config ${JSON.stringify(
      path.join(process.cwd(), "examples/sample-lib/vitest.config.ts")
    )}`;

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

    // Final sanity: pending mutation marker should be cleared.
    const reloaded = await progressStore.load();
    expect(reloaded?.pendingMutation).toBeUndefined();
  }, 120_000);

  it("restores files after a simulated crash between apply and restore", async () => {
    const targetRepoDir = await makeTempDir("bugdrill-git-target-");
    const runsDir = await makeTempDir("bugdrill-runs-");

    const sampleLibRoot = path.resolve(process.cwd(), "examples/sample-lib");
    await copyDirRecursive(sampleLibRoot, targetRepoDir);

    // Initialize a git repo so restorePendingMutantIfAny uses `git restore`.
    await execFileAsync("git", ["-C", targetRepoDir, "init"]);
    await execFileAsync("git", ["-C", targetRepoDir, "add", "."]);
    await execFileAsync("git", ["-C", targetRepoDir, "commit", "-m", "initial"], { maxBuffer: 10_000_000 }).catch(() => {
      // Some environments may require user.name/email; if commit fails, still run restore via working tree.
    });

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
});
