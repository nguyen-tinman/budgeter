import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, closeDb, migrate, buildToolCtx } from "@budgetkit/db";
import type { LlamaClient } from "../src/services/llama_client.js";
import {
  applyAiParsedProposals,
  chunkStatementLines,
  chunkStatementLinesWithStatus,
  parseAiTransactionsJson,
  parseStatementWithAi,
  resolveStatementFile,
} from "../src/services/ai_statement_parser.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "bk-ai-parse-"));
const stmtRoot = join(tmpRoot, "statements");
mkdirSync(join(stmtRoot, "uploads"), { recursive: true });
afterAll(() => {
  closeDb();
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("ai_statement_parser helpers", () => {
  it("resolves files by subpath or basename inside statementsRoot and blocks traversal", () => {
    const f = join(stmtRoot, "uploads", "weird-bank.csv");
    writeFileSync(f, "A,B,C\n1,2,3\n", "utf8");
    const outside = join(tmpRoot, "secret.txt");
    writeFileSync(outside, "nope", "utf8");

    const bySub = resolveStatementFile("uploads/weird-bank.csv", { statementsRoot: stmtRoot });
    expect(bySub?.fileName).toBe("weird-bank.csv");

    const byBase = resolveStatementFile("WEIRD-BANK.CSV", { statementsRoot: stmtRoot });
    expect(byBase?.fileName).toBe("weird-bank.csv");

    const escaped = resolveStatementFile("../secret.txt", { statementsRoot: stmtRoot });
    expect(escaped).toBeNull();
  });

  it("chunks long statements while repeating header context", () => {
    const lines = [
      "MY CREDIT UNION STATEMENT",
      "Period: Jan 2026",
      ...Array.from({ length: 40 }, (_, i) => `2026-01-${String((i % 28) + 1).padStart(2, "0")} MERCHANT_${i} -$10.00`),
    ];
    const chunks = chunkStatementLines(lines, 500, 6);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[1]).toContain("MY CREDIT UNION STATEMENT");
  });

  it("reports truncation when a statement exceeds the chunk cap", () => {
    const lines = [
      "MY CREDIT UNION STATEMENT",
      "Period: Jan 2026",
      ...Array.from({ length: 80 }, (_, i) => `2026-01-${String((i % 28) + 1).padStart(2, "0")} MERCHANT_${i} -$10.00`),
    ];
    const { chunks, truncated } = chunkStatementLinesWithStatus(lines, 200, 3);
    expect(chunks.length).toBe(3);
    expect(truncated).toBe(true);
    const joined = chunks.join("\n");
    expect(joined).not.toContain("MERCHANT_79");
  });

  it("defensively parses JSON arrays wrapped in think blocks, code fences, or truncated tails", () => {
    const cats = ["Housing", "Food", "Subscriptions", "Discretionary"];
    const reply =
      "<ifm|think>let me check the dates</ifm|think>\n" +
      "```json\n" +
      '[{"date":"2026-01-05","merchant":"Trader Joe\'s","amount":-64.50,"category":"Food"},' +
      '{"date":"2026-01-06","merchant":"Netflix","amount":-15.99,"category":"Subscriptions"},' +
      '{"date":"2026-01-07","merchant":"Truncated'
      ;
    const rows = parseAiTransactionsJson(reply, cats);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      date: "2026-01-05",
      merchant: "Trader Joe's",
      amount: -64.5,
      category: "Food",
    });
    expect(rows[1]!.category).toBe("Subscriptions");
  });
});

