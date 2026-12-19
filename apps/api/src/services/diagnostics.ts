// Self-debug / system diagnostics and safe, allowlisted auto-repair helpers.
//
// Everything returned here is intentionally PII-safe: no merchant labels, no
// transaction amounts, no chat messages, no statement filenames. Home
// directory paths are redacted in the plain-text shareable report so users can
// safely copy/send diagnostic reports for troubleshooting.

import { existsSync, mkdirSync, readdirSync, statSync, statfsSync } from "node:fs";
import { arch, cpus, freemem, homedir, platform, release, totalmem } from "node:os";
import { extname, join } from "node:path";
import { SCHEMA_VERSION } from "@budgetkit/core";
import { defaultDbConfig, openDb, type DatabaseSync } from "@budgetkit/db";
import {
  appendDiagnosticLog,
  recentDiagnosticLogs,
  resolveDiagLogPath,
  type DiagnosticLogEntry,
} from "./diag_log.js";
import {
  detectGpu,
  findInstalledLlamaServer,
  fromProjectRoot,
  hasVulkanBackend,
  installedLlamaBuild,
  MIN_LLAMA_BUILD,
  MODEL_REGISTRY,
  modelPathFor,
  type BackendMode,
  type GpuInfo,
  type LlamaStatus,
} from "./llama_launcher.js";
import { MODEL_DIGESTS } from "./model_digests.js";
import { looksLikeValidGGUF } from "./setup_orchestrator.js";
import { reset as resetSetupProgress, snapshot as setupSnapshot } from "./setup_progress.js";

export type CheckSeverity = "ok" | "warn" | "error";

export const REPAIR_ACTIONS = [
  "create-folders",
  "reset-setup",
  "restart-llama",
  "check-db",
] as const;

export type DiagnosticRepairAction = (typeof REPAIR_ACTIONS)[number];

export interface DiagnosticCheck {
  id: string;
  label: string;
  status: CheckSeverity;
  summary: string;
  fix?: string;
  repairAction?: DiagnosticRepairAction;
}

export interface DiagnosticsSystemInfo {
  platform: string;
  release: string;
  arch: string;
  nodeVersion: string;
  cpuCount: number;
  totalRamBytes: number;
  freeRamBytes: number;
  freeDiskBytes: number | null;
}

export interface LlamaStatusSnapshot {
  status: LlamaStatus;
  url: string;
  pid: number | null;
  external: boolean;
  error: string | null;
  backendMode: BackendMode;
  backendWarning: string | null;
  ctxSize?: number | null;
}

export interface DiagnosticsReport {
  generatedAt: string;
  overall: CheckSeverity;
  system: DiagnosticsSystemInfo;
  gpu: GpuInfo | null;
  llamaBuild: number | null;
  minLlamaBuild: number;
  schemaVersion: number;
  checks: DiagnosticCheck[];
  issues: DiagnosticCheck[];
  logs: DiagnosticLogEntry[];
  reportText: string;
}

export interface DiagnosticsOptions {
  db?: DatabaseSync;
  dbPath?: string;
  llamaStatus?: LlamaStatusSnapshot;
  logLimit?: number;
  /** Skip running llama-server --version / --list-devices subprocesses in fast tests. */
  skipHardwareProbes?: boolean;
  /** Test seam for restart-llama repair. */
  restartLlama?: () => Promise<{ status: string; error?: string | null; errorTail?: string }>;
}

const STATEMENT_EXTS = new Set([".pdf", ".xlsx", ".xls", ".csv"]);

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Replace the user's home directory path (case-insensitively on Windows) so
 *  copied/downloaded reports don't reveal the local account name. */
export function redactHomePath(input: string): string {
  const home = homedir();
  if (!home) return input;
  const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let out = input.replace(new RegExp(escaped, "gi"), "<USER_HOME>");
  const forwardHome = home.replace(/\\/g, "/");
  if (forwardHome !== home) {
    const escapedFwd = forwardHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(escapedFwd, "gi"), "<USER_HOME>");
  }
  return out;
}

/** Idempotently create the runtime folders end users interact with. */
export function ensureRuntimeFolders(): { created: string[]; existing: string[] } {
  const targets = [
    fromProjectRoot("data"),
    fromProjectRoot("data/logs"),
    fromProjectRoot("data/models"),
    fromProjectRoot("data/backups"),
    fromProjectRoot("statements"),
  ];
  const created: string[] = [];
  const existing: string[] = [];
  for (const dir of targets) {
    if (existsSync(dir)) {
      existing.push(dir);
    } else {
      mkdirSync(dir, { recursive: true });
      created.push(dir);
    }
  }
  return { created, existing };
}

