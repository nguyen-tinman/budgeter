// /api/backup — one-click database backup download & local export for
// non-technical users (replaces needing to run CLI scripts or hunt for data/).

import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { exportDatabase, openDb } from "@budgetkit/db";
import { appendDiagnosticLog } from "../services/diag_log.js";

export function backupRouter(): Hono {
  const router = new Hono();

  /** Export a verified snapshot into ./data/exports/ and return its metadata. */
  router.post("/export", async (c) => {
    try {
      const res = await exportDatabase();
      // Re-open the singleton DB immediately so subsequent requests stay warm.
      openDb();
      appendDiagnosticLog("backup", "info", `exported backup (${res.manifest.file_size_bytes} bytes)`);
      return c.json({
        ok: true,
        fileName: basename(res.bundlePath),
        sizeBytes: res.manifest.file_size_bytes,
        exportedAt: res.manifest.exported_at,
        sha256: res.manifest.file_sha256,
        schemaVersion: res.manifest.schema_version,
      });
    } catch (e) {
      openDb();
      appendDiagnosticLog("backup", "error", `export failed: ${(e as Error).message}`);
      return c.json({ ok: false, error: (e as Error).message }, 500);
    }
  });

  /** Export a fresh snapshot AND stream the .db file as a browser download. */
  router.get("/download", async (c) => {
    try {
      const res = await exportDatabase();
      openDb();
      const bytes = readFileSync(res.bundlePath);
      const day = res.manifest.exported_at.slice(0, 10);
      const downloadName = `budgetkit-backup-${day}.db`;
      appendDiagnosticLog("backup", "info", `downloaded backup (${bytes.byteLength} bytes)`);
      return new Response(bytes, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${downloadName}"`,
          "content-length": String(bytes.byteLength),
          "cache-control": "no-store",
        },
      });
    } catch (e) {
      openDb();
      appendDiagnosticLog("backup", "error", `download failed: ${(e as Error).message}`);
      return c.json({ ok: false, error: (e as Error).message }, 500);
    }
  });

  return router;
}
