
import path from "node:path";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

export type RunTirionOutcome = "success" | string;

export interface RunTirionResult {
  readonly final_text: string;
  readonly outcome: RunTirionOutcome;
  readonly session_id: string;
  /** Usage/cost block from Tirion's result-json output (shape depends on Tirion). */
  readonly usage: unknown;
  /** Convenience cost extraction when possible. */
  readonly cost?: number;
}

export interface RunTirionParams {
  readonly promptFile: string;
  readonly cwd: string;
  readonly timeoutSec: number;
  readonly resumeSessionId?: string;
}

type ParsedResultJson = {
  final_text: string;
  outcome: RunTirionOutcome;
  session_id: string;
  usage: unknown;
};

function extractCost(usage: unknown): number | undefined {
  if (typeof usage === "number") return usage;
  if (!usage || typeof usage !== "object") return undefined;

  const rec = usage as Record<string, unknown>;
  for (const key of ["cost", "total_cost", "total", "price"]) {
    const v = rec[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

function parseResultJson(raw: string): ParsedResultJson {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`Failed to parse Tirion result-json output as JSON: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("Tirion result-json output was not an object");
  }

  const obj = parsed as Partial<ParsedResultJson>;
  if (typeof obj.final_text !== "string") throw new Error("Tirion result-json missing final_text");
  if (typeof obj.outcome !== "string") throw new Error("Tirion result-json missing outcome");
  if (typeof obj.session_id !== "string") throw new Error("Tirion result-json missing session_id");
  // usage may be any JSON type.
  if ("usage" in obj === false) throw new Error("Tirion result-json missing usage");

  return obj as ParsedResultJson;
}

function isProbablyNodeScript(binPath: string): boolean {
  const lower = binPath.toLowerCase();
  return lower.endsWith(".mjs") || lower.endsWith(".js") || lower.endsWith(".cjs") || lower.endsWith(".ts");
}

function resolveTirionExecutable(tirionBin: string): { file: string; argsPrefix: string[] } {
  // If it's a direct node script, run it with the current Node.
  const abs = path.isAbsolute(tirionBin) ? tirionBin : path.resolve(process.cwd(), tirionBin);
  if (existsSync(abs) && isProbablyNodeScript(abs)) {
    return { file: process.execPath, argsPrefix: [abs] };
  }

  if (abs.toLowerCase().endsWith(".cmd") && existsSync(abs)) {
    // Resolve a Windows .cmd wrapper without shell:true, by extracting the underlying node script path,
    // like node_modules/.bin/<cmd>.cmd does.
    const content = existsSync(abs) ? require("node:fs").readFileSync(abs, "utf8") : "";

    const match = content.match(/%dp0%\\\\\.\.\\\\([^"\r\n]+?\.(?:mjs|js|cjs))/i);
    if (match && match[1]) {
      const relativeScriptPath = match[1];
      const cmdDir = path.dirname(abs);
      const wrapperDir = cmdDir;
      const scriptPath = path.resolve(wrapperDir, "..", relativeScriptPath);
      return { file: process.execPath, argsPrefix: [scriptPath] };
    }

    // Fallback: if extraction fails, still run via Node (may fail if wrapper isn't a node script).
    return { file: process.execPath, argsPrefix: [abs] };
  }

  // Default: rely on PATH lookup.
  return { file: tirionBin, argsPrefix: [] };
}

async function runOnce(opts: {
  readonly testPromptFile: string;
  readonly cwd: string;
  readonly timeoutSec: number;
  readonly resumeSessionId?: string;
  readonly executable: string;
  readonly executableArgsPrefix: string[];
}): Promise<{
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const { testPromptFile, cwd, timeoutSec, resumeSessionId, executable, executableArgsPrefix } = opts;

  const promptArg = `@${testPromptFile}`;

  const providerProfile = (process.env.BUGDRILL_TIRION_PROVIDER?.trim() || "github_copilot");
  const baseModel = (process.env.BUGDRILL_TIRION_MODEL?.trim() || "gpt-5.4-nano");

  const args: string[] = [
    ...executableArgsPrefix,
    "--build-provider-profile",
    providerProfile,
    "--build-base-model",
    baseModel,
    "--prompt",
    promptArg,
    "--cd",
    cwd,
    "--format",
    "result-json",
    "--timeout",
    String(timeoutSec),
    "--prompt-permission-mode",
    "fail-on-ask"
  ];

  if (resumeSessionId) {
    args.push("--resume", resumeSessionId);
  }

  // Run the tirion process with the requested cwd.
  // Some Tirion behaviors (e.g. context discovery) can depend on the process working directory,
  // even when we also pass `--cd`.
  const child = spawn(executable, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });

  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (d) => {
    stdout += String(d);
  });
  child.stderr?.on("data", (d) => {
    stderr += String(d);
  });

  const exitResult = await new Promise<{ exitCode: number | null }>((resolve) => {
    child.on("close", (code) => resolve({ exitCode: code }));
  });

  return { exitCode: exitResult.exitCode, stdout, stderr };
}

export async function runTirion(params: RunTirionParams): Promise<RunTirionResult> {
  const tirionBin = process.env.BUGDRILL_TIRION_BIN?.trim() || "tirion";

  const { file: executable, argsPrefix: executableArgsPrefix } = resolveTirionExecutable(tirionBin);

  // Ensure promptFile exists; caller may provide a relative path.
  const promptFileAbs = path.isAbsolute(params.promptFile) ? params.promptFile : path.resolve(process.cwd(), params.promptFile);

  // Create a temp runs directory for Tirion if it needs it.
  // (No disk writes required by this helper, but this makes temp-folder calls deterministic.)
  const timeoutSec = Math.max(1, Math.floor(params.timeoutSec));
  const { exitCode, stdout, stderr } = await runOnce({
    testPromptFile: promptFileAbs,
    cwd: params.cwd,
    timeoutSec,
    executable,
    executableArgsPrefix: executableArgsPrefix,
    ...(params.resumeSessionId ? { resumeSessionId: params.resumeSessionId } : {})
  });

  if (exitCode === 0) {
    const parsed = parseResultJson(stdout);
    const cost = extractCost(parsed.usage);
    return {
      final_text: parsed.final_text,
      outcome: parsed.outcome,
      session_id: parsed.session_id,
      usage: parsed.usage,
      ...(cost !== undefined ? { cost } : {})
    };
  }

  // Any non-zero exit code is a failure. Never treat it as recoverable.
  if (exitCode === 130 || exitCode === 143) {
    throw new Error(`Tirion cancelled (exitCode=${exitCode}). stderr: ${stderr}`);
  }

  throw new Error(`Tirion failed (exitCode=${exitCode}). stderr: ${stderr}`);
}

