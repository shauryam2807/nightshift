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
import { runTirion } from "./tools/tirion.js";
import type { MutationOutcome, MutationWorkItem } from "./types.js";

import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";

export interface BugDrillToolContext {
  readonly targetDir: string;
  readonly runsDir: string;
  readonly onItemsDiscovered?: (items: readonly MutationWorkItem[]) => Promise<void> | void;
  readonly onOutcomeRecorded?: (outcome: MutationOutcome) => Promise<void> | void;
}

export interface BugDrillTools {
  readonly scanMutationTargets: ToolDefinition;
  /**
   * Writer step: for a single SURVIVED mutant, generate a regression test via headless Tirion.
   *
   * Tool is responsible for:
   * - writing runs/tasks/<mutantId>.md
   * - running Tirion with cwd = target repo
   * - persisting tirionSessionId/tirionCost/generatedTestFilePath in progress.json
   */
  readonly generateRegressionTestWithTirion: ToolDefinition;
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

  function parseGeneratedTestFilePath(finalText: string): string {
    // Preferred: final_text contains a JSON string/object produced by fake Tirion/tests.
    try {
      const parsed = JSON.parse(finalText) as unknown;
      if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        const v = obj.newTestFilePath ?? obj.testFilePath ?? obj.generatedTestFilePath;
        if (typeof v === "string" && v.trim().length > 0) return v;
      }
    } catch {
      // fall through
    }

    // Fallback: look for explicit key.
    const m = finalText.match(/newTestFilePath\s*[:=]\s*["']([^"']+)["']/i);
    if (m?.[1]) return String(m[1]);

    throw new Error(`Tirion final_text did not contain a parseable new test file path: ${finalText.slice(0, 500)}`);
  }

  const generateRegressionTestWithTirion = tool({
    name: "run_tirion_for_mutant",
    description:
      "For a single SURVIVED mutation work item, write a Tirion prompt under runs/tasks/<mutantId>.md, call headless Tirion to generate exactly one new Vitest regression test file, and persist the Tirion session_id/cost/generated test file path in progress.json.",
    inputSchema: {
      type: "object",
      properties: {
        itemId: { type: "string" },
        filePath: { type: "string" },
        line: { type: "number" },
        column: { type: "number" },
        kind: { type: "string" },
        original: { type: "string" },
        mutated: { type: "string" },
        snippet: { type: "string" }
      },
      required: ["itemId", "filePath", "line", "column", "kind", "original", "mutated", "snippet"],
      additionalProperties: false
    },
    execute: async (input) => {
      const record = input as Record<string, unknown>;

      const itemId = String(record.itemId);
      const filePath = String(record.filePath);
      const line = typeof record.line === "number" ? record.line : 0;
      const column = typeof record.column === "number" ? record.column : 0;
      const kind = String(record.kind);
      const original = String(record.original);
      const mutated = String(record.mutated);
      const snippet = String(record.snippet);

      const tasksDir = path.join(context.runsDir, "tasks");
      await mkdir(tasksDir, { recursive: true });

      const promptFile = path.join(tasksDir, `${itemId}.md`);
      const promptText = [
        `Mutant work item:
file: ${filePath}
line: ${line}
column: ${column}
kind: ${kind}
`,
        "Original code:",
        "```",
        original,
        "```",
        "Mutated code:",
        "```",
        mutated,
        "```",
        snippet.trim().length > 0 ? "Snippet:\n" + snippet : "",
        "Write ONE new test file that passes on the real code and fails if this change is made. Never edit source files or existing tests.",
        "Output the location of the new test file path in final_text as JSON: {\"newTestFilePath\": \"<path>\"}."
      ].filter((s) => s !== "").join("\n");

      await writeFile(promptFile, promptText, "utf8");

      const timeoutSecRaw = process.env.BUGDRILL_TIRION_TIMEOUT_SEC?.trim();
      const timeoutSec =
        timeoutSecRaw && Number.isFinite(Number(timeoutSecRaw)) && Number(timeoutSecRaw) > 0
          ? Math.floor(Number(timeoutSecRaw))
          : 120;

      const tirionResult = await runTirion({
        promptFile,
        cwd: context.targetDir,
        timeoutSec
      });

      const generatedTestFilePath = parseGeneratedTestFilePath(tirionResult.final_text);

      const nowIso = new Date().toISOString();
      const outcome: MutationOutcome = {
        itemId,
        filePath,
        line,

        scoutStatus: "survived",
        scoutSummary: "Survived during scout mutation test run.",
        completedAt: nowIso,

        writerStatus: "completed",
        summary: `Tirion generated regression test at ${generatedTestFilePath}.` ,
        suggestedTest: generatedTestFilePath,
        writerCompletedAt: nowIso,

        tirionSessionId: tirionResult.session_id,
        generatedTestFilePath,
        ...(tirionResult.cost !== undefined ? { tirionCost: tirionResult.cost } : {})
      };

      await context.onOutcomeRecorded?.(outcome);

      return {
        saved: true,
        itemId,
        tirionSessionId: tirionResult.session_id,
        generatedTestFilePath,
        ...(tirionResult.cost !== undefined ? { cost: tirionResult.cost } : {})
      };
    }
  });

  return { scanMutationTargets, generateRegressionTestWithTirion };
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
      "Design a concise vitest assertion that kills the mutant.",
      "Write the prompt under runs/tasks/<mutantId>.md and call run_tirion_for_mutant with the full work-item fields so that Tirion generates exactly ONE new test file and BugDrill persists the generated test file path (and Tirion session_id/cost) in progress.json.",
      "Respond concisely when the tool call completes."
    ].join(" "),
    tools: [tools.generateRegressionTestWithTirion]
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
  toolRegistry.register(options.tools.generateRegressionTestWithTirion);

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
