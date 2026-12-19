// BudgetKit Windows portable launcher & self-check runner.
//
// Serves the built static UI from ./app/web and reverse-proxies /api/* to the
// Hono API child process on a private loopback port, so the entire app lives on
// a single local origin (127.0.0.1). Nothing is exposed to the network and
// nothing is written outside this folder.
//
// CLI flags:
//   --diagnose   Run self-debug checks without launching the app, print the
//                results, and save data/logs/diagnostic-report.txt.
//
// Environment variables (all optional):
//   PORT                 Preferred UI port (default 3000; auto-walks if busy)
//   BUDGETKIT_API_PORT   Preferred API port (default UI port + 1; auto-walks)
//   BUDGETKIT_NO_BROWSER Set to 1 to skip opening the default browser

import { spawn, spawnSync } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import {
  appendFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { arch, cpus, freemem, homedir, platform, release, totalmem } from "node:os";
import { createRequire } from "node:module";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(ROOT, "app", "web");
const API_ENTRY = join(ROOT, "app", "api", "dist", "index.js");
const MIGRATIONS_DIR = join(ROOT, "app", "api", "node_modules", "@budgetkit", "db", "src", "migrations");
const DATA_DIR = join(ROOT, "data");
const LOGS_DIR = join(DATA_DIR, "logs");
const LAUNCHER_LOG = join(LOGS_DIR, "launcher.log");
const REPORT_FILE = join(LOGS_DIR, "diagnostic-report.txt");
const STATEMENTS_DIR = join(ROOT, "statements");
const HOST = "127.0.0.1";
const MIN_LLAMA_BUILD = 11454;
const PORT_WALK = 20;
const MAX_LOG_BYTES = 1 * 1024 * 1024;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

function logLine(level, message) {
  const line = `${new Date().toISOString()} [${level.toUpperCase()}] ${message.replace(/\r?\n/g, " | ")}`;
  try {
    mkdirSync(LOGS_DIR, { recursive: true });
    if (existsSync(LAUNCHER_LOG) && statSync(LAUNCHER_LOG).size >= MAX_LOG_BYTES) {
      renameSync(LAUNCHER_LOG, `${LAUNCHER_LOG}.1`);
    }
    appendFileSync(LAUNCHER_LOG, line + "\n", "utf8");
  } catch {
    /* non-fatal if folder isn't writable yet */
  }
}

function redactHomePath(input) {
  const home = homedir();
  if (!home) return input;
  let out = input.replace(new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "<USER_HOME>");
  const fwd = home.replace(/\\/g, "/");
  if (fwd !== home) {
    out = out.replace(new RegExp(fwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "<USER_HOME>");
  }
  return out;
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fail(message, fix) {
  logLine("error", message);
  console.error("");
  console.error(`[BudgetKit] ERROR: ${message}`);
  if (fix) console.error(`[BudgetKit] Fix:   ${fix}`);
  console.error(`[BudgetKit] Log:   ${LAUNCHER_LOG}`);
  process.exit(1);
}

function checkFolderWritable(dir) {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `.write-test-${process.pid}.tmp`);
    writeFileSync(probe, "ok", "utf8");
    unlinkSync(probe);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function isPortFree(port, host = HOST) {
  return new Promise((res) => {
    const srv = createNetServer();
    srv.once("error", () => res(false));
    srv.listen({ port, host, exclusive: true }, () => {
      srv.close(() => res(true));
    });
  });
}

async function findFreePort(startPort, exclude = new Set()) {
  for (let i = 0; i < PORT_WALK; i++) {
    const candidate = startPort + i;
    if (candidate > 65535 || exclude.has(candidate)) continue;
    if (await isPortFree(candidate)) return candidate;
  }
  return null;
}

function parseLlamaBuild(output) {
  const m = /\bbuild\s+(\d+)\b/i.exec(output) ?? /\bversion:\s*(\d+)\b/i.exec(output);
  return m ? Number.parseInt(m[1], 10) : null;
}

function checkDbQuick(dbPath) {
  if (!existsSync(dbPath)) return { status: "ok", summary: "Not created yet (created on first run)." };
  try {
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare("PRAGMA quick_check").get();
      const val = row ? String(Object.values(row)[0] ?? "unknown") : "unknown";
      const size = statSync(dbPath).size;
      if (val.toLowerCase() !== "ok") {
        return {
          status: "error",
          summary: `Integrity check reported: ${val}`,
          fix: "Restore a backup from data\\backups\\ before making changes.",
        };
      }
      return { status: "ok", summary: `Healthy (${formatBytes(size)}, quick_check ok).` };
    } finally {
      db.close();
    }
  } catch (e) {
    return {
      status: "warn",
      summary: `Could not open database read-only: ${e.message}`,
      fix: "Close any open BudgetKit window and run Diagnose BudgetKit.bat again.",
    };
  }
}

async function runDiagnose() {
  const checks = [];
  const push = (label, status, summary, fix) => checks.push({ label, status, summary, fix });

  const major = Number.parseInt(process.version.replace(/^v/, ""), 10) || 0;
  push(
    "Node.js runtime",
    major >= 24 ? "ok" : "error",
    `${process.version}`,
    major >= 24 ? undefined : "Re-extract the complete BudgetKit portable folder (includes Node).",
  );

  const requiredFiles = [
    ["Web interface", join(WEB_DIR, "index.html")],
    ["API server", API_ENTRY],
    ["Database migrations", MIGRATIONS_DIR],
    ["Workspace marker", join(ROOT, "pnpm-workspace.yaml")],
  ];
  for (const [label, target] of requiredFiles) {
    const ok = existsSync(target);
    push(
      label,
      ok ? "ok" : "error",
      ok ? "Present" : `Missing: ${redactHomePath(target)}`,
      ok ? undefined : "Extract the full BudgetKit ZIP again (do not move files out individually).",
    );
  }

  const writable = checkFolderWritable(DATA_DIR);
  push(
    "Data folder writable",
    writable.ok ? "ok" : "error",
    writable.ok ? "Writable" : writable.error,
    writable.ok ? undefined : "Move BudgetKit to Documents or Desktop (not inside Program Files or a ZIP).",
  );

  const p3000 = await isPortFree(3000);
  const p3001 = await isPortFree(3001);
  push(
    "Local ports (3000/3001)",
    p3000 && p3001 ? "ok" : "warn",
    `3000: ${p3000 ? "free" : "busy"}, 3001: ${p3001 ? "free" : "busy"}`,
    p3000 && p3001 ? undefined : "BudgetKit automatically picks the next free ports on startup.",
  );

  const ramGb = totalmem() / (1024 * 1024 * 1024);
  push(
    "System memory",
    ramGb >= 7.5 ? "ok" : "warn",
    `${formatBytes(freemem())} free / ${formatBytes(totalmem())} total`,
    ramGb >= 7.5 ? undefined : "Core budgeting runs fine; close extra apps before using local AI.",
  );

  try {
    const s = statfsSync(ROOT);
    const freeBytes = Number(s.bavail) * Number(s.bsize);
    const freeGb = freeBytes / (1024 * 1024 * 1024);
    push(
      "Free disk space",
      freeGb >= 6 ? "ok" : "warn",
      `${formatBytes(freeBytes)} free`,
      freeGb >= 6 ? undefined : "Free at least 6 GB before downloading the optional local AI model.",
    );
  } catch {
    /* ignore */
  }

  const dbCheck = checkDbQuick(process.env.BUDGETKIT_DB ?? join(DATA_DIR, "budgetkit.db"));
  push("Database", dbCheck.status, dbCheck.summary, dbCheck.fix);

  const binPath = join(ROOT, "bin", "llama-cpp", "llama-server.exe");
  const vulkanPath = join(ROOT, "bin", "llama-cpp", "ggml-vulkan.dll");
  if (!existsSync(binPath)) {
    push(
      "AI engine (optional)",
      "warn",
      "Not downloaded yet.",
      "Open the Setup tab inside BudgetKit and click Set up local LLM when ready.",
    );
  } else {
    let build = null;
    try {
      const res = spawnSync(binPath, ["--version"], { encoding: "utf8", timeout: 5000, windowsHide: true });
      build = parseLlamaBuild(`${res.stdout ?? ""}\n${res.stderr ?? ""}`);
    } catch {
      /* ignore */
    }
    const vulkanOk = existsSync(vulkanPath);
    if (build !== null && build < MIN_LLAMA_BUILD) {
      push(
        "AI engine (optional)",
        "error",
        `Build b${build} < required b${MIN_LLAMA_BUILD}.`,
        "Open Setup inside BudgetKit and click Check for update or Re-run setup.",
      );
    } else if (!vulkanOk) {
      push(
        "AI engine (optional)",
        "warn",
        `Installed${build ? ` (b${build})` : ""}, Vulkan DLL missing (CPU only).`,
        "Open Setup inside BudgetKit and click Re-run setup for GPU acceleration.",
      );
    } else {
      push("AI engine (optional)", "ok", `Installed${build ? ` (build b${build})` : ""}, Vulkan ready.`);
    }
  }

  const modelsDir = join(DATA_DIR, "models");
  let ggufCount = 0;
  if (existsSync(modelsDir)) {
    try {
      ggufCount = readdirSync(modelsDir).filter((f) => f.toLowerCase().endsWith(".gguf")).length;
    } catch {
      /* ignore */
    }
  }
  push(
    "AI model (optional)",
    ggufCount > 0 ? "ok" : "warn",
    ggufCount > 0 ? `${ggufCount} model file(s) present.` : "Not downloaded yet (~4.4 GB optional).",
    ggufCount > 0 ? undefined : "Open Setup inside BudgetKit to download K2 Horizon 3.7B (Q6_K).",
  );

  let overall = "OK";
  if (checks.some((c) => c.status === "error")) overall = "ERROR";
  else if (checks.some((c) => c.status === "warn")) overall = "WARN";

  const lines = [];
  lines.push("BudgetKit Portable Self-Check Report (redacted, no financial data)");
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push(`Overall:   ${overall}`);
  lines.push(`System:    ${platform()} ${release()} (${arch()}), Node ${process.version}, ${cpus().length} CPUs`);
  lines.push(`Folder:    ${redactHomePath(ROOT)}`);
  lines.push("");
  lines.push("Checks:");
  for (const c of checks) {
    const tag = c.status === "ok" ? "[ OK ]" : c.status === "warn" ? "[WARN]" : "[FAIL]";
    lines.push(`  ${tag} ${c.label}: ${c.summary}`);
    if (c.fix) lines.push(`         Fix: ${c.fix}`);
  }
  const text = lines.join("\n");
  console.log(text);
  try {
    mkdirSync(LOGS_DIR, { recursive: true });
    writeFileSync(REPORT_FILE, text + "\n", "utf8");
    console.log("");
    console.log(`Saved report to: ${REPORT_FILE}`);
  } catch (e) {
    console.error(`Could not save report file: ${e.message}`);
  }
  process.exit(overall === "ERROR" ? 1 : 0);
}

if (process.argv.includes("--diagnose")) {
  await runDiagnose();
}

// ---------------------------------------------------------------------------
// Startup preflight checks
// ---------------------------------------------------------------------------
const nodeMajor = Number.parseInt(process.version.replace(/^v/, ""), 10) || 0;
if (nodeMajor < 24) {
  fail(
    `Node ${process.version} is too old (BudgetKit needs Node 24 or newer).`,
    "Re-extract the complete BudgetKit portable folder and run Start BudgetKit.bat.",
  );
}
if (!existsSync(API_ENTRY)) {
  fail(
    `Missing API build at ${API_ENTRY}`,
    "The folder looks incomplete. Re-extract the BudgetKit ZIP and make sure all subfolders exist.",
  );
}
if (!existsSync(join(WEB_DIR, "index.html"))) {
  fail(
    `Missing web UI build at ${WEB_DIR}`,
    "The folder looks incomplete. Re-extract the BudgetKit ZIP and make sure all subfolders exist.",
  );
}
if (!existsSync(join(ROOT, "pnpm-workspace.yaml"))) {
  fail(
    "Missing pnpm-workspace.yaml marker file.",
    "Re-extract the BudgetKit ZIP cleanly — do not delete files from the top folder.",
  );
}
const writable = checkFolderWritable(DATA_DIR);
if (!writable.ok) {
  fail(
    `Cannot write to the data folder (${writable.error}).`,
    "Move the BudgetKit folder to your Desktop or Documents folder (not inside Program Files or a ZIP file).",
  );
}
mkdirSync(LOGS_DIR, { recursive: true });
mkdirSync(STATEMENTS_DIR, { recursive: true });

// Auto-pick free loopback ports so busy port 3000/3001 never crashes a non-technical user.
const preferredPublicPort = Number(process.env.PORT ?? 3000);
const publicPort = await findFreePort(preferredPublicPort);
if (publicPort === null) {
  fail(
    `Ports ${preferredPublicPort}-${preferredPublicPort + PORT_WALK - 1} are all busy.`,
    "Close other local web apps or restart your computer, then run Start BudgetKit.bat again.",
  );
}
const preferredApiPort = Number(process.env.BUDGETKIT_API_PORT ?? publicPort + 1);
const apiPort = await findFreePort(preferredApiPort, new Set([publicPort]));
if (apiPort === null) {
  fail(
    `Could not find a free internal port starting at ${preferredApiPort}.`,
    "Close other local apps or restart your computer, then try again.",
  );
}
if (publicPort !== preferredPublicPort) {
  console.log(`[BudgetKit] Port ${preferredPublicPort} was busy — using port ${publicPort} instead.`);
  logLine("warn", `preferred port ${preferredPublicPort} busy; selected ${publicPort}`);
}

// ---------------------------------------------------------------------------
// API child process
// ---------------------------------------------------------------------------
let api = null;
let shuttingDown = false;

function startApi() {
  logLine("info", `starting API child on ${HOST}:${apiPort} (UI on ${HOST}:${publicPort})`);
  api = spawn(process.execPath, [API_ENTRY], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(apiPort),
      HOST,
      BUDGETKIT_DB: process.env.BUDGETKIT_DB ?? join(DATA_DIR, "budgetkit.db"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  api.stdout?.on("data", (chunk) => {
    const s = chunk.toString("utf8");
    process.stdout.write(s);
    if (s.trim()) logLine("info", `api: ${s.trim()}`);
  });
  api.stderr?.on("data", (chunk) => {
    const s = chunk.toString("utf8");
    process.stderr.write(s);
    if (s.trim()) logLine("warn", `api: ${s.trim()}`);
  });
  api.on("error", (err) => fail(`Could not start the API server: ${err.message}`, "Run Diagnose BudgetKit.bat for details."));
  api.on("exit", (code, signal) => {
    if (shuttingDown) return;
    logLine("error", `API exited unexpectedly (code=${code} signal=${signal})`);
    console.error("");
    console.error(`[BudgetKit] The backend stopped unexpectedly (code=${code} signal=${signal}).`);
    console.error(`[BudgetKit] Run "Diagnose BudgetKit.bat" or inspect ${LAUNCHER_LOG}`);
    process.exit(code ?? 1);
  });
}

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  logLine("info", `shutting down (code=${code})`);
  try {
    api?.kill("SIGTERM");
  } catch {
    /* already gone */
  }
  try {
    server.close();
  } catch {
    /* not bound yet */
  }
  process.exit(code);
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
process.on("uncaughtException", (err) => {
  logLine("error", `launcher uncaughtException: ${err.stack ?? err.message}`);
  fail(`Unexpected launcher error: ${err.message}`, "Run Diagnose BudgetKit.bat for details.");
});
process.on("exit", () => {
  try {
    api?.kill();
  } catch {
    /* already gone */
  }
});

// ---------------------------------------------------------------------------
// Static file serving + SSE-safe /api/* reverse proxy
// ---------------------------------------------------------------------------
function resolveStatic(urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath.split("?")[0]);
  } catch {
    return null;
  }
  if (decoded.endsWith("/")) decoded += "index.html";
  const candidate = resolve(WEB_DIR, "." + normalize(decoded));
  if (candidate !== WEB_DIR && !candidate.startsWith(WEB_DIR + sep)) return null;
  if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  return null;
}

function sendFile(res, filePath, status = 200) {
  const type = MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";
  const headers = { "content-type": type, "content-length": statSync(filePath).size };
  headers["cache-control"] = filePath.includes(`${sep}immutable${sep}`)
    ? "public, max-age=31536000, immutable"
    : "no-cache";
  res.writeHead(status, headers);
  createReadStream(filePath).pipe(res);
}

function proxy(req, res) {
  const upstream = httpRequest(
    { host: HOST, port: apiPort, method: req.method, path: req.url, headers: req.headers },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstream.setNoDelay(true);
  upstream.on("error", (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "api_unreachable", message: err.message }));
    } else {
      res.destroy();
    }
  });
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
}

