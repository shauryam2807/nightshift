import { createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";
import { loadConfig } from "./config.js";
import { ProgressStore } from "./persistence.js";
import { runBugDrill } from "./runner.js";
import { loadScheduleFile, runNightlyTick } from "./scheduler.js";

function createModelProvider(modelSpec: string): ModelProvider {
  return createProviderFromModel(modelSpec);
}

async function runCli(argv: readonly string[]): Promise<void> {
  const command = argv[0] ?? "run";
  const config = loadConfig();

  if (command === "status") {
    const progressStore = new ProgressStore(config.runsDir);
    const progress = await progressStore.load();
    if (progress === undefined) {
      console.log("No saved BugDrill progress found.");
      return;
    }
    const remaining = progress.workItems.length - progress.completedItemIds.length;
    console.log(
      JSON.stringify(
        {
          runId: progress.runId,
          scoutCompleted: progress.scoutCompleted,
          totalItems: progress.workItems.length,
          completedItems: progress.completedItemIds.length,
          remainingItems: remaining,
          finished: progress.finished,
          lastUpdatedAt: progress.lastUpdatedAt
        },
        null,
        2
      )
    );
    return;
  }

  const provider = createModelProvider(config.modelSpec);

  if (command === "tick") {
    const schedules = await loadScheduleFile(config.scheduleFile);
    const result = await runNightlyTick({
      runsDir: config.runsDir,
      provider,
      schedules,
      force: argv.includes("--force")
    });
    console.log(
      `Nightly tick complete: queued=${result.receipt.counts.queued} alreadyQueued=${result.receipt.counts.alreadyQueued} dispatched=${result.dispatched}`
    );
    return;
  }

  const scoutOnly = command === "scout";
  const summary = await runBugDrill({
    provider,
    targetRepoDir: config.targetRepoDir,
    sourceGlobs: config.sourceGlobs,
    testCommand: config.testCommand,
    testTimeoutSec: config.testTimeoutSec,
    maxMutantsPerNight: config.maxMutantsPerNight,
    runsDir: config.runsDir,
    scoutOnly,
    resume: !argv.includes("--fresh")
  });

  console.log(
    `BugDrill ${summary.resumed ? "resumed" : "started"} (${summary.runId}): scoutRan=${summary.scoutRan} processed=${summary.processedItemIds.length} skipped=${summary.skippedItemIds.length} remaining=${summary.remainingItemIds.length}`
  );
  console.log(`Log: ${summary.logFilePath}`);
}

runCli(process.argv.slice(2)).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`BugDrill failed: ${message}`);
  process.exitCode = 1;
});
