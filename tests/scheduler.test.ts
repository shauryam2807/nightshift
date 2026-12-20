import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@future-agi/omega-core/testing";
import type { OmegaDurableTaskSchedule } from "@future-agi/omega-core";
import { runNightlyTick } from "../src/scheduler.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bugdrill-sched-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("nightly scheduler", () => {
  it("queues a due epoch once and suppresses duplicates on repeated ticks", async () => {
    const runsDir = await makeTempDir();
    const provider = functionModel({
      id: "scripted:scheduler",
      respond: () => "Scheduled epoch confirmed."
    });

    const schedules: readonly OmegaDurableTaskSchedule[] = [
      {
        protocol: "omega-durable-task-schedule/v0",
        scheduleId: "bugdrill-nightly-schedule",
        taskId: "bugdrill-overnight-mutation-testing",
        cadence: "daily",
        epochPrefix: "bugdrill"
      }
    ];

    const fixedNow = "2026-12-20T02:00:00.000Z";

    const firstTick = await runNightlyTick({
      runsDir,
      provider,
      schedules,
      now: fixedNow
    });

    expect(firstTick.receipt.counts.queued).toBe(1);
    expect(firstTick.receipt.counts.alreadyQueued).toBe(0);
    expect(firstTick.dispatched).toBe(1);

    const secondTick = await runNightlyTick({
      runsDir,
      provider,
      schedules,
      now: fixedNow
    });

    expect(secondTick.receipt.counts.queued).toBe(0);
    expect(secondTick.receipt.counts.alreadyQueued).toBe(1);
    expect(secondTick.dispatched).toBe(0);
  });
});
