import { execFile, spawn } from "node:child_process";
import { mkdir, readFile as readFileAsync, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import ts from "typescript";
import type { ProgressStore } from "../persistence.js";
import { resolveSafePath } from "../security.js";
import type { BugDrillProgress, MutationWorkItem, ScoutOutcomeStatus } from "../types.js";

const execFileAsync = promisify(execFile);

function tokenKindFromText(tokenText: string): ts.BinaryOperator | null {
  switch (tokenText.trim()) {
    case "===":
      return ts.SyntaxKind.EqualsEqualsEqualsToken;
    case "!==":
      return ts.SyntaxKind.ExclamationEqualsEqualsToken;
    case ">=":
      return ts.SyntaxKind.GreaterThanEqualsToken;
    case "<=":
      return ts.SyntaxKind.LessThanEqualsToken;
    case ">":
      return ts.SyntaxKind.GreaterThanToken;
    case "<":
      return ts.SyntaxKind.LessThanToken;
    case "&&":
      return ts.SyntaxKind.AmpersandAmpersandToken;
    case "||":
      return ts.SyntaxKind.BarBarToken;
    case "+":
      return ts.SyntaxKind.PlusToken;
    case "-":
      return ts.SyntaxKind.MinusToken;
    default:
      return null;
  }
}

function getLineColumn(sourceFile: ts.SourceFile, pos: number): { line: number; column: number } {
  const lc = sourceFile.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, column: lc.character + 1 };
}

export function mutateSourceTextForItemForTest(opts: { fileContent: string; filePath: string; item: MutationWorkItem }): string {
  return mutateSourceText(opts.fileContent, opts.filePath, opts.item);
}

function mutateSourceText(sourceText: string, filePathForId: string, item: MutationWorkItem): string {
  const sourceFile = ts.createSourceFile(filePathForId, sourceText, ts.ScriptTarget.Latest, true);

  const mutatedOperatorTokenKind = tokenKindFromText(item.mutated);
  const originalOperatorTokenKind = tokenKindFromText(item.original);

  let didMutate = false;

  const transformerFactory: ts.TransformerFactory<ts.SourceFile> = (ctx) => {
    const visit: ts.Visitor = (node) => {
      if (ts.isBinaryExpression(node)) {
        const operatorToken = node.operatorToken;
        const opPos = operatorToken.getStart(sourceFile);
        const { line, column } = getLineColumn(sourceFile, opPos);

        if (
          line === item.line &&
          column === item.column &&
          node.operatorToken.getText(sourceFile).trim() === item.original.trim() &&
          originalOperatorTokenKind !== null &&
          mutatedOperatorTokenKind !== null
        ) {
          didMutate = true;
          return ts.factory.updateBinaryExpression(node, node.left, mutatedOperatorTokenKind, node.right);
        }
      }

      // Boolean literals
      if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
        const pos = node.getStart(sourceFile);
        const { line, column } = getLineColumn(sourceFile, pos);
        const original = node.kind === ts.SyntaxKind.TrueKeyword ? "true" : "false";
        const mutated = original === "true" ? "false" : "true";

        if (line === item.line && column === item.column && original === item.original.trim() && mutated === item.mutated.trim()) {
          didMutate = true;
          return mutated === "true" ? ts.factory.createTrue() : ts.factory.createFalse();
        }
      }

      return ts.visitEachChild(node, visit, ctx);
    };

    return (sf) => ts.visitNode(sf, visit) as ts.SourceFile;
  };

  const result = ts.transform(sourceFile, [transformerFactory]);
  const transformed = result.transformed[0];
  result.dispose();

  if (!didMutate) {
    throw new Error(`Failed to apply mutant ${item.id}: no matching AST node at ${item.filePath}:${item.line}:${item.column}`);
  }

  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
  return printer.printFile(transformed as ts.SourceFile);
}

function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n/g, "\n");
}

function normalizeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getBackupRoot(runsDir: string, runId: string): string {
  return resolveSafePath(runsDir, path.join("mutant-backups", runId));
}

