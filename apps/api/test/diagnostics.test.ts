import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";
import { homedir } from "node:os";
import { join } from "node:path";
import { openDb, migrate } from "@budgetkit/db";
import { appendDiagnosticLog, resetDiagnosticRing } from "../src/services/diag_log.js";
import {
  collectDiagnostics,
  redactHomePath,
  runDiagnosticRepair,
} from "../src/services/diagnostics.js";
import { diagnosticsRouter } from "../src/routes/diagnostics.js";
import { beginRun, snapshot } from "../src/services/setup_progress.js";

describe("diagnostics", () => {
  beforeEach(() => {
    resetDiagnosticRing();
  });

  it("redacts the user home directory path in both slash styles", () => {
    const home = homedir();
    const back = join(home, "Documents", "BudgetKit", "data", "logs", "budgetkit.log");
    const fwd = back.replace(/\\/g, "/");
    expect(redactHomePath(back)).not.toContain(home);
    expect(redactHomePath(back)).toContain("<USER_HOME>");
    expect(redactHomePath(fwd)).not.toContain(home.replace(/\\/g, "/"));
    expect(redactHomePath(fwd)).toContain("<USER_HOME>");
  });

  it("collects structured checks, logs, and redacted report text", () => {
    const db = openDb();
    migrate(db);
    appendDiagnosticLog("test", "warn", `sample event at ${homedir()}\\secret\\file`);

    const report = collectDiagnostics({
      db,
      skipHardwareProbes: true,
      llamaStatus: {
        status: "ready",
        url: "http://127.0.0.1:8090",
        pid: 1234,
        external: false,
        error: null,
        backendMode: "vulkan",
        backendWarning: null,
        ctxSize: 65536,
      },
    });

    expect(report.checks.some((c) => c.id === "node" && c.status === "ok")).toBe(true);
    expect(report.checks.some((c) => c.id === "database" && c.status === "ok")).toBe(true);
    expect(report.checks.some((c) => c.id === "llama_status" && c.summary.includes("64k ctx"))).toBe(true);
    expect(report.logs.some((l) => l.message.includes("<USER_HOME>"))).toBe(true);
    expect(report.reportText).toContain("BudgetKit Diagnostic Report");
    expect(report.reportText).not.toContain(homedir());
  });

  it("supports allowlisted repairs via service and HTTP router", async () => {
    const db = openDb();
    migrate(db);
    beginRun();
    expect(snapshot().overall).toBe("running");

    const resetRes = await runDiagnosticRepair("reset-setup", { db });
    expect(resetRes.ok).toBe(true);
    expect(snapshot().overall).toBe("idle");

    const dbRes = await runDiagnosticRepair("check-db", { db });
    expect(dbRes.ok).toBe(true);

    const app = new Hono();
    app.route(
      "/api/diagnostics",
      diagnosticsRouter({
        db,
        skipHardwareProbes: true,
        restartLlama: async () => ({ status: "ready" }),
      }),
    );

    const getRes = await app.request("/api/diagnostics");
    expect(getRes.status).toBe(200);
    const body = (await getRes.json()) as { checks: unknown[]; reportText: string };
    expect(body.checks.length).toBeGreaterThan(3);
    expect(body.reportText).toContain("Diagnostic Report");

    const badRes = await app.request("/api/diagnostics/repair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "rm -rf /" }),
    });
    expect(badRes.status).toBe(400);

    const restartRes = await app.request("/api/diagnostics/repair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "restart-llama" }),
    });
    expect(restartRes.status).toBe(200);
    expect(((await restartRes.json()) as { ok: boolean }).ok).toBe(true);
  });
});
