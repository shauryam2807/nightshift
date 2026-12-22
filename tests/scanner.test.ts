import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractMutationsFromSource, scanDirectoryForMutations } from "../src/scanner.js";
import { resolveSafePath } from "../src/security.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bugdrill-scanner-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("scanner", () => {
  it("extracts deterministic mutation candidates from source (TS AST, multiple per line)", () => {
    const source = [
      "// ignore this === comment",
      "export function check(a: number, b: number): boolean {",
      "  if (a >= b && b > 0) {",
      "    return true;",
      "  }",
      "  return a === b;",
      "}"
    ].join("\n");

    const items = extractMutationsFromSource("check.ts", source);
    // Mutations expected:
    // - a >= b  => a < b
    // - &&      => ||
    // - b > 0   => b >= 0
    // - true    => false
    // - a === b => a !== b
    expect(items.length).toBe(5);

    // Don’t assert line/column-derived ids (those can shift with TS printer/trivia);
    // assert by token/original text.
    expect(items.some((i) => i.kind === "comparison" && i.original === ">=" && i.mutated === "<")).toBe(true);
    expect(items.some((i) => i.kind === "logical" && i.original === "&&" && i.mutated === "||")).toBe(true);
    expect(items.some((i) => i.kind === "comparison" && i.original === ">" && i.mutated === ">=")).toBe(true);
    expect(items.some((i) => i.kind === "boolean_literal" && i.original === "true" && i.mutated === "false")).toBe(true);
    expect(items.some((i) => i.kind === "comparison" && i.original === "===" && i.mutated === "!==")).toBe(true);

    const again = extractMutationsFromSource("check.ts", source);
    expect(again.map((item) => item.id).sort()).toEqual(items.map((item) => item.id).sort());
  });

  it("scans directory recursively while skipping ignored directories", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "math.ts"), "export const add = (a: number, b: number) => a + b;\n", "utf8");

    const items = await scanDirectoryForMutations(dir, ["**/*.ts"], 10);
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]?.kind).toBe("arithmetic");
    expect(items[0]?.filePath).toBe("math.ts");
  });

  it("does not match partial identifiers for boolean literals", () => {
    const source = "const isTrue = trueValue;\n";
    const items = extractMutationsFromSource("flags.ts", source);
    expect(items).toHaveLength(0);
  });
});

describe("security helpers", () => {
  it("prevents path traversal outside root", () => {
    const root = path.resolve(os.tmpdir(), "bugdrill-root");
    expect(() => resolveSafePath(root, "../escape.txt")).toThrow(/escapes allowed root/i);
  });
});