function getFreeDiskBytes(dir: string): number | null {
  try {
    const s = statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

function countStatementFiles(dir: string): number {
  if (!existsSync(dir)) return 0;
  let count = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && STATEMENT_EXTS.has(extname(ent.name).toLowerCase())) {
        count++;
      }
    }
  }
  return count;
}

function parseNodeMajor(v: string): number {
  const m = /^v?(\d+)/.exec(v);
  return m ? Number.parseInt(m[1]!, 10) : 0;
}

function checkDatabase(opts: DiagnosticsOptions): DiagnosticCheck {
  const dbPath = opts.dbPath ?? defaultDbConfig().path;
  if (!opts.db && !existsSync(dbPath)) {
    return {
      id: "database",
      label: "Database",
      status: "warn",
      summary: "Database file has not been created yet.",
      fix: "Restart BudgetKit to initialize data/budgetkit.db automatically.",
    };
  }
  try {
    const db = opts.db ?? openDb();
    const row = db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined;
    const resultVal = row ? String(Object.values(row)[0] ?? "unknown") : "unknown";
    const sizeBytes = existsSync(dbPath) ? statSync(dbPath).size : 0;
    const migRow = db
      .prepare("SELECT COUNT(*) AS n FROM schema_migrations")
      .get() as { n?: number } | undefined;
    const applied = Number(migRow?.n ?? 0);

    if (resultVal.toLowerCase() !== "ok") {
      return {
        id: "database",
        label: "Database",
        status: "error",
        summary: `Integrity check reported: ${resultVal}`,
        fix: "Restore a recent copy from data/backups or copy data/budgetkit.db before troubleshooting further.",
        repairAction: "check-db",
      };
    }
    if (applied < SCHEMA_VERSION) {
      return {
        id: "database",
        label: "Database",
        status: "warn",
        summary: `Schema v${applied} applied (expected v${SCHEMA_VERSION}); size ${formatBytes(sizeBytes)}.`,
        fix: "Restart BudgetKit to run pending database migrations.",
      };
    }
    return {
      id: "database",
      label: "Database",
      status: "ok",
      summary: `Healthy (schema v${applied}, ${formatBytes(sizeBytes)}, integrity ok).`,
    };
  } catch (e) {
    return {
      id: "database",
      label: "Database",
      status: "error",
      summary: `Could not inspect database: ${(e as Error).message}`,
      fix: "Close any other BudgetKit window and run Check database.",
      repairAction: "check-db",
    };
  }
}

