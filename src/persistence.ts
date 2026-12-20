import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { resolveSafePath } from "./security.js";
import type {
  BugDrillProgress,
  MutationOutcome,
  MutationWorkItem,
  SavedWorkflowCheckpoint
} from "./types.js";

/**
 * Crash-safe JSON write using a same-directory temp file followed by atomic rename.
 */
export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });

  const suffix = randomBytes(6).toString("hex");
  const tempPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${suffix}.tmp`);
  const payload = `${JSON.stringify(value, null, 2)}\n`;

  await writeFile(tempPath, payload, "utf8");
  await rename(tempPath, filePath);
}

async function readJsonIfExists<T>(filePath: string): Promise<T | undefined> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

export function createInitialProgress(runId: string, targetDir: string): BugDrillProgress {
  return {
    version: 1,
    runId,
    targetDir,
    scoutCompleted: false,
    workItems: [],
    completedItemIds: [],
    outcomes: [],
    lastUpdatedAt: new Date().toISOString(),
    finished: false
  };
}

export class ProgressStore {
  readonly filePath: string;

  constructor(runsDir: string, fileName = "progress.json") {
    this.filePath = resolveSafePath(runsDir, fileName);
  }

  async load(): Promise<BugDrillProgress | undefined> {
    const loaded = await readJsonIfExists<BugDrillProgress>(this.filePath);
    if (loaded === undefined) {
      return undefined;
    }
    if (loaded.version !== 1 || !Array.isArray(loaded.workItems) || !Array.isArray(loaded.completedItemIds)) {
      throw new Error(`Invalid BugDrill progress format in ${this.filePath}`);
    }
    return loaded;
  }

  async save(progress: BugDrillProgress): Promise<BugDrillProgress> {
    const updated: BugDrillProgress = {
      ...progress,
      lastUpdatedAt: new Date().toISOString()
    };
    await writeJsonAtomic(this.filePath, updated);
    return updated;
  }

  async recordScoutResult(
    progress: BugDrillProgress,
    workItems: readonly MutationWorkItem[]
  ): Promise<BugDrillProgress> {
    return this.save({
      ...progress,
      scoutCompleted: true,
      scoutCompletedAt: new Date().toISOString(),
      workItems: [...workItems],
      finished: workItems.length === 0
    });
  }

  async recordWriterOutcome(
    progress: BugDrillProgress,
    outcome: MutationOutcome
  ): Promise<BugDrillProgress> {
    const completedSet = new Set(progress.completedItemIds);
    completedSet.add(outcome.itemId);

    const existingOutcomes = progress.outcomes.filter((entry) => entry.itemId !== outcome.itemId);
    const nextOutcomes = [...existingOutcomes, outcome];
    const remainingCount = progress.workItems.filter((item) => !completedSet.has(item.id)).length;

    return this.save({
      ...progress,
      completedItemIds: [...completedSet],
      outcomes: nextOutcomes,
      finished: remainingCount === 0
    });
  }
}

export class CheckpointStore {
  readonly filePath: string;

  constructor(runsDir: string, fileName = "workflow-checkpoint.json") {
    this.filePath = resolveSafePath(runsDir, fileName);
  }

  async load(): Promise<SavedWorkflowCheckpoint | undefined> {
    return readJsonIfExists<SavedWorkflowCheckpoint>(this.filePath);
  }

  async save(record: SavedWorkflowCheckpoint): Promise<void> {
    await writeJsonAtomic(this.filePath, record);
  }
}
