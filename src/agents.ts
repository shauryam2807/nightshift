import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agent,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStepResult,
  type ModelProvider,
  type OmegaAgent,
  type OmegaWorkflow,
  type ToolDefinition
} from "@future-agi/omega-core";
import { scanDirectoryForMutations } from "./scanner.js";
import type { MutationOutcome, MutationWorkItem } from "./types.js";

export interface BugDrillToolContext {
  readonly targetDir: string;
  readonly onItemsDiscovered?: (items: readonly MutationWorkItem[]) => Promise<void> | void;
  readonly onOutcomeRecorded?: (outcome: MutationOutcome) => Promise<void> | void;
}

export interface BugDrillTools {
  readonly scanMutationTargets: ToolDefinition;
  readonly recordMutationResult: ToolDefinition;
}

export function createBugDrillTools(context: BugDrillToolContext): BugDrillTools {
  const scanMutationTargets = tool({
    name: "scan_mutation_targets",
    description:
      "Scan the target source directory and list deterministic mutation testing work items.",
    inputSchema: {
      type: "object",
      properties: {
        maxItems: {
          type: "number",
          description: "Maximum number of mutation candidates to list."
        }
      },
      additionalProperties: false
    },
    execute: async (input) => {
      const rawMax =
        input !== null && typeof input === "object" && "maxItems" in input
          ? input.maxItems
          : undefined;
      const maxItems = typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0
        ? Math.min(Math.floor(rawMax), 200)
        : 50;

      const items = await scanDirectoryForMutations(context.targetDir, ["**/*.ts", "**/*.tsx"], maxItems);
      await context.onItemsDiscovered?.(items);
      return {
        targetDir: context.targetDir,
        count: items.length,
        items: items.map((item) => ({
          id: item.id,
          filePath: item.filePath,
          line: item.line,
          column: item.column,
          kind: item.kind,
          original: item.original,
          mutated: item.mutated,
          snippet: item.snippet
        }))
      };
    }
  });

  const recordMutationResult = tool({
    name: "record_mutation_result",
    description:
      "Persist the outcome and suggested regression test for a single mutation testing work item.",
    inputSchema: {
      type: "object",
      properties: {
        itemId: { type: "string", description: "Unique mutation work item id." },
        filePath: { type: "string", description: "Relative file path of the mutant." },
        line: { type: "number", description: "1-based source line number." },
        status: { type: "string", enum: ["completed", "failed"] },
        summary: { type: "string", description: "Short summary of how to kill this mutant." },
        suggestedTest: { type: "string", description: "Concise vitest assertion sketch." }
      },
      required: ["itemId", "filePath", "line", "status", "summary", "suggestedTest"],
      additionalProperties: false
    },
    execute: async (input) => {
      const record = input as Record<string, unknown>;
      const writerStatus = record.status === "failed" ? "failed" : "completed";
      const nowIso = new Date().toISOString();
      const outcome: MutationOutcome = {
        itemId: String(record.itemId),
        filePath: String(record.filePath),
        line: typeof record.line === "number" ? record.line : 0,
  
        // Writer only runs for SURVIVED mutants; the scout phase already decided
        // this, but Writer doesn’t have that information here.
        scoutStatus: "survived",
        scoutSummary: "Survived during scout mutation test run.",
        completedAt: nowIso,

        writerStatus,
        summary: String(record.summary),
        suggestedTest: String(record.suggestedTest),
        writerCompletedAt: nowIso
      };

      await context.onOutcomeRecorded?.(outcome);
      return {
        saved: true,
        itemId: outcome.itemId,
        writerStatus: outcome.writerStatus ?? "completed",
        completedAt: outcome.writerCompletedAt ?? outcome.completedAt
      };
    }
  });

  return { scanMutationTargets, recordMutationResult };
}

export interface BugDrillAgents {
  readonly scout: OmegaAgent;
  readonly writer: OmegaAgent;
}

