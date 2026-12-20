import path from "node:path";

const SECRET_KEY_PATTERN = /(api[-_]?key|token|secret|password|authorization|credential)/i;
const BEARER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const API_KEY_VALUE_PATTERN = /\b(sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,})\b/g;

/**
 * Resolve a relative or child path strictly within `rootDir`, preventing path traversal.
 */
export function resolveSafePath(rootDir: string, targetPath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, targetPath);

  if (!isInsideRoot(resolvedRoot, resolvedTarget)) {
    throw new Error(`Path escapes allowed root directory: ${targetPath}`);
  }

  return resolvedTarget;
}

export function isInsideRoot(rootDir: string, candidatePath: string): boolean {
  const normalizedRoot = path.resolve(rootDir);
  const normalizedCandidate = path.resolve(candidatePath);
  const relative = path.relative(normalizedRoot, normalizedCandidate);

  if (relative === "") {
    return true;
  }

  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

export function redactString(input: string): string {
  return input
    .replace(BEARER_PATTERN, "$1[REDACTED]")
    .replace(API_KEY_VALUE_PATTERN, "[REDACTED]");
}

/**
 * Deeply redact secret-looking keys and token patterns before writing logs to disk.
 */
export function redactSecrets(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return redactString(value);
  }

  if (value === null || typeof value !== "object") {
    return value;
  }

  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, seen));
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      sanitized[key] = "[REDACTED]";
    } else {
      sanitized[key] = redactSecrets(entryValue, seen);
    }
  }
  return sanitized;
}