function getBackupPath(runsDir: string, runId: string, backupFile: string): string {
  return resolveSafePath(getBackupRoot(runsDir, runId), backupFile);
}

async function readBackupIfExists(backupPath: string): Promise<string | undefined> {
  try {
    return await readFileAsync(backupPath, "utf8");
  } catch (error: unknown) {
    if (isNotFoundError(error)) {
      return undefined;
    }
    throw error;
  }
}

async function isGitRepo(dir: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"]);
    return true;
  } catch {
    return false;
  }
}

async function restoreFileFromGitHead(targetRepoDir: string, relativeFilePath: string): Promise<string> {
  await execFileAsync(
    "git",
    ["-C", targetRepoDir, "restore", "--worktree", "--source=HEAD", "--", relativeFilePath],
    { maxBuffer: 10_000_000 }
  );
  const posixPath = relativeFilePath.replace(/\\/g, "/");
  const { stdout } = await execFileAsync(
    "git",
    ["-C", targetRepoDir, "show", `HEAD:${posixPath}`],
    { maxBuffer: 10_000_000 }
  );
  return stdout;
}

async function restoreVerifiedOrThrow(opts: {
  readonly runsDir: string;
  readonly runId: string;
  readonly targetRepoDir: string;
  readonly filePath: string;
  readonly itemId: string;
  readonly backupFile?: string;
  readonly expectedOriginal?: string;
}): Promise<void> {
  const { runsDir, runId, targetRepoDir, filePath, itemId, backupFile, expectedOriginal } = opts;
  const absFilePath = resolveSafePath(targetRepoDir, filePath);
  const context = `${filePath} (mutant ${itemId})`;

  try {
    let backupContent: string | undefined;
    if (backupFile !== undefined) {
      const backupPath = getBackupPath(runsDir, runId, backupFile);
      backupContent = await readBackupIfExists(backupPath);
    }

    if (backupContent !== undefined) {
      if (expectedOriginal !== undefined && backupContent !== expectedOriginal) {
        throw new Error(`Backup content does not match original for ${context}`);
      }
      await writeFile(absFilePath, backupContent, "utf8");
      const restoredContent = await readFileAsync(absFilePath, "utf8");
      if (restoredContent !== backupContent) {
        throw new Error(`Restored content mismatch for ${context}`);
      }
      return;
    }

    // Fallback to git only when no backup exists.
    const gitOk = await isGitRepo(targetRepoDir);
    if (!gitOk) {
      throw new Error(`No backup found for ${context} and target is not a git repository`);
    }

    const headContent = await restoreFileFromGitHead(targetRepoDir, filePath);
    const actualContent = await readFileAsync(absFilePath, "utf8");
    const matches =
      expectedOriginal !== undefined
        ? actualContent === expectedOriginal
        : normalizeLineEndings(actualContent) === normalizeLineEndings(headContent);
    if (!matches) {
      throw new Error(`Restored content mismatch for ${context}`);
    }
  } catch (error: unknown) {
    const message = `Failed to restore ${context}: ${normalizeErrorMessage(error)}`;
    console.error(message);
    throw new Error(message, { cause: error });
  }
}

function killProcessTree(child: ReturnType<typeof spawn>, isWindows: boolean): void {
  const pid = child.pid;
  if (pid === undefined) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    return;
  }

  if (isWindows) {
    const taskkillExe = "C:\\Windows\\System32\\taskkill.exe";
    const killer = spawn(taskkillExe, ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    killer.on("error", () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    });
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

function parseCommandLine(command: string): { file: string; args: string[] } {
  const trimmed = command.trim();
  if (!trimmed) {
    throw new Error("testCommand must be non-empty");
  }

  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed.charAt(i);

    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (ch === "\\" && i + 1 < trimmed.length) {
        // Minimal backslash escaping inside quotes.
        const next = trimmed.charAt(i + 1);
        current += next;
        i++;
        continue;
      }

      current += ch;
      continue;
    }

    // Not in quotes.
    if (ch === "\"" || ch === "'") {
      quote = ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    if (ch === "\\" && i + 1 < trimmed.length) {
      // Minimal backslash escaping outside quotes.
      const next = trimmed.charAt(i + 1);
      current += next;
      i++;
      continue;
    }

    current += ch;
  }

  if (current.length > 0) {
    tokens.push(current);
  }

  const fileToken = tokens[0];
  const args = tokens.slice(1);
  if (fileToken === undefined) {
    throw new Error("testCommand could not be parsed into an executable");
  }

  return { file: fileToken, args };
}

