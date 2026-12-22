import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("respects env overrides and bugdrill.config.json defaults", () => {
    const cfg = loadConfig(
      {
        OMEGA_MODEL: "openai:gpt-4o-mini",
        BUGDRILL_TARGET_REPO_DIR: "./some-target",
        BUGDRILL_SOURCE_GLOBS: '["src/**/*.ts"]',
        BUGDRILL_TEST_COMMAND: "npx vitest run",
        BUGDRILL_TEST_TIMEOUT_SEC: "7",
        BUGDRILL_MAX_MUTANTS_PER_NIGHT: "11",
        BUGDRILL_RUNS_DIR: "./some-runs",
        BUGDRILL_SCHEDULE_FILE: "./some-schedule.json"
      } as NodeJS.ProcessEnv,
      process.cwd()
    );

    expect(cfg.modelSpec).toBe("openai:gpt-4o-mini");
    expect(cfg.targetRepoDir.endsWith("some-target")).toBe(true);
    expect(cfg.sourceGlobs).toEqual(["src/**/*.ts"]);
    expect(cfg.testCommand).toBe("npx vitest run");
    expect(cfg.testTimeoutSec).toBe(7);
    expect(cfg.maxMutantsPerNight).toBe(11);
    expect(cfg.runsDir.endsWith("some-runs")).toBe(true);
    expect(cfg.scheduleFile.endsWith("some-schedule.json")).toBe(true);
  });
});
