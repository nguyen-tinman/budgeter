// /api/statements — in-browser upload endpoint so non-technical users can
// drag-and-drop or browse for PDF, XLSX, XLS, and CSV bank statements without
// manually hunting for the ./statements/ folder in Windows Explorer.
//
// Security boundaries:
//   - Only allowlisted extensions (.pdf, .xlsx, .xls, .csv) are accepted.
//   - Filenames are strictly sanitized to a flat basename (no path traversal).
//   - Files land inside <project-root>/statements/uploads/.
//   - Identical content with the same filename is deduplicated cleanly; a
//     different file with the same name gets a -2 / -3 suffix rather than
//     clobbering an older statement.

import { Hono } from "hono";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { appendDiagnosticLog } from "../services/diag_log.js";

const ALLOWED_EXTS = new Set([".pdf", ".xlsx", ".xls", ".csv"]);
const MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MB per file

function sanitizeFileName(raw: string): string {
  const base = basename(raw.replace(/\\/g, "/")).trim();
  const ext = extname(base).toLowerCase();
  const stem = base
    .slice(0, base.length - ext.length)
    .replace(/[^a-zA-Z0-9._ -]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return `${stem || "statement"}${ext}`;
}

function sha256Buf(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function pickDestination(dir: string, cleanName: string, data: Buffer): { path: string; skippedDuplicate: boolean } {
  const ext = extname(cleanName);
  const stem = cleanName.slice(0, cleanName.length - ext.length);
  const incomingHash = sha256Buf(data);

  for (let i = 0; i < 100; i++) {
    const candidateName = i === 0 ? cleanName : `${stem}-${i + 1}${ext}`;
    const full = join(dir, candidateName);
    if (!existsSync(full)) return { path: full, skippedDuplicate: false };
    try {
      const existing = readFileSync(full);
      if (sha256Buf(existing) === incomingHash) {
        return { path: full, skippedDuplicate: true };
      }
    } catch {
      /* try next suffix */
    }
  }
  return { path: join(dir, `${stem}-${Date.now()}${ext}`), skippedDuplicate: false };
}

export interface StatementsRouterOptions {
  /** Override upload root for hermetic tests. Defaults to <cwd>/statements/uploads. */
  uploadDir?: string;
}

export function statementsRouter(opts: StatementsRouterOptions = {}): Hono {
  const router = new Hono();

  router.post("/upload", async (c) => {
    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      return c.json({ ok: false, error: "invalid_multipart", message: "Expected multipart form data." }, 400);
    }

    interface UploadedFileLike {
      name: string;
      size: number;
      arrayBuffer(): Promise<ArrayBuffer>;
    }
    const isFileLike = (v: unknown): v is UploadedFileLike =>
      typeof v === "object" &&
      v !== null &&
      typeof (v as UploadedFileLike).arrayBuffer === "function" &&
      typeof (v as UploadedFileLike).size === "number";

    const rawEntries: unknown[] = [...form.getAll("files"), ...form.getAll("file")];
    const entries = rawEntries.filter(isFileLike);
    if (entries.length === 0) {
      return c.json({ ok: false, error: "no_files", message: "Choose at least one PDF, XLSX, XLS, or CSV file." }, 400);
    }

    const destDir = opts.uploadDir ?? resolve("statements", "uploads");
    mkdirSync(destDir, { recursive: true });

    const saved: Array<{ fileName: string; sizeBytes: number; duplicate: boolean }> = [];
    const rejected: Array<{ fileName: string; reason: string }> = [];

    for (const file of entries) {
      const cleanName = sanitizeFileName(file.name || "statement");
      const ext = extname(cleanName).toLowerCase();
      if (!ALLOWED_EXTS.has(ext)) {
        rejected.push({
          fileName: cleanName,
          reason: `Unsupported file type "${ext || "(none)"}". Use PDF, XLSX, XLS, or CSV.`,
        });
        continue;
      }
      if (file.size === 0) {
        rejected.push({ fileName: cleanName, reason: "File is empty." });
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        rejected.push({ fileName: cleanName, reason: "File exceeds 20 MB limit." });
        continue;
      }

      const buf = Buffer.from(await file.arrayBuffer());
      const { path, skippedDuplicate } = pickDestination(destDir, cleanName, buf);
      if (!skippedDuplicate) {
        writeFileSync(path, buf);
      }
      saved.push({
        fileName: basename(path),
        sizeBytes: buf.byteLength,
        duplicate: skippedDuplicate,
      });
    }

    appendDiagnosticLog(
      "statements",
      "info",
      `uploaded ${saved.length} file(s), rejected ${rejected.length} file(s)`,
    );

    if (saved.length === 0 && rejected.length > 0) {
      return c.json({ ok: false, saved, rejected, message: rejected[0]!.reason }, 400);
    }
    return c.json({ ok: true, saved, rejected });
  });

  return router;
}
