import { randomUUID } from "node:crypto";
import type {
  AgentWorkflowCheckpoint,
  AgentWorkflowRunOutput,
  AgentWorkflowStepResult,
  ModelProvider
} from "@future-agi/omega-core";
import {
  createBugDrillAgents,
  createBugDrillTools,
  createBugDrillWorkflowRunner,
  createScoutWorkflow,
  createWriterWorkflow
} from "./agents.js";
import { RunLogger } from "./logger.js";
import { CheckpointStore, ProgressStore, createInitialProgress } from "./persistence.js";
import type { BugDrillProgress, MutationOutcome, MutationWorkItem } from "./types.js";

export interface RunBugDrillOptions {
  readonly provider: ModelProvider;
  readonly targetDir: string;
  readonly runsDir: string;
  readonly runId?: string;
  readonly maxItems?: number;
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
  targetDir: string,
  resume: boolean
): Promise<{ progress: BugDrillProgress; resumed: boolean }> {
  if (resume) {
    const existing = await progressStore.load();
    if (existing !== undefined) {
      return { progress: existing, resumed: true };
    }
  }

  const runId = requestedRunId ?? `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 6)}`;
  const initial = createInitialProgress(runId, targetDir);
  const saved = await progressStore.save(initial);
  return { progress: saved, resumed: false };
}

