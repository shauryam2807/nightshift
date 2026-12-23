import { randomUUID } from "node:crypto";
import type { ModelProvider } from "@future-agi/omega-core";
import { createBugDrillAgents, createBugDrillTools, createBugDrillWorkflowRunner, createWriterWorkflow } from "./agents.js";
import { RunLogger } from "./logger.js";
import { ProgressStore, createInitialProgress } from "./persistence.js";
import { scanDirectoryForMutations } from "./scanner.js";
import type { BugDrillProgress, MutationOutcome, MutationWorkItem, ScoutOutcomeStatus } from "./types.js";
import { applyMutantAndTest, restorePendingMutantIfAny, runTestCommandOnce } from "./mutation/applyMutant.js";

export interface RunBugDrillOptions {
  readonly provider: ModelProvider;

  readonly targetRepoDir: string;
  readonly sourceGlobs: readonly string[];
  readonly testCommand: string;
  readonly testTimeoutSec: number;
  readonly maxMutantsPerNight: number;

  readonly runsDir: string;
  readonly runId?: string;
  readonly maxItemsPerRun?: number;
  readonly scoutOnly?: boolean;
  readonly resume?: boolean;
  readonly onAfterStep?: (stepName: string, progress: BugDrillProgress) => Promise<void> | void;
}

export interface RunBugDrillSummary {
  readonly runId: string;
  readonly resumed: boolean;
  readonly scoutRan: boolean;
  readonly skippedItemIds: readonly string[];
  readonly processedItemIds: readonly string[];
  readonly remainingItemIds: readonly string[];
  readonly progress: BugDrillProgress;
  readonly logFilePath: string;
}

async function resolveStartingProgress(
  progressStore: ProgressStore,
  requestedRunId: string | undefined,
  targetRepoDir: string,
  resume: boolean
): Promise<{ progress: BugDrillProgress; resumed: boolean }> {
  if (resume) {
    const existing = await progressStore.load();
    if (existing !== undefined) {
      return { progress: existing, resumed: true };
    }
  }

  const runId =
    requestedRunId ??
    `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 6)}`;
  const initial = createInitialProgress(runId, targetRepoDir);
  const saved = await progressStore.save(initial);
  return { progress: saved, resumed: false };
}

function formatWriterPrompt(item: MutationWorkItem): string {
  return [
    "Handle this single mutation testing work item and call run_tirion_for_mutant:",
    `itemId: ${item.id}`,
    `filePath: ${item.filePath}`,
    `line: ${item.line}`,
    `column: ${item.column}`,
    `kind: ${item.kind}`,
    `original: ${item.original}`,
    `mutated: ${item.mutated}`,
    `snippet: ${item.snippet}`
  ].join("\n");
}

function describeScoutOutcome(status: ScoutOutcomeStatus): string {
  switch (status) {
    case "killed":
      return "Tests failed after applying mutant.";
    case "survived":
      return "Tests passed after applying mutant.";
    case "timeout":
      return "Test run exceeded timeout.";
    case "error":
      return "Test command failed to spawn (runner error).";
  }
}

async function describeWriterFailure(label: string, error: unknown): Promise<string> {
  const detail = error instanceof Error ? error.message : String(error);
  return `${label} workflow failed: ${detail}`;
}

