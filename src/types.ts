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

export type ScoutOutcomeStatus = "killed" | "survived" | "timeout" | "error";

export interface BaselineTestResult {
  readonly command: string;
  readonly outcome: ScoutOutcomeStatus;
  readonly durationMs: number;
  readonly completedAt: string;
}
export type WriterOutcomeStatus = "completed" | "failed";

export interface MutationOutcome {
  readonly itemId: string;
  readonly filePath: string;
  readonly line: number;

  // Determined by the real mutation test run.
  readonly scoutStatus: ScoutOutcomeStatus;
  readonly scoutSummary: string;
  readonly completedAt: string;

  // Determined by Writer (only called for SURVIVED mutants).
  readonly writerStatus?: WriterOutcomeStatus;
  readonly summary?: string;
  readonly suggestedTest?: string;
  readonly writerCompletedAt?: string;

  // Determined by Tirion (Writer delegates work to headless Tirion).
  readonly tirionSessionId?: string;
  readonly tirionCost?: number;
  readonly generatedTestFilePath?: string;
}

export interface BugDrillProgress {
  readonly version: 2;
  readonly runId: string;

  readonly targetRepoDir: string;

  // Scout phase (real mutation test execution)
  readonly scoutCompleted: boolean;
  readonly scoutCompletedAt?: string;

  readonly workItems: readonly MutationWorkItem[];

  // Writer phase (only for SURVIVED mutants)
  readonly completedItemIds: readonly string[];

  readonly outcomes: readonly MutationOutcome[];

  /** Baseline test result from running the target test command once on clean code. */
  readonly baselineTests?: BaselineTestResult;

  /** Crash-safety marker written before editing a file. Cleared after restore. */
  readonly pendingMutation?: {
    readonly marker: string;
    readonly filePath: string; // relative path in the target repo
    readonly itemId: string;
    /** Backup filename stored under runsDir when git restore is not available. */
    readonly backupFile?: string;
  };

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

  readonly targetRepoDir: string;
  readonly sourceGlobs: readonly string[];
  readonly testCommand: string;
  readonly testTimeoutSec: number;
  readonly maxMutantsPerNight: number;

  readonly runsDir: string;
  readonly scheduleFile: string;
}

export type MutationResultStatus = "completed" | "failed";

export interface BugDrillSummaryConfig {
  readonly enabled: boolean;
}

export interface BugDrillTestRunResult {
  readonly status: "killed" | "survived" | "timeout" | "error";
  readonly completedAt: string;
  readonly details?: string;
}

export type BugDrillWriterInput = {
  readonly itemId: string;
  readonly filePath: string;
  readonly line: number;
  readonly column: number;
  readonly kind: MutationKind;
  readonly original: string;
  readonly mutated: string;
  readonly snippet: string;
};

export type BugDrillScoutInput = BugDrillWriterInput;

export type ProgressFileMarker = string;