async function resolveTestCommandExecutableAndArgs(opts: {
  readonly commandToken: string;
  readonly commandArgs: string[];
  readonly cwd: string;
}): Promise<{ file: string; args: string[] }> {
  const { commandToken, commandArgs, cwd } = opts;

  // Common pattern in test commands: `node <script> ...`.
  // If the user already asked for node explicitly, run it directly via process.execPath.
  if (commandToken === "node" || commandToken === "node.exe") {
    return { file: process.execPath, args: commandArgs };
  }

  const tokenLooksLikePath =
    commandToken.includes("\\") ||
    commandToken.includes("/") ||
    commandToken.startsWith("./") ||
    commandToken.startsWith("../") ||
    commandToken === "." ||
    commandToken === "..";

  // If the user gave an explicit path, run it directly.
  if (tokenLooksLikePath) {
    const resolved = path.resolve(cwd, commandToken);
    return { file: resolved, args: commandArgs };
  }

  // Otherwise, resolve the command from the local npm-installed bin wrappers
  // (relative to the BugDrill workspace root, not the target repo cwd).
  const binDir = path.resolve(process.cwd(), "node_modules", ".bin");
  const binCmd = path.join(binDir, `${commandToken}.cmd`);

  try {
    const wrapper = await readFileAsync(binCmd, "utf8");

    // Example (vitest.cmd): %dp0%\..\vitest\vitest.mjs
    // We extract the node script path and run it via process.execPath.
    const match = wrapper.match(/%dp0%\\\.\.\\([^"\r\n]+?\.(?:mjs|js|cjs))/i);
    if (match && match[1]) {
      const relativeScriptPath = match[1];
      const wrapperDir = path.dirname(binCmd);
      const scriptPath = path.resolve(wrapperDir, "..", relativeScriptPath);
      return { file: process.execPath, args: [scriptPath, ...commandArgs] };
    }
  } catch {
    // ignore and fall back
  }

  // Fallback: execute whatever is in node_modules/.bin/<commandToken>.
  // On Windows, this may still fail if it's a non-executable wrapper.
  return { file: path.join(binDir, commandToken), args: commandArgs };
}

async function runCommandWithTimeout(
  command: string,
  timeoutMs: number,
  cwd: string
): Promise<{ timedOut: boolean; exitCode: number | null; stdout: string; stderr: string; spawnError: boolean }> {
  const isWindows = process.platform === "win32";

  const parsed = parseCommandLine(command);
  const resolved = await resolveTestCommandExecutableAndArgs({
    commandToken: parsed.file,
    commandArgs: parsed.args,
    cwd
  });

  return await new Promise((resolve) => {
    const child = spawn(resolved.file, resolved.args, { cwd, detached: !isWindows, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const finish = (result: {
      timedOut: boolean;
      exitCode: number | null;
      stdout: string;
      stderr: string;
      spawnError: boolean;
    }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    child.stdout?.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, isWindows);
    }, timeoutMs);

    child.on("close", (code) => {
      finish({ timedOut, exitCode: code, stdout, stderr, spawnError: false });
    });

    child.on("error", (err) => {
      console.error(`Failed to spawn test command: ${command}`);
      finish({ timedOut, exitCode: null, stdout, stderr: String(err), spawnError: true });
    });
  });
}

export async function runTestCommandOnce(opts: {
  readonly testCommand: string;
  readonly testTimeoutSec: number;
  readonly cwd: string;
}): Promise<{
  readonly outcome: ScoutOutcomeStatus;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const { testCommand, testTimeoutSec, cwd } = opts;
  const timeoutMs = Math.max(1000, Math.floor(testTimeoutSec * 1000));

  const startedAt = Date.now();
  const { timedOut, exitCode, stdout, stderr, spawnError } = await runCommandWithTimeout(testCommand, timeoutMs, cwd);
  const durationMs = Date.now() - startedAt;

  const outcome: ScoutOutcomeStatus = timedOut ? "timeout" : spawnError ? "error" : exitCode === 0 ? "survived" : "killed";
  return { outcome, exitCode, timedOut, durationMs, stdout, stderr };
}

export async function restorePendingMutantIfAny(opts: {
  readonly progress: BugDrillProgress;
  readonly progressStore: ProgressStore;
  readonly targetRepoDir: string;
  readonly runsDir: string;
}): Promise<BugDrillProgress> {
  const { progress, progressStore, targetRepoDir, runsDir } = opts;
  const pending = progress.pendingMutation;
  if (!pending) return progress;

  await restoreVerifiedOrThrow({
    runsDir,
    runId: progress.runId,
    targetRepoDir,
    filePath: pending.filePath,
    itemId: pending.itemId,
    ...(pending.backupFile === undefined ? {} : { backupFile: pending.backupFile })
  });

  return await progressStore.setPendingMutation(progress, undefined);
}

export async function applyMutantAndTest(opts: {
  readonly progress: BugDrillProgress;
  readonly progressStore: ProgressStore;
  readonly runsDir: string;
  readonly targetRepoDir: string;
  readonly item: MutationWorkItem;
  readonly testCommand: string;
  readonly testTimeoutSec: number;
}): Promise<{
  progress: BugDrillProgress;
  status: ScoutOutcomeStatus;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}> {
  const { progress, progressStore, runsDir, targetRepoDir, item, testCommand, testTimeoutSec } = opts;

  const absFilePath = resolveSafePath(targetRepoDir, item.filePath);
  const backupRoot = getBackupRoot(runsDir, progress.runId);
  const backupFileName = `${item.id}.bak`;
  const backupPath = resolveSafePath(backupRoot, backupFileName);

  const originalText = await readFileAsync(absFilePath, "utf8");
  const mutatedText = mutateSourceText(originalText, item.filePath, item);

  // ALWAYS save a backup of the original file before mutating (git repo or not).
  await mkdir(backupRoot, { recursive: true });
  await writeFile(backupPath, originalText, "utf8");

  // Crash-safety marker BEFORE editing.
  const marker = `mutant-applied ${item.filePath} ${item.id}`;
  let nextProgress = await progressStore.setPendingMutation(progress, {
    marker,
    filePath: item.filePath,
    itemId: item.id,
    backupFile: backupFileName
  });

  let outcome:
    | { status: ScoutOutcomeStatus; exitCode: number | null; timedOut: boolean; stdout: string; stderr: string }
    | undefined;
  let runError: unknown;
  let hasRunError = false;

  try {
    await writeFile(absFilePath, mutatedText, "utf8");

    const timeoutMs = Math.max(1000, Math.floor(testTimeoutSec * 1000));
    const { timedOut, exitCode, stdout, stderr, spawnError } = await runCommandWithTimeout(
      testCommand,
      timeoutMs,
      targetRepoDir
    );

    const status: ScoutOutcomeStatus = timedOut
      ? "timeout"
      : spawnError
        ? "error"
        : exitCode === 0
          ? "survived"
          : "killed";
    outcome = { status, exitCode, timedOut, stdout, stderr };
  } catch (error: unknown) {
    runError = error;
    hasRunError = true;
  } finally {
    // Restore from backup first; clear the marker only after verification succeeds.
    await restoreVerifiedOrThrow({
      runsDir,
      runId: progress.runId,
      targetRepoDir,
      filePath: item.filePath,
      itemId: item.id,
      backupFile: backupFileName,
      expectedOriginal: originalText
    });

    nextProgress = await progressStore.setPendingMutation(nextProgress, undefined);
  }

  if (hasRunError) {
    throw runError;
  }

  return { progress: nextProgress, ...outcome! };
}