export async function runBugDrill(options: RunBugDrillOptions): Promise<RunBugDrillSummary> {
  const resume = options.resume ?? true;
  const progressStore = new ProgressStore(options.runsDir);

  const { progress: initialProgress, resumed } = await resolveStartingProgress(
    progressStore,
    options.runId,
    options.targetRepoDir,
    resume
  );

  let progress = initialProgress;

  // Crash safety: if we crashed while leaving a file mutated, restore it now.
  progress = await restorePendingMutantIfAny({
    progress,
    progressStore,
    targetRepoDir: options.targetRepoDir,
    runsDir: options.runsDir
  });

  const logger = new RunLogger({ runsDir: options.runsDir, runId: progress.runId });

  await logger.log(
    "system",
    "run.start",
    resumed ? "Resuming BugDrill run from saved progress." : "Starting new BugDrill run.",
    {
      data: {
        resumed,
        targetRepoDir: options.targetRepoDir,
        scoutCompleted: progress.scoutCompleted,
        completedCount: progress.completedItemIds.length,
        totalWorkItems: progress.workItems.length
      }
    }
  );

  // When resuming with scout already finished, make that explicit in the log.
  if (progress.scoutCompleted) {
    await logger.log(
      "scout",
      "scout.skipped",
      "Scout phase already completed; skipping scout phase."
    );
  }

  // Baseline test run on clean code (before mutating anything).
  if (!progress.scoutCompleted && progress.baselineTests === undefined) {
    const baselineResult = await runTestCommandOnce({
      testCommand: options.testCommand,
      testTimeoutSec: options.testTimeoutSec,
      cwd: options.targetRepoDir
    });

    progress = await progressStore.save({
      ...progress,
      baselineTests: {
        command: options.testCommand,
        outcome: baselineResult.outcome,
        durationMs: baselineResult.durationMs,
        completedAt: new Date().toISOString()
      }
    });

    await logger.log("scout", "baseline.complete", "Baseline tests finished on clean code.", {
      data: {
        outcome: baselineResult.outcome,
        durationMs: baselineResult.durationMs
      }
    });

    if (baselineResult.outcome !== "survived") {
      await logger.log(
        "scout",
        "baseline.fail",
        "baseline tests fail - fix the target's tests first",
        { level: "error", data: { outcome: baselineResult.outcome, durationMs: baselineResult.durationMs } }
      );
      await logger.flush();
      throw new Error("baseline tests fail - fix the target's tests first");
    }
  }

  const baselineDurationMs = progress.baselineTests?.durationMs ?? 0;
  const effectiveTestTimeoutSec = Math.max(
    options.testTimeoutSec,
    Math.ceil((baselineDurationMs * 3) / 1000)
  );

  let scoutRan = false;
  const skippedItemIds: string[] = [];
  const processedItemIds: string[] = [];

  const tools = createBugDrillTools({
    targetDir: options.targetRepoDir,
    runsDir: options.runsDir,
    onOutcomeRecorded: async (writerMutationOutcome: MutationOutcome) => {
      // Writer tool result: update writer fields for the corresponding work item.
      const item = progress.workItems.find((w) => w.id === writerMutationOutcome.itemId);
      if (!item) {
        throw new Error(`Writer reported outcome for unknown itemId: ${writerMutationOutcome.itemId}`);
      }

      progress = await progressStore.recordWriterOutcome(progress, item, {
        writerStatus: writerMutationOutcome.writerStatus ?? "completed",
        summary: writerMutationOutcome.summary ?? "",
        suggestedTest: writerMutationOutcome.suggestedTest ?? "",
        ...(writerMutationOutcome.tirionSessionId !== undefined ? { tirionSessionId: writerMutationOutcome.tirionSessionId } : {}),
        ...(writerMutationOutcome.tirionCost !== undefined ? { tirionCost: writerMutationOutcome.tirionCost } : {}),
        ...(writerMutationOutcome.generatedTestFilePath !== undefined
          ? { generatedTestFilePath: writerMutationOutcome.generatedTestFilePath }
          : {})
      });

      await logger.log("writer", "tool.run_tirion_for_mutant", `Saved Tirion-backed Writer output for ${writerMutationOutcome.itemId}.`, {
        data: {
          itemId: writerMutationOutcome.itemId,
          writerStatus: writerMutationOutcome.writerStatus ?? "completed",
          generatedTestFilePath: writerMutationOutcome.generatedTestFilePath
        }
      });
    }
  });

  const agents = createBugDrillAgents(options.provider.id, tools);
  const runner = createBugDrillWorkflowRunner({ provider: options.provider, agents, tools });

  // --- Scout (real mutation test execution) ---
  if (!progress.scoutCompleted) {
    scoutRan = true;
    const scanItems = await scanDirectoryForMutations(
      options.targetRepoDir,
      options.sourceGlobs,
      options.maxMutantsPerNight
    );

    progress = await progressStore.setWorkItems(progress, scanItems);
    await logger.log("scout", "scout.start", `Testing ${scanItems.length} mutant(s).`, {
      data: { count: scanItems.length }
    });

    const outcomesById = new Map<string, MutationOutcome>();
    for (const o of progress.outcomes) outcomesById.set(o.itemId, o);

    for (const item of progress.workItems) {
      if (outcomesById.has(item.id)) continue;

      await logger.log(
        "scout",
        "mutant.item.start",
        `Applying mutant ${item.id} (${item.filePath}:${item.line}:${item.column})`,
        {
          data: { itemId: item.id, kind: item.kind, original: item.original, mutated: item.mutated }
        }
      );

      const { progress: nextProgress, status } = await applyMutantAndTest({
        progress,
        progressStore,
        runsDir: options.runsDir,
        targetRepoDir: options.targetRepoDir,
        item,
        testCommand: options.testCommand,
        testTimeoutSec: effectiveTestTimeoutSec
      });

      progress = nextProgress;

      if (status === "error") {
        await logger.log(
          "scout",
          "mutant.error",
          `Aborting scout: testCommand failed to spawn for mutant ${item.id}.`,
          {
            level: "error",
            data: { itemId: item.id, testCommand: options.testCommand }
          }
        );
        throw new Error(`Test command failed to spawn for mutant ${item.id}. Aborting scout.`);
      }

      const scoutOutcome: MutationOutcome = {
        itemId: item.id,
        filePath: item.filePath,
        line: item.line,
        scoutStatus: status,
        scoutSummary: describeScoutOutcome(status),
        completedAt: new Date().toISOString()
      };

      progress = await progressStore.recordScoutOutcome(progress, scoutOutcome);
      outcomesById.set(item.id, scoutOutcome);

      await logger.log(
        "scout",
        `mutant.${status}`,
        `Mutant ${item.id} ${status.toUpperCase()}.`,
        {
          data: { itemId: item.id, status }
        }
      );

      await options.onAfterStep?.(`scout:${status}:${item.id}`, progress);
    }

    progress = await progressStore.markScoutCompleted(progress);
    await logger.log("scout", "scout.completed", "Scout phase completed.", {
      data: { outcomes: progress.outcomes.length }
    });
    await options.onAfterStep?.("scout", progress);
  }

  if (options.scoutOnly === true) {
    const survivedIds = progress.workItems
      .filter((w) => progress.outcomes.find((o) => o.itemId === w.id)?.scoutStatus === "survived")
      .map((w) => w.id);

    const remainingItemIds = survivedIds.filter((id) => !progress.completedItemIds.includes(id));
    await logger.flush();
    return {
      runId: progress.runId,
      resumed,
      scoutRan,
      skippedItemIds,
      processedItemIds,
      remainingItemIds,
      progress,
      logFilePath: logger.logFilePath
    };
  }

  // --- Writer phase (only SURVIVED mutants) ---
  const survivedItems = progress.workItems.filter(
    (w) => progress.outcomes.find((o) => o.itemId === w.id)?.scoutStatus === "survived"
  );

  const completedSet = new Set(progress.completedItemIds);
  const maxItemsPerRun = options.maxItemsPerRun ?? Number.POSITIVE_INFINITY;

  for (const item of survivedItems) {
    if (completedSet.has(item.id)) {
      skippedItemIds.push(item.id);
      await logger.log("writer", "writer.item.skipped", `Skipping already completed item ${item.id}.`, {
        data: { itemId: item.id, filePath: item.filePath, line: item.line }
      });
      continue;
    }

    if (processedItemIds.length >= maxItemsPerRun) {
      await logger.log("writer", "writer.limit.reached", `Reached maxItemsPerRun (${maxItemsPerRun}); stopping.`, {
        data: { processedCount: processedItemIds.length }
      });
      break;
    }

    await logger.log("writer", "writer.item.start", `Handling survived mutant ${item.id}.`, {
      data: { itemId: item.id, filePath: item.filePath, line: item.line, kind: item.kind }
    });

    const writerWorkflow = createWriterWorkflow(agents.writer);

    const writerResult = await runner.run(writerWorkflow.workflow, {
      input: formatWriterPrompt(item),
      sessionId: `${progress.runId}:writer:${item.id}`
    });

    if (writerResult.status !== "succeeded") {
      const errorMessage = await describeWriterFailure("Writer", writerResult);
      await logger.log("writer", "writer.item.failed", errorMessage, {
        level: "error",
        data: { itemId: item.id }
      });

      progress = await progressStore.recordWriterOutcome(progress, item, {
        writerStatus: "failed",
        summary: `Writer failed to complete item ${item.id}`,
        suggestedTest: ""
      });

      processedItemIds.push(item.id);
      await options.onAfterStep?.(`writer:${item.id}`, progress);
      continue;
    }

    // If the writer tool wasn’t called for some reason, persist a minimal writer outcome.
    if (!progress.outcomes.find((o) => o.itemId === item.id && o.writerStatus !== undefined)) {
      // For survived mutants, we require Writer to delegate to Tirion and record its metadata.
      // If the workflow completed without calling the Tirion-backed tool, mark this item failed.
      progress = await progressStore.recordWriterOutcome(progress, item, {
        writerStatus: "failed",
        summary: `Writer completed workflow without recording Tirion output for item ${item.id}`,
        suggestedTest: ""
      });
      await logger.log("writer", "writer.item.failed", `Writer did not record Tirion output for ${item.id}.`, {
        level: "error",
        data: { itemId: item.id }
      });
    }

    completedSet.add(item.id);
    processedItemIds.push(item.id);
    await logger.log("writer", "writer.item.completed", `Completed writer output for ${item.id}.`, {
      data: { itemId: item.id, completedCount: completedSet.size, totalSurvived: survivedItems.length }
    });

    await options.onAfterStep?.(`writer:${item.id}`, progress);
  }

  const remainingItemIds = survivedItems
    .filter((item) => !progress.completedItemIds.includes(item.id))
    .map((item) => item.id);

  await logger.log("system", "run.finished", "BugDrill run finished.", {
    data: {
      finished: progress.finished,
      processedCount: processedItemIds.length,
      skippedCount: skippedItemIds.length,
      remainingCount: remainingItemIds.length
    }
  });

  await logger.flush();

  return {
    runId: progress.runId,
    resumed,
    scoutRan,
    skippedItemIds,
    processedItemIds,
    remainingItemIds,
    progress,
    logFilePath: logger.logFilePath
  };
}

export type { RunBugDrillOptions as BugDrillRunOptions };
