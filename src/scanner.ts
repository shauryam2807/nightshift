import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { isInsideRoot, resolveSafePath } from "./security.js";
import type { MutationKind, MutationWorkItem } from "./types.js";

const SUPPORTED_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx"]);
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "runs", "coverage"]);

function globToRegExp(pattern: string): RegExp {
  // Glob support for the patterns we ship:
  // - `**/` matches zero or more directories
  // - `**` matches across directories
  // - `*` matches within a single path segment
  const normalized = pattern.replace(/\\/g, "/");

  const escapeRegex = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

  // Escape everything except glob tokens.
  const escaped = normalized
    .split("/")
    .map((segment) => {
      if (segment === "**") return "**";
      // Keep '*' in segment for later replacement.
      const parts: string[] = [];
      let buf = "";
      for (let i = 0; i < segment.length; i++) {
        const ch = segment[i];
        if (ch === "*") {
          if (buf) parts.push(escapeRegex(buf));
          buf = "";
          // handle '*' and '**' inside segment
          const next = segment[i + 1];
          if (next === "*") {
            parts.push("**");
            i++;
          } else {
            parts.push("*");
          }
        } else {
          buf += ch;
        }
      }
      if (buf) parts.push(escapeRegex(buf));
      return parts.join("");
    })
    .join("/");

  // Now translate tokens to regex.
  // Replace `**/` first so it can also match paths without any '/'.
  const regexSource =
    "^" +
    escaped
      .replace(/\*\*\//g, "(?:.*\\/)?")
      .replace(/\*\*/g, ".*")
      .replace(/\*/g, "[^/]*") +
    "$";

  return new RegExp(regexSource);
}

function matchesAnyGlob(relativePosixPath: string, globs: readonly string[]): boolean {
  for (const glob of globs) {
    const re = globToRegExp(glob);
    if (re.test(relativePosixPath)) return true;
  }
  return false;
}

function buildItemId(
  relativeFilePath: string,
  line: number,
  column: number,
  kind: MutationKind,
  original: string
): string {
  const hash = createHash("sha256")
    .update(`${relativeFilePath}:${line}:${column}:${kind}:${original}`)
    .digest("hex")
    .slice(0, 12);
  return `mut-${hash}`;
}

function getLineColumn(sourceFile: ts.SourceFile, pos: number): { line: number; column: number } {
  const lc = sourceFile.getLineAndCharacterOfPosition(pos);
  // ts line/character are 0-based
  return { line: lc.line + 1, column: lc.character + 1 };
}

type BinaryOperatorMutation = {
  readonly kind: MutationKind;
  readonly mutate: (operatorToken: ts.SyntaxKind) => ts.SyntaxKind | null;
};

function operatorTextForSyntaxKind(kind: ts.SyntaxKind): string | null {
  switch (kind) {
    case ts.SyntaxKind.EqualsEqualsEqualsToken:
      return "===";
    case ts.SyntaxKind.ExclamationEqualsEqualsToken:
      return "!==";
    case ts.SyntaxKind.GreaterThanEqualsToken:
      return ">=";
    case ts.SyntaxKind.LessThanEqualsToken:
      return "<=";
    case ts.SyntaxKind.GreaterThanToken:
      return ">";
    case ts.SyntaxKind.LessThanToken:
      return "<";
    case ts.SyntaxKind.AmpersandAmpersandToken:
      return "&&";
    case ts.SyntaxKind.BarBarToken:
      return "||";
    case ts.SyntaxKind.PlusToken:
      return "+";
    case ts.SyntaxKind.MinusToken:
      return "-";
    default:
      return null;
  }
}

const COMPARISON_MUTATIONS: BinaryOperatorMutation = {
  kind: "comparison",
  mutate: (op) => {
    switch (op) {
      case ts.SyntaxKind.EqualsEqualsEqualsToken:
        return ts.SyntaxKind.ExclamationEqualsEqualsToken;
      case ts.SyntaxKind.ExclamationEqualsEqualsToken:
        return ts.SyntaxKind.EqualsEqualsEqualsToken;
      case ts.SyntaxKind.GreaterThanEqualsToken:
        return ts.SyntaxKind.LessThanToken;
      case ts.SyntaxKind.LessThanEqualsToken:
        return ts.SyntaxKind.GreaterThanToken;
      case ts.SyntaxKind.GreaterThanToken:
        return ts.SyntaxKind.GreaterThanEqualsToken;
      case ts.SyntaxKind.LessThanToken:
        return ts.SyntaxKind.LessThanEqualsToken;
      default:
        return null;
    }
  }
};

const LOGICAL_MUTATIONS: BinaryOperatorMutation = {
  kind: "logical",
  mutate: (op) => {
    switch (op) {
      case ts.SyntaxKind.AmpersandAmpersandToken:
        return ts.SyntaxKind.BarBarToken;
      case ts.SyntaxKind.BarBarToken:
        return ts.SyntaxKind.AmpersandAmpersandToken;
      default:
        return null;
    }
  }
};

const ARITHMETIC_MUTATIONS: BinaryOperatorMutation = {
  kind: "arithmetic",
  mutate: (op) => {
    switch (op) {
      case ts.SyntaxKind.PlusToken:
        return ts.SyntaxKind.MinusToken;
      case ts.SyntaxKind.MinusToken:
        return ts.SyntaxKind.PlusToken;
      default:
        return null;
    }
  }
};

function getMutatedTokenText(_originalTokenText: string, mutatedTokenText: string): string {
  // Preserve old scanner’s trimming/normalization.
  return `${mutatedTokenText}`;
}

export function extractMutationsFromSource(
  relativeFilePath: string,
  source: string
): MutationWorkItem[] {
  const items: MutationWorkItem[] = [];
  const sourceFile = ts.createSourceFile(relativeFilePath, source, ts.ScriptTarget.Latest, true);

  const lines = source.split(/\r?\n/);

  function pushBinaryMutation(node: ts.BinaryExpression, mutation: BinaryOperatorMutation) {
    const opKind = node.operatorToken.kind;
    const mutatedKind = mutation.mutate(opKind);
    if (mutatedKind === null) return;

    const operatorPos = node.operatorToken.getStart(sourceFile);
    const { line, column } = getLineColumn(sourceFile, operatorPos);

    const originalText = node.operatorToken.getText(sourceFile);
    const original = originalText.trim();

    const mutatedTokenText = operatorTextForSyntaxKind(mutatedKind);
    if (mutatedTokenText === null) {
      return;
    }

    const mutated = getMutatedTokenText(original, mutatedTokenText.trim());

    const lineText = lines[line - 1] ?? "";
    const snippet = lineText.trim().slice(0, 120);

    items.push({
      id: buildItemId(relativeFilePath, line, column, mutation.kind, original),
      filePath: relativeFilePath,
      line,
      column,
      kind: mutation.kind,
      original,
      mutated,
      snippet
    });
  }

  function visit(node: ts.Node): void {
    if (ts.isBinaryExpression(node)) {
      pushBinaryMutation(node, COMPARISON_MUTATIONS);
      pushBinaryMutation(node, LOGICAL_MUTATIONS);
      pushBinaryMutation(node, ARITHMETIC_MUTATIONS);
    }

    // Boolean literals
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
      const pos = node.getStart(sourceFile);
      const { line, column } = getLineColumn(sourceFile, pos);
      const original = node.kind === ts.SyntaxKind.TrueKeyword ? "true" : "false";
      const mutated = original === "true" ? "false" : "true";

      const lineText = lines[line - 1] ?? "";
      const snippet = lineText.trim().slice(0, 120);

      items.push({
        id: buildItemId(relativeFilePath, line, column, "boolean_literal", original),
        filePath: relativeFilePath,
        line,
        column,
        kind: "boolean_literal",
        original,
        mutated,
        snippet
      });
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return items;
}

async function collectSourceFiles(rootDir: string, currentDir: string, out: string[]): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) {
        await collectSourceFiles(rootDir, path.join(currentDir, entry.name), out);
      }
      continue;
    }

    if (!entry.isFile()) continue;

    const ext = path.extname(entry.name);
    if (!SUPPORTED_EXTENSIONS.has(ext) || entry.name.endsWith(".d.ts")) {
      continue;
    }

    const fullPath = resolveSafePath(rootDir, path.relative(rootDir, path.join(currentDir, entry.name)));
    if (isInsideRoot(rootDir, fullPath)) {
      out.push(fullPath);
    }
  }
}

export async function scanDirectoryForMutations(
  targetRepoDir: string,
  sourceGlobs: readonly string[] = ["**/*.ts", "**/*.tsx"],
  maxItems = 50
): Promise<MutationWorkItem[]> {
  const rootDir = path.resolve(targetRepoDir);
  const files: string[] = [];
  await collectSourceFiles(rootDir, rootDir, files);

  const items: MutationWorkItem[] = [];

  const sortedFiles = files.sort((a, b) => a.localeCompare(b));
  for (const fullPath of sortedFiles) {
    const relativePathPosix = path.relative(rootDir, fullPath).split(path.sep).join("/");
    if (!matchesAnyGlob(relativePathPosix, sourceGlobs)) continue;

    const content = await readFile(fullPath, "utf8");
    const relativePathForIds = relativePathPosix;

    const fileItems = extractMutationsFromSource(relativePathForIds, content);
    for (const item of fileItems) {
      items.push(item);
      if (items.length >= maxItems) return items;
    }
  }

  return items;
}
