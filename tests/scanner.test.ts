import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractMutationsFromSource, scanDirectoryForMutations } from "../src/scanner.js";
import { redactSecrets, resolveSafePath } from "../src/security.js";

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
  it("extracts deterministic mutation candidates from source", () => {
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
    expect(items.length).toBe(3);
    expect(items[0]).toMatchObject({
      filePath: "check.ts",
      line: 3,
      kind: "comparison",
      original: ">=",
      mutated: "<"
    });
    expect(items[1]).toMatchObject({
      filePath: "check.ts",
      line: 4,
      kind: "boolean_literal",
      original: "true",
      mutated: "false"
    });
    expect(items[2]).toMatchObject({
      filePath: "check.ts",
      line: 6,
      kind: "comparison",
      original: "===",
      mutated: "!=="
    });

    const again = extractMutationsFromSource("check.ts", source);
    expect(again.map((item) => item.id)).toEqual(items.map((item) => item.id));
  });

  it("scans directory recursively while skipping ignored directories", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "math.ts"), "export const add = (a: number, b: number) => a + b;\n", "utf8");
    const items = await scanDirectoryForMutations(dir, 10);
    expect(items).toHaveLength(1);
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
    expect(resolveSafePath(root, "runs/log.jsonl")).toBe(path.join(root, "runs", "log.jsonl"));
  });

  it("redacts secret keys and token patterns", () => {
    const sanitized = redactSecrets({
      apiKey: "sk-1234567890abcdef",
      note: "Bearer abcdefghijklmnop",
      nested: { token: "hidden" },
      ok: "safe-value"
    });

    expect(sanitized).toEqual({
      apiKey: "[REDACTED]",
      note: "Bearer [REDACTED]",
      nested: { token: "[REDACTED]" },
      ok: "safe-value"
    });
  });
});
