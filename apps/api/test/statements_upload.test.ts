import { describe, it, expect, afterAll } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statementsRouter } from "../src/routes/statements.js";

const dir = mkdtempSync(join(tmpdir(), "bk-upload-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("POST /api/statements/upload", () => {
  const app = new Hono();
  app.route("/api/statements", statementsRouter({ uploadDir: dir }));

  it("saves valid CSV files, deduplicates identical uploads, and rejects unsupported types", async () => {
    const fd = new FormData();
    fd.append(
      "files",
      new File(["Date,Description,Amount\n01/15/2026,Coffee,-5.00\n"], "../evil/my bank.csv", {
        type: "text/csv",
      }),
    );
    fd.append("files", new File(["hello"], "malware.exe", { type: "application/octet-stream" }));

    const r1 = await app.request("/api/statements/upload", { method: "POST", body: fd });
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as {
      ok: boolean;
      saved: Array<{ fileName: string; duplicate: boolean }>;
      rejected: Array<{ fileName: string }>;
    };
    expect(b1.ok).toBe(true);
    expect(b1.saved).toHaveLength(1);
    expect(b1.saved[0]!.fileName).toBe("my bank.csv");
    expect(b1.saved[0]!.duplicate).toBe(false);
    expect(b1.rejected).toHaveLength(1);
    expect(existsSync(join(dir, "my bank.csv"))).toBe(true);

    // Identical re-upload is detected as duplicate without creating a second file
    const fd2 = new FormData();
    fd2.append(
      "files",
      new File(["Date,Description,Amount\n01/15/2026,Coffee,-5.00\n"], "my bank.csv", {
        type: "text/csv",
      }),
    );
    const r2 = await app.request("/api/statements/upload", { method: "POST", body: fd2 });
    const b2 = (await r2.json()) as { saved: Array<{ duplicate: boolean }> };
    expect(b2.saved[0]!.duplicate).toBe(true);
  });
});
