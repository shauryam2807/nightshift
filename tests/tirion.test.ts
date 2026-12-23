import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runTirion } from "../src/tools/tirion.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

type FakeMode = "success" | "retry" | "exit1";

async function writeFakeTirionScript(opts: {
  dir: string;
  mode: FakeMode;
  counterFile: string;
}): Promise<string> {
  const scriptPath = path.join(opts.dir, "fake-tirion.mjs");

  const content = `
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const mode = process.env.FAKE_TIRION_MODE;
const counterFile = process.env.FAKE_TIRION_COUNTER_FILE;

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
}

const promptArg = getArgValue('--prompt');
// promptArg expected to be like @<file>
const promptPath = promptArg && promptArg.startsWith('@') ? promptArg.slice(1) : undefined;
let promptText = '';
if (promptPath && existsSync(promptPath)) {
  promptText = readFileSync(promptPath, 'utf8');
}

if (mode === 'retry') {
  const prev = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0;
  const next = prev + 1;
  writeFileSync(counterFile, String(next), 'utf8');

  if (next === 1) {
    process.stderr.write('connection lost');
    process.exit(75);
  }
}

if (mode === 'exit1') {
  process.stderr.write('failed');
  process.exit(1);
}

const finalText = promptText.trim() || 'pong';
const result = {
  final_text: finalText,
  outcome: 'succeeded',
  session_id: 'sess-fake',
  usage: { cost: 0.42 }
};

process.stdout.write(JSON.stringify(result));
process.exit(0);
`;

  await writeFile(scriptPath, content, "utf8");
  return scriptPath;
}

describe("runTirion headless client", () => {
  it("returns parsed result on success (exit 0)", async () => {
    const dir = await makeTempDir("tirion-fake-success-");
    const promptFile = path.join(dir, "prompt.txt");
    await writeFile(promptFile, "pong", "utf8");

    const counterFile = path.join(dir, "counter.txt");
    const fakeBin = await writeFakeTirionScript({ dir, mode: "success", counterFile });

    const prev = process.env.BUGDRILL_TIRION_BIN;
    const prevMode = process.env.FAKE_TIRION_MODE;
    const prevCounter = process.env.FAKE_TIRION_COUNTER_FILE;

    process.env.BUGDRILL_TIRION_BIN = fakeBin;
    process.env.FAKE_TIRION_MODE = "success";
    process.env.FAKE_TIRION_COUNTER_FILE = counterFile;

    try {
      const res = await runTirion({ promptFile, cwd: dir, timeoutSec: 5 });
      expect(res.final_text).toBe("pong");
      expect(res.outcome).toBe("succeeded");
      expect(res.session_id).toBe("sess-fake");
      expect(res.cost).toBe(0.42);
    } finally {
      if (prev === undefined) delete process.env.BUGDRILL_TIRION_BIN;
      else process.env.BUGDRILL_TIRION_BIN = prev;

      if (prevMode === undefined) delete process.env.FAKE_TIRION_MODE;
      else process.env.FAKE_TIRION_MODE = prevMode;

      if (prevCounter === undefined) delete process.env.FAKE_TIRION_COUNTER_FILE;
      else process.env.FAKE_TIRION_COUNTER_FILE = prevCounter;
    }
  }, 30_000);

  it("throws on exit 75 (non-zero exit is a failure)", async () => {
    const dir = await makeTempDir("tirion-fake-retry-");
    const promptFile = path.join(dir, "prompt.txt");
    await writeFile(promptFile, "pong", "utf8");

    const counterFile = path.join(dir, "counter.txt");
    const fakeBin = await writeFakeTirionScript({ dir, mode: "retry", counterFile });

    const prev = process.env.BUGDRILL_TIRION_BIN;
    const prevMode = process.env.FAKE_TIRION_MODE;
    const prevCounter = process.env.FAKE_TIRION_COUNTER_FILE;

    process.env.BUGDRILL_TIRION_BIN = fakeBin;
    process.env.FAKE_TIRION_MODE = "retry";
    process.env.FAKE_TIRION_COUNTER_FILE = counterFile;

    try {
      await expect(runTirion({ promptFile, cwd: dir, timeoutSec: 5 })).rejects.toThrow(
        /Tirion failed \(exitCode=75\).*connection lost/s
      );

      const counter = Number(await readFile(counterFile, "utf8"));
      expect(counter).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.BUGDRILL_TIRION_BIN;
      else process.env.BUGDRILL_TIRION_BIN = prev;

      if (prevMode === undefined) delete process.env.FAKE_TIRION_MODE;
      else process.env.FAKE_TIRION_MODE = prevMode;

      if (prevCounter === undefined) delete process.env.FAKE_TIRION_COUNTER_FILE;
      else process.env.FAKE_TIRION_COUNTER_FILE = prevCounter;
    }
  }, 30_000);

  it("throws on exit 1", async () => {
    const dir = await makeTempDir("tirion-fake-exit1-");
    const promptFile = path.join(dir, "prompt.txt");
    await writeFile(promptFile, "pong", "utf8");

    const counterFile = path.join(dir, "counter.txt");
    const fakeBin = await writeFakeTirionScript({ dir, mode: "exit1", counterFile });

    const prev = process.env.BUGDRILL_TIRION_BIN;
    const prevMode = process.env.FAKE_TIRION_MODE;
    const prevCounter = process.env.FAKE_TIRION_COUNTER_FILE;

    process.env.BUGDRILL_TIRION_BIN = fakeBin;
    process.env.FAKE_TIRION_MODE = "exit1";
    process.env.FAKE_TIRION_COUNTER_FILE = counterFile;

    try {
      await expect(runTirion({ promptFile, cwd: dir, timeoutSec: 5 })).rejects.toThrow(/Tirion failed/);
    } finally {
      if (prev === undefined) delete process.env.BUGDRILL_TIRION_BIN;
      else process.env.BUGDRILL_TIRION_BIN = prev;

      if (prevMode === undefined) delete process.env.FAKE_TIRION_MODE;
      else process.env.FAKE_TIRION_MODE = prevMode;

      if (prevCounter === undefined) delete process.env.FAKE_TIRION_COUNTER_FILE;
      else process.env.FAKE_TIRION_COUNTER_FILE = prevCounter;
    }
  }, 30_000);
});