export function collectDiagnostics(opts: DiagnosticsOptions = {}): DiagnosticsReport {
  const rootDir = fromProjectRoot(".");
  const freeDiskBytes = getFreeDiskBytes(rootDir);
  const system: DiagnosticsSystemInfo = {
    platform: platform(),
    release: release(),
    arch: arch(),
    nodeVersion: process.version,
    cpuCount: cpus().length,
    totalRamBytes: totalmem(),
    freeRamBytes: freemem(),
    freeDiskBytes,
  };

  const checks: DiagnosticCheck[] = [];

  // 1. Node.js runtime
  const nodeMajor = parseNodeMajor(process.version);
  checks.push(
    nodeMajor >= 24
      ? {
          id: "node",
          label: "Node.js runtime",
          status: "ok",
          summary: `${process.version} (supported).`,
        }
      : {
          id: "node",
          label: "Node.js runtime",
          status: "error",
          summary: `${process.version} is older than Node 24.`,
          fix: "Use the portable BudgetKit folder (includes Node) or install Node.js 24+.",
        },
  );

  // 2. Database
  checks.push(checkDatabase(opts));

  // 3. Required folders
  const requiredDirs = ["data", "data/logs", "data/models", "data/backups", "statements"];
  const missingDirs = requiredDirs.filter((rel) => !existsSync(fromProjectRoot(rel)));
  checks.push(
    missingDirs.length === 0
      ? {
          id: "folders",
          label: "App folders",
          status: "ok",
          summary: "data/, logs/, models/, backups/, and statements/ are ready.",
        }
      : {
          id: "folders",
          label: "App folders",
          status: "warn",
          summary: `Missing folder(s): ${missingDirs.join(", ")}.`,
          fix: "Click Create folders to initialize them cleanly.",
          repairAction: "create-folders",
        },
  );

  // 4. Statements folder count (count only — never expose filenames)
  const stmtCount = countStatementFiles(fromProjectRoot("statements"));
  checks.push({
    id: "statements",
    label: "Statements folder",
    status: "ok",
    summary:
      stmtCount === 0
        ? "Empty — drop bank/card PDF, XLSX, or CSV statements into ./statements/ to import."
        : `${stmtCount} statement file${stmtCount === 1 ? "" : "s"} found in ./statements/.`,
  });

  // 5. Local AI binary & build
  const binPath = findInstalledLlamaServer();
  const llamaBuild = !opts.skipHardwareProbes && binPath ? installedLlamaBuild(binPath) : null;
  const gpu = !opts.skipHardwareProbes && binPath ? detectGpu(binPath) : null;
  const vulkanOk = process.platform === "darwin" || hasVulkanBackend();

  if (!binPath) {
    checks.push({
      id: "llama_binary",
      label: "AI engine (llama.cpp)",
      status: "warn",
      summary: "Not installed yet (optional — core budgeting works without it).",
      fix: "Click Set up local LLM on this page to download llama.cpp and the AI model.",
    });
  } else if (!vulkanOk) {
    checks.push({
      id: "llama_binary",
      label: "AI engine (llama.cpp)",
      status: "warn",
      summary: "Installed, but Vulkan GPU backend library is missing (CPU only).",
      fix: "Click Re-run setup to replace with the GPU-capable Vulkan build.",
    });
  } else if (llamaBuild !== null && llamaBuild < MIN_LLAMA_BUILD) {
    checks.push({
      id: "llama_binary",
      label: "AI engine (llama.cpp)",
      status: "error",
      summary: `Build b${llamaBuild} is older than required b${MIN_LLAMA_BUILD} for K2 Horizon.`,
      fix: "Click Check for update and install the latest release, or click Re-run setup.",
    });
  } else {
    checks.push({
      id: "llama_binary",
      label: "AI engine (llama.cpp)",
      status: "ok",
      summary:
        llamaBuild !== null
          ? `Installed (build b${llamaBuild}, ${process.platform === "darwin" ? "Metal" : "Vulkan"} ready).`
          : "Installed (Vulkan library present).",
    });
  }

  // 6. GPU
  if (!binPath) {
    checks.push({
      id: "gpu",
      label: "Graphics acceleration",
      status: "ok",
      summary: "Checked after the AI engine is installed.",
    });
  } else if (gpu) {
    checks.push({
      id: "gpu",
      label: "Graphics acceleration",
      status: "ok",
      summary: `${gpu.name} (${(gpu.freeMiB / 1024).toFixed(1)} GB free / ${(gpu.totalMiB / 1024).toFixed(1)} GB total VRAM).`,
    });
  } else {
    checks.push({
      id: "gpu",
      label: "Graphics acceleration",
      status: "warn",
      summary: opts.skipHardwareProbes
        ? "GPU probe skipped."
        : "No Vulkan GPU detected — the AI assistant will run on CPU (slower).",
      fix: "Update your GPU drivers if you expect hardware acceleration.",
    });
  }

  // 7. Model file integrity (size + GGUF magic header)
  const modelStatuses = MODEL_REGISTRY.map((spec) => {
    const p = modelPathFor(spec);
    if (!existsSync(p)) return { spec, state: "missing" as const, size: 0, expected: MODEL_DIGESTS[spec.fileName]?.sizeBytes };
    const size = statSync(p).size;
    const expected = MODEL_DIGESTS[spec.fileName]?.sizeBytes;
    const magicOk = looksLikeValidGGUF(p);
    if (!magicOk) return { spec, state: "invalid" as const, size, expected };
    if (expected && size !== expected) return { spec, state: "size_mismatch" as const, size, expected };
    return { spec, state: "ok" as const, size, expected };
  });
  const anyModelOk = modelStatuses.some((m) => m.state === "ok");
  const badModel = modelStatuses.find((m) => m.state === "invalid" || m.state === "size_mismatch");
  if (badModel) {
    checks.push({
      id: "model",
      label: "AI model file",
      status: "error",
      summary:
        badModel.state === "invalid"
          ? `${badModel.spec.label} is incomplete or not a valid GGUF file (${formatBytes(badModel.size)}).`
          : `${badModel.spec.label} size is ${formatBytes(badModel.size)}, expected ${formatBytes(badModel.expected ?? 0)}.`,
      fix: "Click Re-run setup to re-download a fresh verified copy.",
    });
  } else if (anyModelOk) {
    const ok = modelStatuses.find((m) => m.state === "ok")!;
    checks.push({
      id: "model",
      label: "AI model file",
      status: "ok",
      summary: `${ok.spec.label} ready (${formatBytes(ok.size)}).`,
    });
  } else {
    checks.push({
      id: "model",
      label: "AI model file",
      status: "warn",
      summary: "No AI model downloaded yet (~4.4 GB optional download).",
      fix: "Click Set up local LLM when you want to enable the chat assistant.",
    });
  }

  // 8. RAM & disk headroom
  const ramGb = system.totalRamBytes / (1024 * 1024 * 1024);
  if (ramGb < 7.5) {
    checks.push({
      id: "memory",
      label: "System memory",
      status: "warn",
      summary: `${ramGb.toFixed(1)} GB RAM total — local AI may run slowly or need to close other apps.`,
      fix: "Budgeting works smoothly on low RAM; close browsers/tabs before running the local AI assistant.",
    });
  } else {
    checks.push({
      id: "memory",
      label: "System memory",
      status: "ok",
      summary: `${(system.freeRamBytes / (1024 * 1024 * 1024)).toFixed(1)} GB free / ${ramGb.toFixed(1)} GB total RAM.`,
    });
  }

  if (freeDiskBytes !== null) {
    const freeGb = freeDiskBytes / (1024 * 1024 * 1024);
    const minNeededGb = anyModelOk ? 1 : 6;
    checks.push(
      freeGb >= minNeededGb
        ? {
            id: "disk",
            label: "Free disk space",
            status: "ok",
            summary: `${freeGb.toFixed(1)} GB free.`,
          }
        : {
            id: "disk",
            label: "Free disk space",
            status: "warn",
            summary: `Only ${freeGb.toFixed(1)} GB free (${anyModelOk ? "1 GB" : "6 GB"} recommended).`,
            fix: "Free up disk space before downloading the AI model or importing many statements.",
          },
    );
  }

  // 9. Setup pipeline state
  const setup = setupSnapshot();
  if (setup.overall === "error") {
    checks.push({
      id: "setup",
      label: "AI setup state",
      status: "warn",
      summary: `Last setup run failed: ${setup.error ?? "unknown error"}`,
      fix: "Click Reset stuck setup, then try Set up local LLM again.",
      repairAction: "reset-setup",
    });
  } else if (setup.overall === "running") {
    checks.push({
      id: "setup",
      label: "AI setup state",
      status: "ok",
      summary: "Setup download is currently in progress.",
      fix: "If progress has been frozen for several minutes, click Reset stuck setup.",
      repairAction: "reset-setup",
    });
  }

  // 10. Live llama-server status
  if (opts.llamaStatus) {
    const s = opts.llamaStatus;
    if (s.status === "error") {
      checks.push({
        id: "llama_status",
        label: "AI assistant process",
        status: "error",
        summary: s.error ?? "AI engine failed to start.",
        fix: "Try Restart AI engine. If it keeps failing, copy the diagnostic report below.",
        repairAction: "restart-llama",
      });
    } else if (s.backendWarning) {
      checks.push({
        id: "llama_status",
        label: "AI assistant process",
        status: "warn",
        summary: s.backendWarning,
        fix: "Everything still works, just with reduced context or CPU speed.",
        repairAction: "restart-llama",
      });
    } else {
      const ctxNote = s.ctxSize ? `, ${Math.round(s.ctxSize / 1024)}k ctx` : "";
      checks.push({
        id: "llama_status",
        label: "AI assistant process",
        status: "ok",
        summary:
          s.status === "ready"
            ? `Running (${s.backendMode}${ctxNote}).`
            : s.status === "external"
              ? "Connected to external AI server."
              : s.status === "starting"
                ? "Starting up…"
                : "Stopped (starts automatically when a model is installed or when you click Start).",
      });
    }
  }

  const issues = checks.filter((c) => c.status !== "ok");
  const overall: CheckSeverity = issues.some((c) => c.status === "error")
    ? "error"
    : issues.some((c) => c.status === "warn")
      ? "warn"
      : "ok";

  const logs = recentDiagnosticLogs(opts.logLimit ?? 40).map((entry) => ({
    ...entry,
    message: redactHomePath(entry.message),
  }));

  const reportWithoutText: Omit<DiagnosticsReport, "reportText"> = {
    generatedAt: new Date().toISOString(),
    overall,
    system,
    gpu,
    llamaBuild,
    minLlamaBuild: MIN_LLAMA_BUILD,
    schemaVersion: SCHEMA_VERSION,
    checks,
    issues,
    logs,
  };

  return {
    ...reportWithoutText,
    reportText: formatDiagnosticsReport(reportWithoutText),
  };
}

