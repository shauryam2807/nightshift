import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { redactSecrets, redactString, resolveSafePath } from "./security.js";
import type { BugDrillLogEntry, LogLevel } from "./types.js";

export interface RunLoggerOptions {
  readonly runsDir: string;
  readonly runId: string;
  readonly fileName?: string;
}

/**
 * Appends ISO-8601 timestamped JSON Lines entries for every step into `runs/`.
 */
export class RunLogger {
  readonly runId: string;
  readonly logFilePath: string;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: RunLoggerOptions) {
    this.runId = options.runId;
    const safeRunId = options.runId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const targetName = options.fileName ?? `bugdrill-${safeRunId}.log.jsonl`;
    this.logFilePath = resolveSafePath(options.runsDir, targetName);
  }

  async log(
    agent: BugDrillLogEntry["agent"],
    step: string,
    message: string,
    options?: { readonly level?: LogLevel; readonly data?: Record<string, unknown> }
  ): Promise<BugDrillLogEntry> {
    const entryBase: BugDrillLogEntry = {
      timestamp: new Date().toISOString(),
      level: options?.level ?? "info",
      runId: this.runId,
      agent,
      step,
      message: redactString(message)
    };

    const entry: BugDrillLogEntry =
      options?.data === undefined
        ? entryBase
        : { ...entryBase, data: redactSecrets(options.data) as Record<string, unknown> };

    const serialized = `${JSON.stringify(entry)}\n`;
    this.writeChain = this.writeChain.then(async () => {
      await mkdir(path.dirname(this.logFilePath), { recursive: true });
      await appendFile(this.logFilePath, serialized, "utf8");
    });

    await this.writeChain;
    return entry;
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }
}
