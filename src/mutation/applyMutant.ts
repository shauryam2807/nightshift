import { readFile as readFileAsync, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import ts from "typescript";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveSafePath } from "../security.js";
import type { BugDrillProgress, MutationWorkItem, ScoutOutcomeStatus } from "../types.js";
import type { ProgressStore } from "../persistence.js";

const execFileAsync = promisify(execFile);

function tokenKindFromText(tokenText: string): ts.SyntaxKind | null {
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
          return ts.factory.updateBinaryExpression(
            node,
            node.left,
            ts.factory.createToken(mutatedOperatorTokenKind as any) as any,
            node.right
          );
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

async function isGitRepo(dir: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"]);
    return true;
  } catch {
    return false;
  }
}

async function restoreFileUsingGit(targetRepoDir: string, relativeFilePath: string): Promise<void> {
  // Use modern git restore. If it fails, surface the error.
  await execFileAsync(
    "git",
    ["-C", targetRepoDir, "restore", "--worktree", "--source=HEAD", "--", relativeFilePath],
    { maxBuffer: 10_000_000 }
  );
}

async function runCommandWithTimeout(command: string, timeoutMs: number, cwd: string): Promise<{ timedOut: boolean; exitCode: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolve) => {
    const child = spawn(command, { shell: true, cwd });
    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ timedOut: code === null, exitCode: code, stdout, stderr });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ timedOut: false, exitCode: 1, stdout, stderr: String(err) });
    });
  });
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

  const absFilePath = path.resolve(targetRepoDir, pending.filePath);

  const gitOk = await isGitRepo(targetRepoDir);
  try {
    if (gitOk) {
      await restoreFileUsingGit(targetRepoDir, pending.filePath);
    } else if (pending.backupFile) {
      const backupRoot = resolveSafePath(runsDir, path.join("mutant-backups", progress.runId));
      const backupPath = path.join(backupRoot, pending.backupFile);
      const backupExists = await (async () => {
        try {
          await readFileAsync(backupPath, "utf8");
          return true;
        } catch {
          return false;
        }
      })();
      if (backupExists) {
        const backupContent = await readFileAsync(backupPath, "utf8");
        await writeFile(absFilePath, backupContent, "utf8");
      }
    }
  } finally {
    // Always clear the marker, even if restore partially fails.
    return await progressStore.setPendingMutation(progress, undefined);
  }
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

  const absFilePath = path.resolve(targetRepoDir, item.filePath);

  const gitOk = await isGitRepo(targetRepoDir);
  const backupRoot = resolveSafePath(runsDir, path.join("mutant-backups", progress.runId));
  const backupFileName = `${item.id}.bak`;
  const backupPath = path.join(backupRoot, backupFileName);

  const originalText = await readFileAsync(absFilePath, "utf8");
  const mutatedText = mutateSourceText(originalText, item.filePath, item);

  const marker = `mutant-applied ${item.filePath} ${item.id}`;
  let pendingBackupFile: string | undefined;

  if (!gitOk) {
    // Save backup so we can restore on non-git targets.
    await (await import("node:fs/promises")).mkdir(backupRoot, { recursive: true });
    await writeFile(backupPath, originalText, "utf8");
    pendingBackupFile = backupFileName;
  }

  // Crash-safety marker BEFORE editing.
  const pendingMarker =
    pendingBackupFile === undefined
      ? { marker, filePath: item.filePath, itemId: item.id }
      : { marker, filePath: item.filePath, itemId: item.id, backupFile: pendingBackupFile };

  let nextProgress = await progressStore.setPendingMutation(progress, pendingMarker);

  try {
    await writeFile(absFilePath, mutatedText, "utf8");

    const timeoutMs = Math.max(1000, Math.floor(testTimeoutSec * 1000));
    const { timedOut, exitCode, stdout, stderr } = await runCommandWithTimeout(
      testCommand,
      timeoutMs,
      process.cwd()
    );

    const status: ScoutOutcomeStatus = timedOut ? "timeout" : exitCode === 0 ? "survived" : "killed";
    return { progress: nextProgress, status, exitCode, timedOut, stdout, stderr };
  } finally {
    // ALWAYS restore.
    try {
      if (gitOk) {
        await restoreFileUsingGit(targetRepoDir, item.filePath);
      } else {
        const backupContent = await readFileAsync(backupPath, "utf8");
        await writeFile(absFilePath, backupContent, "utf8");
      }
    } catch {
      // best-effort restore
    }

    nextProgress = await progressStore.setPendingMutation(nextProgress, undefined);
  }
}
