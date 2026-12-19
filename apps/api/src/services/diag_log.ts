// Lightweight append-only diagnostic log (JSONL) + in-memory ring buffer.
//
// Writes to data/logs/budgetkit.log (rotated at 1 MB, keeping .1). Under
// vitest it redirects to tmpdir() so tests never pollute real user logs;
// BUDGETKIT_DIAG_LOG overrides both.
//
// PRIVACY: metadata only. Never pass merchant names, dollar amounts,
// statement contents, or chat transcripts into appendDiagnosticLog().
// Only startup/shutdown events, exit codes, build/GPU info, and sanitized
// operational errors belong here.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";

export type DiagnosticLevel = "info" | "warn" | "error";

export interface DiagnosticLogEntry {
  ts: string;
  source: string;
  level: DiagnosticLevel;
  message: string;
}

const MAX_BYTES = 1 * 1024 * 1024;
const MAX_RING = 200;
const MAX_MESSAGE_CHARS = 500;

export function resolveDiagLogPath(): string {
  if (process.env.BUDGETKIT_DIAG_LOG) return resolve(process.env.BUDGETKIT_DIAG_LOG);
  if (process.env.VITEST) return resolve(tmpdir(), "budgetkit-test-diag.log");
  return resolve("data", "logs", "budgetkit.log");
}

const ring: DiagnosticLogEntry[] = [];
let warned = false;

function sanitizeMessage(message: string): string {
  return message.replace(/\r?\n/g, " | ").trim().slice(0, MAX_MESSAGE_CHARS);
}

function rotateIfNeeded(logPath: string): void {
  try {
    if (statSync(logPath).size < MAX_BYTES) return;
    renameSync(logPath, `${logPath}.1`);
  } catch {
    // Missing file on first write or rename race — ignore and append.
  }
}

/** Record one diagnostic event in memory and on disk. Never throws. */
export function appendDiagnosticLog(
  source: string,
  level: DiagnosticLevel,
  message: string,
): void {
  const entry: DiagnosticLogEntry = {
    ts: new Date().toISOString(),
    source,
    level,
    message: sanitizeMessage(message),
  };
  ring.push(entry);
  if (ring.length > MAX_RING) ring.splice(0, ring.length - MAX_RING);

  const logPath = resolveDiagLogPath();
  try {
    rotateIfNeeded(logPath);
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, JSON.stringify(entry) + "\n", "utf8");
  } catch (e) {
    if (!warned) {
      warned = true;
      // eslint-disable-next-line no-console
      console.error(`[diagnostics] log write disabled: ${(e as Error).message}`);
    }
  }
}

/** Return the most recent log entries (up to `limit`). If the in-memory ring
 *  is empty (e.g. cold boot), hydrate from the tail of the log file on disk. */
export function recentDiagnosticLogs(limit = 50): DiagnosticLogEntry[] {
  const capped = Math.max(1, Math.min(limit, MAX_RING));
  if (ring.length > 0) return ring.slice(-capped);

  const logPath = resolveDiagLogPath();
  if (!existsSync(logPath)) return [];
  try {
    const raw = readFileSync(logPath, "utf8");
    const lines = raw.trim().split(/\r?\n/).slice(-capped);
    const parsed: DiagnosticLogEntry[] = [];
    for (const line of lines) {
      if (!line) continue;
      try {
        const obj = JSON.parse(line) as Partial<DiagnosticLogEntry>;
        if (typeof obj.ts === "string" && typeof obj.source === "string" && typeof obj.message === "string") {
          const level: DiagnosticLevel =
            obj.level === "error" || obj.level === "warn" ? obj.level : "info";
          parsed.push({ ts: obj.ts, source: obj.source, level, message: obj.message });
        }
      } catch {
        // Skip malformed lines cleanly.
      }
    }
    return parsed;
  } catch {
    return [];
  }
}

/** Test seam: clear the in-memory ring buffer. */
export function resetDiagnosticRing(): void {
  ring.length = 0;
}