function formatWriterPrompt(item: MutationWorkItem): string {
  return [
    "Handle this single mutation testing work item and call record_mutation_result:",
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

function describeWorkflowFailure(label: string, result: AgentWorkflowRunOutput): string {
  const failedStep = result.steps.find((step) => step.status === "failed");
  const detail = failedStep?.error ?? result.statusReason ?? result.stopReason;
  return detail ? `${label} workflow failed (${result.status}): ${detail}` : `${label} workflow ended with status ${result.status}`;
}

function createFallbackOutcome(item: MutationWorkItem, errorMessage: string): MutationOutcome {
  return {
    itemId: item.id,
    filePath: item.filePath,
    line: item.line,
    status: "failed",
    summary: `Writer failed to complete item: ${errorMessage}`,
    suggestedTest: "",
    completedAt: new Date().toISOString()
  };
}

export async function runBugDrill(options: RunBugDrillOptions): Promise<RunBugDrillSummary> {
  const resume = options.resume ?? true;
  const progressStore = new ProgressStore(options.runsDir);
  const checkpointStore = new CheckpointStore(options.runsDir);
  const { progress: initialProgress, resumed } = await resolveStartingProgress(
    progressStore,
    options.runId,
    options.targetDir,
    resume
  );

  let progress = initialProgress;
  const logger = new RunLogger({ runsDir: options.runsDir, runId: progress.runId });

  await logger.log("system", "run.start", resumed ? "Resuming BugDrill run from saved progress." : "Starting new BugDrill run.", {
    data: {
      resumed,
      targetDir: options.targetDir,
      scoutCompleted: progress.scoutCompleted,
      completedCount: progress.completedItemIds.length,
      totalWorkItems: progress.workItems.length
    }
  });

  let scoutRan = false;
  let lastDiscoveredItems: MutationWorkItem[] = [];
  let lastRecordedOutcome: MutationOutcome | undefined;
  const skippedItemIds: string[] = [];
  const processedItemIds: string[] = [];

  const tools = createBugDrillTools({
    targetDir: options.targetDir,
    onItemsDiscovered: async (items) => {
      lastDiscoveredItems = [...items];
      await logger.log("scout", "tool.scan_mutation_targets", `Discovered ${items.length} mutation candidate(s).`, {
        data: { count: items.length }
      });
    },
    onOutcomeRecorded: async (outcome) => {
      lastRecordedOutcome = outcome;
      progress = await progressStore.recordWriterOutcome(progress, outcome);
      await logger.log("writer", "tool.record_mutation_result", `Saved outcome for ${outcome.itemId}.`, {
        data: { itemId: outcome.itemId, status: outcome.status, filePath: outcome.filePath, line: outcome.line }
      });
    }
  });

  const agents = createBugDrillAgents(options.provider.id, tools);
  const runner = createBugDrillWorkflowRunner({
    provider: options.provider,
    agents,
    tools,
    onCheckpoint: async (checkpoint: AgentWorkflowCheckpoint, context) => {
      await checkpointStore.save({
        workflowId: context.workflowId,
        workflowRunId: context.workflowRunId,
        traceId: context.traceId,
        savedAt: new Date().toISOString(),
        checkpoint,
        steps: [] as readonly AgentWorkflowStepResult[],
        checkpoints: [checkpoint]
      });
      await logger.log("system", "checkpoint.saved", `Saved checkpoint ${checkpoint.id} (${checkpoint.phase}).`, {
        data: {
          workflowId: context.workflowId,
          workflowRunId: context.workflowRunId,
          phase: checkpoint.phase,
          superstep: checkpoint.superstep
        }
      });
    },
    onEvent: async (event) => {
      await logger.log("system", `workflow.${event.type}`, `Workflow event ${event.type}`, {
        data: {
          workflowId: event.workflowId,
          workflowRunId: event.workflowRunId,
          ...(event.nodeId === undefined ? {} : { nodeId: event.nodeId }),
          ...(event.superstep === undefined ? {} : { superstep: event.superstep })
        }
      });
    }
  });

  if (progress.scoutCompleted) {
    await logger.log("scout", "scout.skipped", "Scout already completed in saved state; skipping re-scan.", {
      data: { workItems: progress.workItems.length }
    });
  } else {
    scoutRan = true;
    lastDiscoveredItems = [];
    const maxItems = options.maxItems ?? 50;
    const scoutWorkflow = createScoutWorkflow(agents.scout);
    await logger.log("scout", "scout.start", "Starting Scout agent to list mutation work items.", {
      data: { maxItems }
    });

    const scoutResult = await runner.run(scoutWorkflow.workflow, {
      input: `Scan the target directory and call scan_mutation_targets with maxItems=${maxItems}.`,
      sessionId: `${progress.runId}:scout`
    });

    if (scoutResult.status !== "succeeded") {
      const errorMessage = describeWorkflowFailure("Scout", scoutResult);
      await logger.log("scout", "scout.failed", errorMessage, { level: "error" });
      throw new Error(errorMessage);
    }

    progress = await progressStore.recordScoutResult(progress, lastDiscoveredItems);
    await logger.log("scout", "scout.completed", `Scout persisted ${progress.workItems.length} work item(s).`, {
      data: { count: progress.workItems.length }
    });
    await options.onAfterStep?.("scout", progress);
  }

  if (options.scoutOnly === true) {
    const completedSet = new Set(progress.completedItemIds);
    const remainingItemIds = progress.workItems
      .filter((item) => !completedSet.has(item.id))
      .map((item) => item.id);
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

  const writerWorkflow = createWriterWorkflow(agents.writer);
  const completedIds = new Set(progress.completedItemIds);
  const maxItemsPerRun = options.maxItemsPerRun ?? Number.POSITIVE_INFINITY;

  for (const item of progress.workItems) {
    if (completedIds.has(item.id)) {
      skippedItemIds.push(item.id);
      await logger.log("writer", "writer.item.skipped", `Skipping already completed item ${item.id}.`, {
        data: { itemId: item.id, filePath: item.filePath, line: item.line }
      });
      continue;
    }

    if (processedItemIds.length >= maxItemsPerRun) {
      await logger.log("writer", "writer.limit.reached", `Reached maxItemsPerRun (${maxItemsPerRun}); stopping cleanly.`, {
        data: { processedCount: processedItemIds.length }
      });
      break;
    }

    lastRecordedOutcome = undefined;
    await logger.log("writer", "writer.item.start", `Handling item ${item.id} (${item.filePath}:${item.line}).`, {
      data: { itemId: item.id, kind: item.kind, original: item.original, mutated: item.mutated }
    });

    const writerResult = await runner.run(writerWorkflow.workflow, {
      input: formatWriterPrompt(item),
      sessionId: `${progress.runId}:writer:${item.id}`
    });

    if (writerResult.status !== "succeeded") {
      const errorMessage = describeWorkflowFailure("Writer", writerResult);
      await logger.log("writer", "writer.item.failed", errorMessage, {
        level: "error",
        data: { itemId: item.id }
      });
      const failedOutcome = createFallbackOutcome(item, errorMessage);
      progress = await progressStore.recordWriterOutcome(progress, failedOutcome);
      throw new Error(errorMessage);
    }

    if (lastRecordedOutcome === undefined) {
      const fallbackOutcome: MutationOutcome = {
        itemId: item.id,
        filePath: item.filePath,
        line: item.line,
        status: "completed",
        summary: `Writer completed item ${item.id}`,
        suggestedTest: typeof writerResult.output === "string" ? writerResult.output : JSON.stringify(writerResult.output),
        completedAt: new Date().toISOString()
      };
      progress = await progressStore.recordWriterOutcome(progress, fallbackOutcome);
      await logger.log("writer", "writer.item.persisted", `Persisted Writer output for ${item.id}.`, {
        data: { itemId: item.id }
      });
    }

    completedIds.add(item.id);
    processedItemIds.push(item.id);
    await logger.log("writer", "writer.item.completed", `Completed item ${item.id}.`, {
      data: { itemId: item.id, completedCount: completedIds.size, totalCount: progress.workItems.length }
    });
    await options.onAfterStep?.(`writer:${item.id}`, progress);
  }

  const remainingItemIds = progress.workItems
    .filter((item) => !completedIds.has(item.id))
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
