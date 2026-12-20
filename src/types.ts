import type { AgentWorkflowCheckpoint, AgentWorkflowStepResult } from "@future-agi/omega-core";

export type MutationKind =
  | "comparison"
  | "logical"
  | "boolean_literal"
  | "arithmetic";

export interface MutationWorkItem {
  readonly id: string;
  readonly filePath: string;
  readonly line: number;
  readonly column: number;
  readonly kind: MutationKind;
  readonly original: string;
  readonly mutated: string;
  readonly snippet: string;
}

export type MutationResultStatus = "completed" | "failed";

export interface MutationOutcome {
  readonly itemId: string;
  readonly filePath: string;
  readonly line: number;
  readonly status: MutationResultStatus;
  readonly summary: string;
  readonly suggestedTest: string;
  readonly completedAt: string;
}

export interface BugDrillProgress {
  readonly version: 1;
  readonly runId: string;
  readonly targetDir: string;
  readonly scoutCompleted: boolean;
  readonly scoutCompletedAt?: string;
  readonly workItems: readonly MutationWorkItem[];
  readonly completedItemIds: readonly string[];
  readonly outcomes: readonly MutationOutcome[];
  readonly lastUpdatedAt: string;
  readonly finished: boolean;
}

export type LogLevel = "info" | "warn" | "error";

export interface BugDrillLogEntry {
  readonly timestamp: string;
  readonly level: LogLevel;
  readonly runId: string;
  readonly agent: "system" | "scout" | "writer" | "scheduler";
  readonly step: string;
  readonly message: string;
  readonly data?: Record<string, unknown>;
}

export interface SavedWorkflowCheckpoint {
  readonly workflowId: string;
  readonly workflowRunId: string;
  readonly traceId?: string;
  readonly savedAt: string;
  readonly checkpoint: AgentWorkflowCheckpoint;
  readonly steps: readonly AgentWorkflowStepResult[];
  readonly checkpoints: readonly AgentWorkflowCheckpoint[];
}

export interface BugDrillConfig {
  readonly modelSpec: string;
  readonly targetDir: string;
  readonly runsDir: string;
  readonly scheduleFile: string;
}
