import path from "node:path";
import type { BugDrillConfig } from "./types.js";

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): BugDrillConfig {
  const modelSpec = env.OMEGA_MODEL?.trim() || "openai:gpt-4o-mini";
  const targetDir = path.resolve(cwd, env.BUGDRILL_TARGET_DIR?.trim() || "./src");
  const runsDir = path.resolve(cwd, env.BUGDRILL_RUNS_DIR?.trim() || "./runs");
  const scheduleFile = path.resolve(cwd, env.BUGDRILL_SCHEDULE_FILE?.trim() || "./nightly.schedule.json");

  return {
    modelSpec,
    targetDir,
    runsDir,
    scheduleFile
  };
}
