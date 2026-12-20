import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  DurableRunController,
  DurableRunDueTaskScheduler,
  DurableRunWorker,
  SqliteDurableRunStore,
  agent,
  createOmega,
  runDueOmegaDurableTaskSchedules,
  type ModelProvider,
  type OmegaDurableTaskDueRunReceipt,
  type OmegaDurableTaskSchedule
} from "@future-agi/omega-core";
import { RunLogger } from "./logger.js";
import { resolveSafePath } from "./security.js";

export interface NightlyTickOptions {
  readonly runsDir: string;
  readonly provider: ModelProvider;
  readonly schedules: readonly OmegaDurableTaskSchedule[];
  readonly now?: string;
  readonly force?: boolean;
  readonly databaseFileName?: string;
}

export interface NightlyTickResult {
  readonly receipt: OmegaDurableTaskDueRunReceipt;
  readonly dispatched: number;
  readonly stoppedReason: string;
  readonly databasePath: string;
}

export async function loadScheduleFile(filePath: string): Promise<OmegaDurableTaskSchedule[]> {
  const raw = await readFile(path.resolve(filePath), "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (Array.isArray(parsed)) {
    return parsed as OmegaDurableTaskSchedule[];
  }
  return [parsed as OmegaDurableTaskSchedule];
}

/**
 * Run one idempotent nightly scheduler tick backed by SQLite, following Omega cookbook 41.
 */
export async function runNightlyTick(options: NightlyTickOptions): Promise<NightlyTickResult> {
  const databasePath = resolveSafePath(options.runsDir, options.databaseFileName ?? "nightly.sqlite");
  const logger = new RunLogger({ runsDir: options.runsDir, runId: "scheduler", fileName: "scheduler.log.jsonl" });

  const app = createOmega({
    providers: [options.provider],
    agents: [
      agent({
        id: "bugdrill-nightly",
        name: "BugDrill Nightly Coordinator",
        model: options.provider.id,
        instructions:
          "Summarize the scheduled BugDrill overnight mutation testing run and confirm its epoch id."
      })
    ]
  });

  const store = await SqliteDurableRunStore.open(databasePath);
  try {
    const controller = new DurableRunController({
      runtime: app.runtime,
      store
    });

    const coordinator = app.getAgent("bugdrill-nightly");
    const scheduler = new DurableRunDueTaskScheduler({
      controller,
      resolveRun: (plan) => ({
        agent: coordinator,
        input: {
          input: `Run BugDrill schedule ${plan.scheduleId} task ${plan.taskId} epoch ${plan.nextEpochId}.`
        }
      })
    });

    const now = options.now ?? new Date().toISOString();
    const receipt = await runDueOmegaDurableTaskSchedules({
      schedules: options.schedules,
      queue: scheduler,
      now,
      ...(options.force === undefined ? {} : { force: options.force })
    });

    const worker = new DurableRunWorker({
      controller,
      workerId: "bugdrill-nightly-worker"
    });
    const workerResult = await worker.run();

    await logger.log("scheduler", "tick.completed", "Completed nightly scheduler tick.", {
      data: {
        now,
        queued: receipt.counts.queued,
        alreadyQueued: receipt.counts.alreadyQueued,
        skipped: receipt.counts.skipped,
        dispatched: workerResult.dispatched,
        stoppedReason: workerResult.stoppedReason
      }
    });
    await logger.flush();

    return {
      receipt,
      dispatched: workerResult.dispatched,
      stoppedReason: workerResult.stoppedReason,
      databasePath
    };
  } finally {
    store.close();
  }
}