export function createBugDrillAgents(model: string, tools: BugDrillTools): BugDrillAgents {
  const scout = agent({
    id: "scout",
    name: "Scout",
    model,
    description: "Discovers and lists mutation testing work items in the target codebase.",
    instructions: [
      "You are Scout, Agent 1 in BugDrill's overnight mutation testing pipeline.",
      "Call the scan_mutation_targets tool to discover candidate mutations in the target directory.",
      "Respond with a concise JSON summary containing the discovered count and item IDs."
    ].join(" "),
    tools: [tools.scanMutationTargets]
  });

  const writer = agent({
    id: "writer",
    name: "Writer",
    model,
    description: "Processes exactly one mutation testing work item at a time and records its test plan.",
    instructions: [
      "You are Writer, Agent 2 in BugDrill's overnight mutation testing pipeline.",
      "Handle only the single mutation work item provided in the prompt.",
      "Design a concise vitest assertion that kills the mutant and call record_mutation_result to save it.",
      "Respond concisely with the saved itemId and status."
    ].join(" "),
    tools: [tools.recordMutationResult]
  });

  return { scout, writer };
}

export function createScoutWorkflow(scout: OmegaAgent): OmegaWorkflow {
  return defineWorkflow({
    id: "bugdrill-scout",
    name: "BugDrill Scout",
    description: "Lists mutation testing work items using the Scout agent.",
    steps: [
      inputStep("start"),
      agentStep("scout_scan", scout),
      outputStep("done")
    ]
  });
}

export function createWriterWorkflow(writer: OmegaAgent): OmegaWorkflow {
  return defineWorkflow({
    id: "bugdrill-writer-item",
    name: "BugDrill Writer Item",
    description: "Handles one mutation testing work item using the Writer agent.",
    steps: [
      inputStep("start"),
      agentStep("writer_handle_item", writer),
      outputStep("done")
    ]
  });
}

export interface CreateBugDrillRunnerOptions {
  readonly provider: ModelProvider;
  readonly agents: BugDrillAgents;
  readonly tools: BugDrillTools;
  readonly onCheckpoint?: (
    checkpoint: AgentWorkflowCheckpoint,
    context: {
      readonly workflowId: string;
      readonly workflowRunId: string;
      readonly traceId: string;
    }
  ) => Promise<void> | void;
  readonly onEvent?: (event: {
    readonly type: string;
    readonly workflowId: string;
    readonly workflowRunId: string;
    readonly nodeId?: string;
    readonly superstep?: number;
  }) => Promise<void> | void;
}

export function createBugDrillWorkflowRunner(options: CreateBugDrillRunnerOptions): AgentWorkflowRunner {
  const providers = new ProviderRegistry();
  providers.register(options.provider);

  const toolRegistry = new ToolRegistry();
  toolRegistry.register(options.tools.scanMutationTargets);
  toolRegistry.register(options.tools.recordMutationResult);

  const runtime = new OmegaRuntime({ providers, tools: toolRegistry });
  const checkpointHook = options.onCheckpoint;
  const eventHook = options.onEvent;

  return new AgentWorkflowRunner({
    runtime,
    agents: [options.agents.scout.spec, options.agents.writer.spec],
    durability: "sync",
    ...(checkpointHook === undefined
      ? {}
      : {
          onCheckpoint: async (checkpoint, context) => {
            await checkpointHook(checkpoint, context);
          }
        }),
    ...(eventHook === undefined
      ? {}
      : {
          onEvent: async (event) => {
            await eventHook({
              type: event.kind,
              workflowId: event.workflowId,
              workflowRunId: event.workflowRunId,
              ...(event.nodeId === undefined ? {} : { nodeId: event.nodeId }),
              ...(event.superstep === undefined ? {} : { superstep: event.superstep })
            });
          }
        })
  });
}

export interface ResumeWorkflowParams {
  readonly runner: AgentWorkflowRunner;
  readonly workflow: OmegaWorkflow;
  readonly prompt: string;
  readonly checkpoint: AgentWorkflowCheckpoint;
  readonly previousSteps: readonly AgentWorkflowStepResult[];
  readonly previousCheckpoints: readonly AgentWorkflowCheckpoint[];
  readonly runId: string;
}

export async function resumeBugDrillWorkflow(
  params: ResumeWorkflowParams
): Promise<AgentWorkflowRunOutput> {
  return params.runner.resume(
    params.workflow.workflow,
    { input: params.prompt, sessionId: params.runId },
    {
      checkpoint: params.checkpoint,
      previousSteps: params.previousSteps,
      previousCheckpoints: params.previousCheckpoints,
      runId: params.runId
    }
  );
}
