// /api/diagnostics — self-debug health report + allowlisted one-click repairs.
//
//   GET  /api/diagnostics         — structured checks, logs, and redacted text report
//   POST /api/diagnostics/repair  — execute one strictly allowlisted repair action

import { Hono } from "hono";
import {
  collectDiagnostics,
  REPAIR_ACTIONS,
  runDiagnosticRepair,
  type DiagnosticRepairAction,
  type DiagnosticsOptions,
} from "../services/diagnostics.js";

export interface DiagnosticsRouterOptions extends Omit<DiagnosticsOptions, "llamaStatus"> {
  getLlamaStatus?: () => DiagnosticsOptions["llamaStatus"];
}

export function diagnosticsRouter(opts: DiagnosticsRouterOptions = {}): Hono {
  const router = new Hono();

  router.get("/", (c) => {
    const report = collectDiagnostics({
      db: opts.db,
      dbPath: opts.dbPath,
      llamaStatus: opts.getLlamaStatus?.(),
      skipHardwareProbes: opts.skipHardwareProbes,
      logLimit: opts.logLimit,
    });
    return c.json(report);
  });

  router.post("/repair", async (c) => {
    let body: { action?: unknown } = {};
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "invalid_json" }, 400);
    }
    const action = body.action;
    if (
      typeof action !== "string" ||
      !(REPAIR_ACTIONS as readonly string[]).includes(action)
    ) {
      return c.json(
        {
          ok: false,
          error: "invalid_action",
          allowed: REPAIR_ACTIONS,
        },
        400,
      );
    }
    const result = await runDiagnosticRepair(action as DiagnosticRepairAction, opts);
    return c.json(result, result.ok ? 200 : 500);
  });

  return router;
}
