import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, closeDb, migrate, buildToolCtx } from "@budgetkit/db";
import { normalizeMerchant } from "@budgetkit/core";
import type { LlamaClient } from "../src/services/llama_client.js";
import {
  applyAiParsedProposals,
  buildProposalsFromRawTxns,
  chunkStatementLines,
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
    const joined = chunks.join("\n");
    for (const line of lines) expect(joined).toContain(line);
  });

  it("refuses to drop trailing lines when a statement exceeds the chunk cap", () => {
    const lines = [
      "REGIONAL CREDIT UNION STATEMENT",
      "Period: Jan 2025 - Dec 2025",
      "Account: Checking",
      "Date Description Amount",
      ...Array.from(
        { length: 900 },
        (_, i) =>
          `2025-${String((i % 12) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")} MERCHANT_${i} LONG DESCRIPTION TEXT -$12.34`,
      ),
    ];
    expect(() => chunkStatementLines(lines)).toThrow(/too long for the local AI parser/);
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

  it("keeps a one-time charge when the same merchant also has a recurring cluster", () => {
    const raw = [
      {
        postedDate: "2026-01-05",
        merchantRaw: "NETFLIX.COM",
        merchantNormalized: normalizeMerchant("NETFLIX.COM"),
        amountDollars: -15.99,
        accountType: "unknown" as const,
      },
      {
        postedDate: "2026-02-05",
        merchantRaw: "NETFLIX.COM",
        merchantNormalized: normalizeMerchant("NETFLIX.COM"),
        amountDollars: -15.99,
        accountType: "unknown" as const,
      },
      {
        postedDate: "2026-02-18",
        merchantRaw: "NETFLIX.COM",
        merchantNormalized: normalizeMerchant("NETFLIX.COM"),
        amountDollars: -89.99,
        accountType: "unknown" as const,
      },
    ];
    const proposals = buildProposalsFromRawTxns(
      raw,
      new Map([
        ["Subscriptions", 1],
        ["Discretionary", 2],
      ]),
    );
    expect(proposals.some((p) => p.amountDollars === 15.99 && p.frequency === "monthly")).toBe(true);
    expect(proposals.some((p) => p.amountDollars === 89.99 && p.frequency === "one_time")).toBe(true);
    expect(proposals.filter((p) => p.amountDollars === 15.99)).toHaveLength(1);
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
});