const server = createServer((req, res) => {
  const url = req.url ?? "/";
  if (url === "/api" || url.startsWith("/api/")) return proxy(req, res);

  const file = resolveStatic(url);
  if (file) return sendFile(res, file);
  const fallback = join(WEB_DIR, "index.html");
  if (req.method === "GET" || req.method === "HEAD") return sendFile(res, fallback, 200);
  res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
  res.end("Method Not Allowed");
});

server.on("error", (err) => {
  fail(
    `Could not start BudgetKit web server on port ${publicPort}: ${err.message}`,
    "Run Diagnose BudgetKit.bat for details.",
  );
});

async function waitForHealth(url, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {
      /* API still booting */
    }
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
}

server.listen(publicPort, HOST, async () => {
  const base = `http://${HOST}:${publicPort}`;
  console.log("=========================================================");
  console.log(`  BudgetKit is running at ${base}`);
  console.log(`  Your data stays in:     ${DATA_DIR}`);
  console.log(`  Statements go in:       ${STATEMENTS_DIR}`);
  console.log("  Keep this window open while using BudgetKit.");
  console.log("  Close this window (or press Ctrl+C) to stop.");
  console.log("=========================================================");
  console.log("");

  startApi();
  const health = await waitForHealth(`${base}/api/health`);
  if (!health) {
    logLine("error", "API health check timed out after 60s");
    console.error("[BudgetKit] The backend did not answer within 60 seconds.");
    console.error('[BudgetKit] Run "Diagnose BudgetKit.bat" to check for problems.');
    return;
  }
  logLine("info", `API ready at ${base} (schema v${health.schemaVersion})`);
  console.log(`[BudgetKit] Ready (database schema v${health.schemaVersion}).`);

  if (process.env.BUDGETKIT_NO_BROWSER === "1") return;
  spawn("cmd", ["/c", "start", "", base], { detached: true, stdio: "ignore" }).unref();
  console.log("[BudgetKit] Opened your browser.");
});