describe("parseStatementWithAi + applyAiParsedProposals", () => {
  it("extracts proposals from an unsupported template via mock LLM and commits selected rows cleanly", async () => {
    const f = join(stmtRoot, "uploads", "regional-bank.txt");
    writeFileSync(
      f,
      "REGIONAL BANK ACTIVITY\nJan 05 | CORNER GROCERY | Debit $52.40\nJan 10 | STREAMING CO | Debit $15.99\nJan 12 | PAYMENT RECEIVED | Credit $200.00\n",
      "utf8",
    );

    closeDb();
    const db = openDb({ path: join(tmpRoot, "ai-parse-test.db") });
    migrate(db);
    const ctx = buildToolCtx(db, "in_app_llm");
    const wsId = ctx.workspaces.list()[0]!.id;

    const fakeClient = {
      chat: async () => ({
        choices: [
          {
            message: {
              role: "assistant" as const,
              content: JSON.stringify([
                { date: "2026-01-05", merchant: "Corner Grocery", amount: -52.4, category: "Food" },
                { date: "2026-01-10", merchant: "Streaming Co", amount: -15.99, category: "Subscriptions" },
                { date: "2026-01-12", merchant: "Payment Received", amount: 200, category: "Discretionary" },
              ]),
            },
            finish_reason: "stop",
          },
        ],
      }),
    } as unknown as LlamaClient;

    const progress: string[] = [];
    const parsed = await parseStatementWithAi(fakeClient, ctx, "regional-bank.txt", {
      statementsRoot: stmtRoot,
      onProgress: (t) => progress.push(t),
    });
    expect(parsed.totalTxns).toBe(3);
    // Credits are skipped in expense proposals; 2 charges become reviewable proposals.
    expect(parsed.proposals).toHaveLength(2);
    expect(progress.join("")).toContain("regional-bank.txt");
    // Read-only guarantee: nothing written yet.
    expect(ctx.expenses.list(wsId)).toHaveLength(0);

    const applied = applyAiParsedProposals(ctx, wsId, parsed.proposals, {
      relativePath: "uploads/regional-bank.txt",
      statementsRoot: stmtRoot,
    });
    expect(applied.added).toBe(2);
    expect(applied.skippedDuplicates).toBe(0);
    expect(ctx.expenses.list(wsId)).toHaveLength(2);

    // Re-applying identical proposals skips duplicates cleanly.
    const again = applyAiParsedProposals(ctx, wsId, parsed.proposals, {
      relativePath: "uploads/regional-bank.txt",
      statementsRoot: stmtRoot,
    });
    expect(again.added).toBe(0);
    expect(again.skippedDuplicates).toBe(2);
  });

  it("banks the full parsed statement history even when only some AI expenses are applied", async () => {
    const f = join(stmtRoot, "uploads", "partial-apply-bank.txt");
    writeFileSync(
      f,
      "REGIONAL BANK ACTIVITY\nJan 05 | CORNER GROCERY | Debit $52.40\nJan 10 | STREAMING CO | Debit $15.99\nJan 12 | PAYMENT RECEIVED | Credit $200.00\nJan 18 | HARDWARE STORE | Debit $81.25\n",
      "utf8",
    );

    closeDb();
    const db = openDb({ path: join(tmpRoot, "ai-parse-partial.db") });
    migrate(db);
    const ctx = buildToolCtx(db, "in_app_llm");
    const wsId = ctx.workspaces.list()[0]!.id;

    const fakeClient = {
      chat: async () => ({
        choices: [
          {
            message: {
              role: "assistant" as const,
              content: JSON.stringify([
                { date: "2026-01-05", merchant: "Corner Grocery", amount: -52.4, category: "Food" },
                { date: "2026-01-10", merchant: "Streaming Co", amount: -15.99, category: "Subscriptions" },
                { date: "2026-01-12", merchant: "Payment Received", amount: 200, category: "Discretionary" },
                { date: "2026-01-18", merchant: "Hardware Store", amount: -81.25, category: "Discretionary" },
              ]),
            },
            finish_reason: "stop",
          },
        ],
      }),
    } as unknown as LlamaClient;

    const parsed = await parseStatementWithAi(fakeClient, ctx, "partial-apply-bank.txt", {
      statementsRoot: stmtRoot,
    });
    expect(parsed.totalTxns).toBe(4);
    expect(parsed.proposals.length).toBeGreaterThanOrEqual(3);

    // User keeps only one reviewed expense, matching the chat checkbox flow.
    const selected = parsed.proposals.filter((p) => /grocery/i.test(p.label)).slice(0, 1);
    expect(selected).toHaveLength(1);

    const applied = applyAiParsedProposals(ctx, wsId, selected, {
      relativePath: "uploads/partial-apply-bank.txt",
      statementsRoot: stmtRoot,
    });
    expect(applied.added).toBe(1);

    const stored = ctx.transactions.search({
      includeCredits: true,
      limit: 50,
      offset: 0,
    });
    // Full parsed history, including the unselected charge and the credit,
    // must be present. A later catalogue_expenses commit keys off file hash
    // and would otherwise skip the file forever.
    expect(stored.totalMatched).toBe(4);
    expect(stored.rows.some((r) => /payment received/i.test(r.merchantRaw))).toBe(true);
    expect(stored.rows.some((r) => /hardware store/i.test(r.merchantRaw))).toBe(true);

    const listed = ctx.statementImports.list().find((r) => r.filePath.endsWith("partial-apply-bank.txt"));
    expect(listed?.txnCount).toBe(4);
  });

  it("does not record a statement import when apply has no complete cached parse", () => {
    const f = join(stmtRoot, "uploads", "no-cache-bank.txt");
    writeFileSync(f, "REGIONAL BANK ACTIVITY\nJan 05 | CORNER GROCERY | Debit $52.40\n", "utf8");

    closeDb();
    const db = openDb({ path: join(tmpRoot, "ai-parse-nocache.db") });
    migrate(db);
    const ctx = buildToolCtx(db, "in_app_llm");
    const wsId = ctx.workspaces.list()[0]!.id;

    const applied = applyAiParsedProposals(
      ctx,
      wsId,
      [{
        label: "Corner Grocery",
        amountDollars: 52.4,
        frequency: "one_time",
        categoryId: null,
        spendDate: "2026-01-05",
      }],
      { relativePath: "uploads/no-cache-bank.txt", statementsRoot: stmtRoot },
    );
    expect(applied.added).toBe(1);
    expect(ctx.statementImports.list().some((r) => r.filePath.endsWith("no-cache-bank.txt"))).toBe(false);
    expect(ctx.transactions.search({ includeCredits: true, limit: 10, offset: 0 }).totalMatched).toBe(0);
  });
});
