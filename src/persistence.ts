import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { resolveSafePath } from "./security.js";
import type { BugDrillProgress, MutationOutcome, MutationWorkItem, SavedWorkflowCheckpoint, ScoutOutcomeStatus } from "./types.js";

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

export function createInitialProgress(runId: string, targetRepoDir: string): BugDrillProgress {
  return {
    version: 2,
    runId,
    targetRepoDir,
    scoutCompleted: false,
    workItems: [],
    completedItemIds: [],
    outcomes: [],
    lastUpdatedAt: new Date().toISOString(),
    finished: false
  };
}

function computeFinished(progress: BugDrillProgress): boolean {
  if (!progress.scoutCompleted) return false;

  const outcomesById = new Map<string, MutationOutcome>();
  for (const o of progress.outcomes) outcomesById.set(o.itemId, o);

  const survivedIds = progress.workItems
    .filter((w) => outcomesById.get(w.id)?.scoutStatus === "survived")
    .map((w) => w.id);

  return survivedIds.every((id) => progress.completedItemIds.includes(id));
}

export class ProgressStore {
  readonly filePath: string;

  constructor(runsDir: string, fileName = "progress.json") {
    this.filePath = resolveSafePath(runsDir, fileName);
  }

  async load(): Promise<BugDrillProgress | undefined> {
    const loaded = await readJsonIfExists<BugDrillProgress>(this.filePath);
    if (loaded === undefined) return undefined;

    if (
      loaded.version !== 2 ||
      typeof loaded.runId !== "string" ||
      !Array.isArray(loaded.workItems) ||
      !Array.isArray(loaded.completedItemIds) ||
      !Array.isArray(loaded.outcomes)
    ) {
      throw new Error(`Invalid BugDrill progress format in ${this.filePath}`);
    }

    return loaded;
  }

  async save(progress: BugDrillProgress): Promise<BugDrillProgress> {
    const updated: BugDrillProgress = {
      ...progress,
      finished: computeFinished(progress),
      lastUpdatedAt: new Date().toISOString()
    };

    await writeJsonAtomic(this.filePath, updated);
    return updated;
  }

  async setWorkItems(progress: BugDrillProgress, workItems: readonly MutationWorkItem[]): Promise<BugDrillProgress> {
    return this.save({
      ...progress,
      scoutCompleted: false,
      workItems: [...workItems],
      completedItemIds: progress.completedItemIds,
      outcomes: progress.outcomes
    });
  }

  async markScoutCompleted(progress: BugDrillProgress): Promise<BugDrillProgress> {
    return this.save({
      ...progress,
      scoutCompleted: true,
      scoutCompletedAt: new Date().toISOString()
    });
  }

  async setPendingMutation(
    progress: BugDrillProgress,
    pending:
      | {
          readonly marker: string;
          readonly filePath: string;
          readonly itemId: string;
          readonly backupFile?: string;
        }
      | undefined
  ): Promise<BugDrillProgress> {
    if (pending === undefined) {
      const { pendingMutation: _ignored, ...rest } = progress;
      return this.save(rest);
    }

    return this.save({ ...progress, pendingMutation: pending });
  }

  async recordScoutOutcome(progress: BugDrillProgress, outcome: MutationOutcome): Promise<BugDrillProgress> {
    const existing = progress.outcomes.filter((entry) => entry.itemId !== outcome.itemId);
    const nextOutcomes = [...existing, outcome];

    return this.save({
      ...progress,
      outcomes: nextOutcomes
    });
  }

  async recordWriterOutcome(
    progress: BugDrillProgress,
    item: MutationWorkItem,
    writer: {
      readonly writerStatus: "completed" | "failed";
      readonly summary: string;
      readonly suggestedTest: string;

      // Optional Tirion generation metadata.
      readonly tirionSessionId?: string;
      readonly tirionCost?: number;
      readonly generatedTestFilePath?: string;
    }
  ): Promise<BugDrillProgress> {
    const completedSet = new Set(progress.completedItemIds);
    completedSet.add(item.id);

    const existingOutcome = progress.outcomes.find((o) => o.itemId === item.id);
    const nowIso = new Date().toISOString();

    const resolvedTirionSessionId = writer.tirionSessionId ?? existingOutcome?.tirionSessionId;
    const resolvedTirionCost = writer.tirionCost ?? existingOutcome?.tirionCost;
    const resolvedGeneratedTestFilePath =
      writer.generatedTestFilePath ?? existingOutcome?.generatedTestFilePath;

    const updatedOutcome: MutationOutcome = {
      itemId: item.id,
      filePath: item.filePath,
      line: item.line,
      scoutStatus: existingOutcome?.scoutStatus ?? "survived",
      scoutSummary: existingOutcome?.scoutSummary ?? "Survived during scout mutation test run.",
      completedAt: existingOutcome?.completedAt ?? nowIso,
      writerStatus: writer.writerStatus,
      summary: writer.summary,
      suggestedTest: writer.suggestedTest,
      writerCompletedAt: nowIso,
      ...(resolvedTirionSessionId !== undefined ? { tirionSessionId: resolvedTirionSessionId } : {}),
      ...(resolvedTirionCost !== undefined ? { tirionCost: resolvedTirionCost } : {}),
      ...(resolvedGeneratedTestFilePath !== undefined
        ? { generatedTestFilePath: resolvedGeneratedTestFilePath }
        : {})
    };

    const remaining = progress.outcomes.filter((o) => o.itemId !== item.id);
    const nextOutcomes = [...remaining, updatedOutcome];

    return this.save({
      ...progress,
      completedItemIds: [...completedSet],
      outcomes: nextOutcomes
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

// Utility for callers that want to filter outcomes.
export function isScoutStatus(outcome: MutationOutcome, status: ScoutOutcomeStatus): boolean {
  return outcome.scoutStatus === status;
}