export function formatDiagnosticsReport(
  report: Omit<DiagnosticsReport, "reportText">,
): string {
  const lines: string[] = [];
  lines.push("BudgetKit Diagnostic Report (redacted, no financial data)");
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push(`Overall:   ${report.overall.toUpperCase()}`);
  lines.push(
    `System:    ${report.system.platform} ${report.system.release} (${report.system.arch}), ` +
      `Node ${report.system.nodeVersion}, ${report.system.cpuCount} CPUs`,
  );
  lines.push(
    `Memory:    ${formatBytes(report.system.freeRamBytes)} free / ${formatBytes(report.system.totalRamBytes)} total`,
  );
  if (report.system.freeDiskBytes !== null) {
    lines.push(`Disk free: ${formatBytes(report.system.freeDiskBytes)}`);
  }
  lines.push(`Schema:    v${report.schemaVersion}`);
  lines.push(`Log file:  ${redactHomePath(resolveDiagLogPath())}`);
  lines.push("");
  lines.push("Checks:");
  for (const c of report.checks) {
    const tag = c.status === "ok" ? "[ OK ]" : c.status === "warn" ? "[WARN]" : "[FAIL]";
    lines.push(`  ${tag} ${c.label}: ${redactHomePath(c.summary)}`);
    if (c.fix && c.status !== "ok") lines.push(`         Fix: ${redactHomePath(c.fix)}`);
  }
  if (report.logs.length > 0) {
    lines.push("");
    lines.push("Recent events:");
    for (const entry of report.logs.slice(-25)) {
      lines.push(
        `  ${entry.ts} [${entry.level.toUpperCase()}] ${entry.source}: ${redactHomePath(entry.message)}`,
      );
    }
  }
  return lines.join("\n");
}

