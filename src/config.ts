import fs from "node:fs";
import path from "node:path";
import type { BugDrillConfig } from "./types.js";

const DEFAULT_CONFIG = {
  targetRepoDir: "./examples/sample-lib",
  sourceGlobs: ["src/**/*.ts"],
  testCommand: "npx vitest run --root examples/sample-lib --config examples/sample-lib/vitest.config.ts",
  testTimeoutSec: 10,
  maxMutantsPerNight: 25
} as const;

type BugdrillFileConfig = {
  readonly targetRepoDir?: string;
  readonly sourceGlobs?: readonly string[];
  readonly testCommand?: string;
  readonly testTimeoutSec?: number;
  readonly maxMutantsPerNight?: number;
};

function loadBugdrillFileConfig(cwd: string): BugdrillFileConfig {
  const filePath = path.resolve(cwd, "bugdrill.config.json");
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw) as BugdrillFileConfig;
}

function parseSourceGlobs(envValue: string): readonly string[] {
  const trimmed = envValue.trim();
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) {
      return parsed;
    }
  }
  // Comma-separated fallback.
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): BugDrillConfig {
  const fileCfg = loadBugdrillFileConfig(cwd);

  const modelSpec = env.OMEGA_MODEL?.trim() || "openai:gpt-4o-mini";
  const runsDir = path.resolve(cwd, env.BUGDRILL_RUNS_DIR?.trim() || "./runs");
  const scheduleFile = path.resolve(cwd, env.BUGDRILL_SCHEDULE_FILE?.trim() || "./nightly.schedule.json");

  const targetRepoDir = path.resolve(
    cwd,
    env.BUGDRILL_TARGET_REPO_DIR?.trim() || fileCfg.targetRepoDir || DEFAULT_CONFIG.targetRepoDir
  );

  const sourceGlobsRaw = env.BUGDRILL_SOURCE_GLOBS?.trim();
  const sourceGlobs = sourceGlobsRaw
    ? parseSourceGlobs(sourceGlobsRaw)
    : (fileCfg.sourceGlobs ?? DEFAULT_CONFIG.sourceGlobs);

  const testCommand = env.BUGDRILL_TEST_COMMAND?.trim() || fileCfg.testCommand || DEFAULT_CONFIG.testCommand;

  const testTimeoutSec = Number.parseInt(
    env.BUGDRILL_TEST_TIMEOUT_SEC?.trim() || String(fileCfg.testTimeoutSec ?? DEFAULT_CONFIG.testTimeoutSec),
    10
  );

  const maxMutantsPerNight = Number.parseInt(
    env.BUGDRILL_MAX_MUTANTS_PER_NIGHT?.trim() || String(fileCfg.maxMutantsPerNight ?? DEFAULT_CONFIG.maxMutantsPerNight),
    10
  );

  return {
    modelSpec,

    targetRepoDir,
    sourceGlobs,
    testCommand,
    testTimeoutSec: Number.isFinite(testTimeoutSec) && testTimeoutSec > 0 ? testTimeoutSec : DEFAULT_CONFIG.testTimeoutSec,
    maxMutantsPerNight: Number.isFinite(maxMutantsPerNight) && maxMutantsPerNight > 0 ? maxMutantsPerNight : DEFAULT_CONFIG.maxMutantsPerNight,

    runsDir,
    scheduleFile
  };
}
