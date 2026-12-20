import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { isInsideRoot, resolveSafePath } from "./security.js";
import type { MutationKind, MutationWorkItem } from "./types.js";

const SUPPORTED_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "runs", "coverage"]);

interface MutationRule {
  readonly kind: MutationKind;
  readonly token: string;
  readonly replacement: string;
}

const MUTATION_RULES: readonly MutationRule[] = [
  { kind: "comparison", token: "===", replacement: "!==" },
  { kind: "comparison", token: "!==", replacement: "===" },
  { kind: "comparison", token: ">=", replacement: "<" },
  { kind: "comparison", token: "<=", replacement: ">" },
  { kind: "comparison", token: " > ", replacement: " >= " },
  { kind: "comparison", token: " < ", replacement: " <= " },
  { kind: "logical", token: "&&", replacement: "||" },
  { kind: "logical", token: "||", replacement: "&&" },
  { kind: "boolean_literal", token: "true", replacement: "false" },
  { kind: "boolean_literal", token: "false", replacement: "true" },
  { kind: "arithmetic", token: " + ", replacement: " - " },
  { kind: "arithmetic", token: " - ", replacement: " + " }
];

function isCommentOrEmpty(trimmedLine: string): boolean {
  return (
    trimmedLine.length === 0 ||
    trimmedLine.startsWith("//") ||
    trimmedLine.startsWith("/*") ||
    trimmedLine.startsWith("*") ||
    trimmedLine.startsWith("import ") ||
    trimmedLine.startsWith("export type ")
  );
}

function isWordToken(token: string): boolean {
  return /^[a-z]+$/.test(token);
}

function isWordBoundary(char: string | undefined): boolean {
  return char === undefined || !/[A-Za-z0-9_$]/.test(char);
}

function findTokenIndex(line: string, token: string): number {
  let startIndex = 0;
  while (startIndex <= line.length - token.length) {
    const idx = line.indexOf(token, startIndex);
    if (idx === -1) {
      return -1;
    }

    if (!isWordToken(token)) {
      return idx;
    }

    const before = idx === 0 ? undefined : line[idx - 1];
    const after = line[idx + token.length];
    if (isWordBoundary(before) && isWordBoundary(after)) {
      return idx;
    }
    startIndex = idx + token.length;
  }
  return -1;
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

export function extractMutationsFromSource(
  relativeFilePath: string,
  source: string
): MutationWorkItem[] {
  const items: MutationWorkItem[] = [];
  const lines = source.split(/\r?\n/);

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const rawLine = lines[lineIndex];
    if (rawLine === undefined) {
      continue;
    }
    const trimmed = rawLine.trim();
    if (isCommentOrEmpty(trimmed)) {
      continue;
    }

    for (const rule of MUTATION_RULES) {
      const idx = findTokenIndex(rawLine, rule.token);
      if (idx === -1) {
        continue;
      }

      const lineNumber = lineIndex + 1;
      const column = idx + 1;
      items.push({
        id: buildItemId(relativeFilePath, lineNumber, column, rule.kind, rule.token.trim()),
        filePath: relativeFilePath,
        line: lineNumber,
        column,
        kind: rule.kind,
        original: rule.token.trim(),
        mutated: rule.replacement.trim(),
        snippet: trimmed.slice(0, 120)
      });
      break;
    }
  }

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

    if (!entry.isFile()) {
      continue;
    }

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
  targetDir: string,
  maxItems = 50
): Promise<MutationWorkItem[]> {
  const rootDir = path.resolve(targetDir);
  const files: string[] = [];
  await collectSourceFiles(rootDir, rootDir, files);

  const items: MutationWorkItem[] = [];
  for (const filePath of files) {
    const relativePath = path.relative(rootDir, filePath).split(path.sep).join("/");
    const content = await readFile(filePath, "utf8");
    const fileItems = extractMutationsFromSource(relativePath, content);
    for (const item of fileItems) {
      items.push(item);
      if (items.length >= maxItems) {
        return items;
      }
    }
  }

  return items;
}