export interface RepairResult {
  ok: boolean;
  action: DiagnosticRepairAction;
  message: string;
}

export async function runDiagnosticRepair(
  action: DiagnosticRepairAction,
  opts: DiagnosticsOptions = {},
): Promise<RepairResult> {
  if (action === "create-folders") {
    const r = ensureRuntimeFolders();
    const msg =
      r.created.length === 0
        ? "All runtime folders already exist."
        : `Created ${r.created.length} folder(s).`;
    appendDiagnosticLog("repair", "info", `create-folders: ${msg}`);
    return { ok: true, action, message: msg };
  }

  if (action === "reset-setup") {
    resetSetupProgress();
    appendDiagnosticLog("repair", "info", "reset-setup: setup state reset to idle");
    return { ok: true, action, message: "Setup state cleared. You can re-run setup now." };
  }

  if (action === "check-db") {
    try {
      const db = opts.db ?? openDb();
      const row = db.prepare("PRAGMA integrity_check").get() as Record<string, unknown> | undefined;
      const status = row ? String(Object.values(row)[0] ?? "unknown") : "unknown";
      db.exec("PRAGMA wal_checkpoint(PASSIVE)");
      const ok = status.toLowerCase() === "ok";
      const msg = ok
        ? "Database integrity check passed and WAL checkpoint completed."
        : `Database integrity check reported: ${status}`;
      appendDiagnosticLog("repair", ok ? "info" : "error", `check-db: ${msg}`);
      return { ok, action, message: msg };
    } catch (e) {
      const msg = `Database check failed: ${(e as Error).message}`;
      appendDiagnosticLog("repair", "error", msg);
      return { ok: false, action, message: msg };
    }
  }

  if (action === "restart-llama") {
    if (!opts.restartLlama) {
      return {
        ok: false,
        action,
        message: "AI engine restart handler is not wired in this environment.",
      };
    }
    const r = await opts.restartLlama();
    const ok = r.status !== "error";
    const msg = ok
      ? `AI engine status: ${r.status}.`
      : r.errorTail ?? r.error ?? "AI engine failed to restart.";
    appendDiagnosticLog("repair", ok ? "info" : "error", `restart-llama: ${msg}`);
    return { ok, action, message: msg };
  }

  return { ok: false, action, message: "Unknown repair action." };
}
