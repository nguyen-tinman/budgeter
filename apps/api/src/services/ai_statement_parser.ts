// LLM-driven statement parser — the engine behind the assistant's `/parse`
// command (POST /api/chat/parse) and the Import page's "Try AI Parser" CTA.
//
// Why this exists: built-in deterministic parsers cover Chase PDFs, Amex
// Excel/CSV, and common US bank CSVs (plus a best-effort heuristic fallback).
// When a user drops a bank or credit-card statement with an unfamiliar template
// (e.g. a regional credit union PDF, multi-line layout, foreign/custom headers),
// the local LLM reads the extracted text in bounded chunks and returns
// structured transactions for the user to review before anything is saved.
//
// Security & safety:
//   - File resolution is strictly confined to `<root>/statements` via realpath
//     (same CWE-22 containment as `catalogue_expenses`).
//   - Parse runs are strictly read-only: NOTHING is written until the user
//     explicitly approves selected rows via POST /api/chat/parse/apply.

import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import {
  catalogueExpenses,
  defaultMerchantCategorizer,
  expenseDupKey,
  extractPdfTextLines,
  extractSpreadsheetTextLines,
  normalizeMerchant,
  round2,
  type RawTxn,
  type ToolCtx,
} from "@budgetkit/core";
import type { ChatMessage, LlamaClient } from "./llama_client.js";
import { stripThinkBlocks } from "./think_filter.js";
import { CATEGORY_GUIDANCE, FALLBACK_CATEGORY } from "./expense_classifier.js";

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const CHUNK_CHAR_BUDGET = 5_500;
const MAX_CHUNKS = 8;
const ALLOWED_FREQS = new Set([
  "weekly",
  "biweekly",
  "monthly",
  "quarterly",
  "annually",
  "one_time",
] as const);

export type AiProposalFreq =
  | "weekly"
  | "biweekly"
  | "monthly"
  | "quarterly"
  | "annually"
  | "one_time";

/** One expense proposal produced by the AI parser for user review. */
export interface AiParsedProposal {
  /** Stable client-side key for checkboxes. */
  id: string;
  label: string;
  /** Positive dollar magnitude (matches expenses table convention). */
  amountDollars: number;
  frequency: AiProposalFreq;
  categoryName: string;
  categoryId: number | null;
  spendDate: string | null;
  occurrences: number;
  sourceAccount: string;
}

export interface AiParseStatementResult {
  filePath: string;
  relativePath: string;
  fileName: string;
  totalTxns: number;
  chunksProcessed: number;
  totalChunks: number;
  /** True when the statement was longer than the chunk cap and later lines were not sent to the model. */
  truncated: boolean;
  proposals: AiParsedProposal[];
  rawTxns: RawTxn[];
}

interface CachedAiParse {
  fileHash: string;
  rawTxns: RawTxn[];
  truncated: boolean;
}

/** Last successful `/parse` result per absolute statement path. Apply uses this
 *  to bank the full extracted history instead of the reviewed expense subset. */
const aiParseCache = new Map<string, CachedAiParse>();

/**
 * Resolve a user-supplied file name or relative path strictly within
 * `statementsRoot`. Supports:
 *   - "statements/uploads/foo.pdf"
 *   - "uploads/foo.pdf"
 *   - "foo.pdf" (case-insensitive basename lookup inside statementsRoot)
 */
export function resolveStatementFile(
  target: string,
  opts: { statementsRoot?: string } = {},
): { absPath: string; relativePath: string; fileName: string } | null {
  const cleaned = target.trim().replace(/^["']|["']$/g, "").replace(/\\/g, "/");
  if (!cleaned) return null;

  const projectRoot = resolve(".");
  const statementsDir = resolve(opts.statementsRoot ?? join(projectRoot, "statements"));
  if (!existsSync(statementsDir)) return null;
  const statementsReal = realpathSync(statementsDir);

  const isInside = (candidate: string): string | null => {
    try {
      const real = realpathSync(candidate);
      const st = statSync(real);
      if (!st.isFile()) return null;
      if (real !== statementsReal && !real.startsWith(statementsReal + sep)) return null;
      return real;
    } catch {
      return null;
    }
  };

  // 1. Direct path relative to project root or statements root.
  const directCandidates = [
    resolve(projectRoot, cleaned),
    resolve(statementsReal, cleaned),
  ];
  for (const cand of directCandidates) {
    const hit = isInside(cand);
    if (hit) {
      return {
        absPath: hit,
        relativePath: relative(projectRoot, hit).split(sep).join("/"),
        fileName: basename(hit),
      };
    }
  }

  // 2. Recursive basename / suffix search inside statementsRoot.
  const needle = cleaned.toLowerCase();
  const allFiles: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) allFiles.push(full);
    }
  };
  walk(statementsReal);

  const exactBase = allFiles.find((f) => basename(f).toLowerCase() === needle);
  const suffixMatch =
    exactBase ??
    allFiles.find((f) =>
      relative(statementsReal, f).split(sep).join("/").toLowerCase().endsWith(needle),
    );
  if (!suffixMatch) return null;

  const real = isInside(suffixMatch);
  if (!real) return null;
  return {
    absPath: real,
    relativePath: relative(projectRoot, real).split(sep).join("/"),
    fileName: basename(real),
  };
}

/** Extract raw text lines from any supported or text-like statement file. */
export async function extractStatementLinesForAi(absPath: string): Promise<string[]> {
  const st = statSync(absPath);
  if (st.size === 0) throw new Error("Statement file is empty.");
  if (st.size > MAX_FILE_BYTES) {
    throw new Error(`Statement file exceeds ${Math.round(MAX_FILE_BYTES / (1024 * 1024))} MB limit.`);
  }

  const ext = extname(absPath).toLowerCase();
  if (ext === ".pdf") {
    return await extractPdfTextLines(absPath);
  }
  if (ext === ".xlsx" || ext === ".xls") {
    return extractSpreadsheetTextLines(absPath);
  }
  // CSV, TSV, TXT, or other plain-text exports
  const raw = readFileSync(absPath, "utf8").replace(/^\uFEFF/, "");
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/**
 * Split extracted statement lines into bounded chunks for local-LLM inference,
 * prepending the leading header/period lines to every chunk so dates and column
 * meanings stay clear across chunks.
 */
export function chunkStatementLines(
  lines: readonly string[],
  maxChars = CHUNK_CHAR_BUDGET,
  maxChunks = MAX_CHUNKS,
): string[] {
  return chunkStatementLinesWithStatus(lines, maxChars, maxChunks).chunks;
}

export function chunkStatementLinesWithStatus(
  lines: readonly string[],
  maxChars = CHUNK_CHAR_BUDGET,
  maxChunks = MAX_CHUNKS,
): { chunks: string[]; truncated: boolean } {
  const nonEmpty = lines.map((l) => l.trim()).filter((l) => l.length > 0);
  if (nonEmpty.length === 0) return { chunks: [], truncated: false };

  const headerContext = nonEmpty.slice(0, Math.min(4, nonEmpty.length));
  const headerPrefix = headerContext.join("\n");
  const fullText = nonEmpty.join("\n");
  if (fullText.length <= maxChars) {
    return { chunks: [fullText], truncated: false };
  }

  const chunks: string[] = [];
  let current: string[] = [];
  let currentLen = 0;
  let truncated = false;

  for (let i = 0; i < nonEmpty.length; i++) {
    const line = nonEmpty[i]!;
    const overhead = chunks.length > 0 && current.length === 0 ? headerPrefix.length + 12 : 0;
    if (current.length > 0 && currentLen + line.length + 1 + overhead > maxChars) {
      const body = current.join("\n");
      chunks.push(chunks.length === 0 ? body : `${headerPrefix}\n...\n${body}`);
      if (chunks.length >= maxChunks) {
        truncated = true;
        break;
      }
      current = [];
      currentLen = 0;
    }
    current.push(line);
    currentLen += line.length + 1;
  }

  if (!truncated && current.length > 0 && chunks.length < maxChunks) {
    const body = current.join("\n");
    chunks.push(chunks.length === 0 ? body : `${headerPrefix}\n...\n${body}`);
  } else if (!truncated && current.length > 0 && chunks.length >= maxChunks) {
    truncated = true;
  }
  return { chunks, truncated };
}

/** Build the dedicated extraction prompt for one chunk of raw statement text. */
export function buildAiParserMessages(
  chunkText: string,
  fileName: string,
  categoryNames: readonly string[],
  chunkInfo: { index: number; total: number },
): ChatMessage[] {
  const catList = categoryNames.map((name) => {
    const guidance = CATEGORY_GUIDANCE[name];
    return guidance ? `- ${name}: ${guidance}` : `- ${name}`;
  });

  const system =
    "You are a precise bank & credit-card statement parser for BudgetKit.\n" +
    "Extract ONLY real financial transactions from the raw statement text below and reply with a valid JSON array — no prose, no markdown fences, no commentary.\n\n" +
    "Output format (JSON array of objects):\n" +
    '[{"date":"YYYY-MM-DD","merchant":"Clean Merchant Name","amount":-42.50,"category":"Food"}]\n\n' +
    "Strict rules:\n" +
    "1. Charges, purchases, bills, fees, and withdrawals MUST be NEGATIVE numbers (e.g. -42.50).\n" +
    "2. Refunds, credits, payments received, and deposits MUST be POSITIVE numbers (e.g. 250.00).\n" +
    "3. Dates MUST be ISO YYYY-MM-DD. Infer the year from the statement header/period if lines only show MM/DD or 'Jan 15'.\n" +
    "4. SKIP opening/closing/previous/ending/running balance rows, summary totals, headers, footers, page numbers, APR tables, and rewards points.\n" +
    "5. Clean obvious noise from merchant names (keep recognizable store/payee names).\n" +
    "6. Pick category from this exact list:\n" +
    catList.join("\n") +
    `\nIf unsure, use "${FALLBACK_CATEGORY}".\n` +
    "7. If this chunk has no real transactions, return [].";

  const user =
    `File: ${fileName} (part ${chunkInfo.index + 1} of ${chunkInfo.total})\n` +
    `--- STATEMENT TEXT ---\n${chunkText}\n--- END ---`;

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

interface ParsedAiRow {
  date: string;
  merchant: string;
  amount: number;
  category?: string;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeCategoryName(raw: unknown, validCategories: readonly string[]): string {
  if (typeof raw !== "string" || !raw.trim()) return FALLBACK_CATEGORY;
  const low = raw.trim().toLowerCase();
  const exact = validCategories.find((c) => c.toLowerCase() === low);
  if (exact) return exact;
  const sub = [...validCategories]
    .sort((a, b) => b.length - a.length)
    .find((c) => low.includes(c.toLowerCase()));
  return sub ?? FALLBACK_CATEGORY;
}

function coerceAiRow(obj: unknown, validCategories: readonly string[]): ParsedAiRow | null {
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;
  const dateRaw = typeof rec.date === "string" ? rec.date.trim() : "";
  if (!ISO_DATE_RE.test(dateRaw)) return null;
  const merchantRaw =
    typeof rec.merchant === "string"
      ? rec.merchant.trim()
      : typeof rec.description === "string"
        ? rec.description.trim()
        : typeof rec.label === "string"
          ? rec.label.trim()
          : "";
  if (merchantRaw.length < 2) return null;

  let amountNum: number | null = null;
  if (typeof rec.amount === "number" && Number.isFinite(rec.amount)) {
    amountNum = rec.amount;
  } else if (typeof rec.amount === "string") {
    const cleaned = rec.amount.replace(/[$,\s]/g, "");
    const n = Number(cleaned);
    if (Number.isFinite(n)) amountNum = n;
  }
  if (amountNum === null || amountNum === 0) return null;

  return {
    date: dateRaw,
    merchant: merchantRaw,
    amount: round2(amountNum),
    category: normalizeCategoryName(rec.category, validCategories),
  };
}

/**
 * Defensively extract transaction objects from a local LLM reply.
 * Strips thinking tags and code fences, parses the JSON array, and falls back
 * to scanning individual JSON objects if output was truncated mid-array.
 */
export function parseAiTransactionsJson(
  rawReply: string,
  validCategories: readonly string[],
): ParsedAiRow[] {
  let cleaned = stripThinkBlocks(rawReply).trim();
  // Remove fenced code block wrappers if the model emitted ```json ... ```.
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

  const tryParseArray = (s: string): ParsedAiRow[] | null => {
    try {
      const parsed: unknown = JSON.parse(s);
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => coerceAiRow(item, validCategories))
          .filter((r): r is ParsedAiRow => r !== null);
      }
      if (parsed && typeof parsed === "object" && Array.isArray((parsed as { transactions?: unknown }).transactions)) {
        return ((parsed as { transactions: unknown[] }).transactions)
          .map((item) => coerceAiRow(item, validCategories))
          .filter((r): r is ParsedAiRow => r !== null);
      }
    } catch {
      return null;
    }
    return null;
  };

  const direct = tryParseArray(cleaned);
  if (direct) return direct;

  // Slice between first '[' and last ']'.
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start >= 0 && end > start) {
    const sliced = tryParseArray(cleaned.slice(start, end + 1));
    if (sliced) return sliced;
  }

  // Last-resort object-by-object recovery for truncated arrays.
  const recovered: ParsedAiRow[] = [];
  const objRe = /\{[^{}]*\}/g;
  let m: RegExpExecArray | null;
  while ((m = objRe.exec(cleaned)) !== null) {
    try {
      const item = coerceAiRow(JSON.parse(m[0]), validCategories);
      if (item) recovered.push(item);
    } catch {
      /* skip malformed fragment */
    }
  }
  return recovered;
}

/**
 * Convert extracted RawTxn[] into reviewable expense proposals. Runs
 * `catalogueExpenses()` first for recurring cadence detection, then appends
 * any remaining single-occurrence charges as `one_time` proposals so single-
 * month statements don't drop smaller charges.
 */
export function buildProposalsFromRawTxns(
  rawTxns: readonly RawTxn[],
  catNameToId: ReadonlyMap<string, number>,
): AiParsedProposal[] {
  const proposals: AiParsedProposal[] = [];
  const coveredMerchants = new Set<string>();

  const catalogued = catalogueExpenses([...rawTxns]);
  for (const cand of catalogued.candidates) {
    const freq: AiProposalFreq = ALLOWED_FREQS.has(cand.frequency as AiProposalFreq)
      ? (cand.frequency as AiProposalFreq)
      : "one_time";
    const categoryName = cand.category || FALLBACK_CATEGORY;
    const spendDate = freq === "one_time" ? cand.lastSeen : null;
    const id = createHash("sha256")
      .update(`cat|${cand.label}|${cand.amountDollars}|${freq}|${spendDate ?? ""}`)
      .digest("hex")
      .slice(0, 14);
    proposals.push({
      id,
      label: cand.label,
      amountDollars: round2(Math.abs(cand.amountDollars)),
      frequency: freq,
      categoryName,
      categoryId: catNameToId.get(categoryName) ?? catNameToId.get(FALLBACK_CATEGORY) ?? null,
      spendDate,
      occurrences: cand.occurrences,
      sourceAccount: cand.sourceAccount,
    });
    coveredMerchants.add(normalizeMerchant(cand.label));
  }

  // Append individual charges not already surfaced as a catalogued cluster.
  for (const t of rawTxns) {
    if (t.amountDollars >= 0) continue; // skip credits/payments
    if (coveredMerchants.has(t.merchantNormalized)) continue;
    const amountDollars = round2(Math.abs(t.amountDollars));
    const categoryName = t.categoryHint || defaultMerchantCategorizer(t) || FALLBACK_CATEGORY;
    const id = createHash("sha256")
      .update(`txn|${t.postedDate}|${t.merchantNormalized}|${amountDollars}`)
      .digest("hex")
      .slice(0, 14);
    proposals.push({
      id,
      label: t.merchantRaw,
      amountDollars,
      frequency: "one_time",
      categoryName,
      categoryId: catNameToId.get(categoryName) ?? catNameToId.get(FALLBACK_CATEGORY) ?? null,
      spendDate: t.postedDate,
      occurrences: 1,
      sourceAccount: t.accountType,
    });
  }

  return proposals;
}

/**
 * Run the local LLM statement parser over a single statement file. Streams
 * progress via callbacks; writes NOTHING to the database.
 */
export async function parseStatementWithAi(
  client: LlamaClient,
  ctx: ToolCtx,
  targetPath: string,
  opts: {
    signal?: AbortSignal;
    statementsRoot?: string;
    onProgress?: (text: string) => void;
  } = {},
): Promise<AiParseStatementResult> {
  const resolved = resolveStatementFile(targetPath, { statementsRoot: opts.statementsRoot });
  if (!resolved) {
    throw new Error(
      `Statement file not found in statements/: "${targetPath}". Upload it on the Import tab first.`,
    );
  }

  const lines = await extractStatementLinesForAi(resolved.absPath);
  if (lines.length === 0) {
    throw new Error(`No readable text found in ${resolved.fileName} (if this is a scanned image PDF, export a CSV from your bank instead).`);
  }

  const { chunks, truncated } = chunkStatementLinesWithStatus(lines);
  const categories = ctx.categories.listAll();
  const categoryNames = categories.map((c) => c.name);
  const catNameToId = new Map(categories.map((c) => [c.name, c.id]));

  const dedupKeys = new Set<string>();
  const rawTxns: RawTxn[] = [];
  let chunksProcessed = 0;

  opts.onProgress?.(
    `Reading ${resolved.fileName} with the local AI (${chunks.length} ${chunks.length === 1 ? "part" : "parts"})…\n\n`,
  );

  for (let i = 0; i < chunks.length; i++) {
    if (opts.signal?.aborted) break;
    const messages = buildAiParserMessages(chunks[i]!, resolved.fileName, categoryNames, {
      index: i,
      total: chunks.length,
    });
    const res = await client.chat(
      {
        messages,
        temperature: 0,
        max_tokens: 2048,
        reasoning_budget: 0,
        chat_template_kwargs: { reasoning_effort: "low" },
      },
      opts.signal,
    );
    chunksProcessed++;
    const rawContent = res.choices[0]?.message?.content ?? "";
    const rows = parseAiTransactionsJson(rawContent, categoryNames);
    let addedInChunk = 0;
    for (const row of rows) {
      const norm = normalizeMerchant(row.merchant);
      const key = `${row.date}|${norm}|${row.amount.toFixed(2)}`;
      if (dedupKeys.has(key)) continue;
      dedupKeys.add(key);
      rawTxns.push({
        postedDate: row.date,
        merchantRaw: row.merchant,
        merchantNormalized: norm,
        amountDollars: row.amount,
        accountType: "unknown",
        categoryHint: row.category,
      });
      addedInChunk++;
    }
    opts.onProgress?.(
      `• Part ${i + 1}/${chunks.length}: extracted ${addedInChunk} transaction${addedInChunk === 1 ? "" : "s"}\n`,
    );
  }

  const proposals = buildProposalsFromRawTxns(rawTxns, catNameToId);
  try {
    const fileHash = createHash("sha256").update(readFileSync(resolved.absPath)).digest("hex");
    aiParseCache.set(resolved.absPath, { fileHash, rawTxns: [...rawTxns], truncated });
  } catch {
    /* cache is an optimization for apply; a failed hash just skips history banking */
  }
  return {
    filePath: resolved.absPath,
    relativePath: resolved.relativePath,
    fileName: resolved.fileName,
    totalTxns: rawTxns.length,
    chunksProcessed,
    totalChunks: chunks.length,
    truncated,
    proposals,
    rawTxns,
  };
}

/**
 * Commit user-approved AI-parsed proposals into the active workspace in a
 * single DB transaction, skipping duplicates cleanly.
 *
 * Transaction history is banked only from a complete cached `/parse` of the
 * same file bytes. Recording `statement_imports` from the reviewed expense
 * subset used to mark the file imported and make a later full
 * `catalogue_expenses` commit skip every real row.
 */
export function applyAiParsedProposals(
  ctx: ToolCtx,
  workspaceId: number,
  proposals: ReadonlyArray<{
    label: string;
    amountDollars: number;
    frequency: AiProposalFreq;
    categoryId: number | null;
    spendDate: string | null;
  }>,
  opts: { relativePath?: string; statementsRoot?: string } = {},
): { added: number; skippedDuplicates: number } {
  let added = 0;
  let skippedDuplicates = 0;

  let fileHash: string | null = null;
  let relPath: string | null = null;
  let cachedParse: CachedAiParse | null = null;
  if (opts.relativePath) {
    const resolved = resolveStatementFile(opts.relativePath, {
      statementsRoot: opts.statementsRoot,
    });
    if (resolved) {
      try {
        fileHash = createHash("sha256").update(readFileSync(resolved.absPath)).digest("hex");
        relPath = resolved.relativePath;
        const cached = aiParseCache.get(resolved.absPath);
        if (cached && cached.fileHash === fileHash) cachedParse = cached;
      } catch {
        /* non-fatal */
      }
    }
  }

  ctx.tx(() => {
    const completeHistory =
      cachedParse !== null && !cachedParse.truncated && cachedParse.rawTxns.length > 0;
    if (fileHash && relPath && completeHistory && cachedParse) {
      const rec = ctx.statementImports.record({
        sourceAccount: cachedParse.rawTxns[0]?.accountType ?? "unknown",
        fileHash,
        filePath: relPath,
        txnCount: cachedParse.rawTxns.length,
      });
      if (!rec.alreadyImported) {
        const catMap = ctx.categories.listByName();
        const rows = cachedParse.rawTxns.map((t) => ({
          postedDate: t.postedDate,
          merchantRaw: t.merchantRaw,
          merchantNormalized: t.merchantNormalized,
          amountDollars: t.amountDollars,
          categoryId:
            (t.categoryHint ? catMap.get(t.categoryHint) : undefined) ??
            catMap.get(defaultMerchantCategorizer(t)) ??
            null,
          accountType: t.accountType,
        }));
        ctx.transactions.insertMany(rec.importId, rows);
      }
    }

    const seenDupKeys = new Set(
      ctx.expenses.list(workspaceId).map((e) => expenseDupKey(e)),
    );

    for (const p of proposals) {
      const label = p.label.trim();
      if (!label || !Number.isFinite(p.amountDollars) || p.amountDollars <= 0) continue;
      const freq: AiProposalFreq = ALLOWED_FREQS.has(p.frequency) ? p.frequency : "one_time";
      const spendDate = freq === "one_time" ? p.spendDate : null;
      const dupKey = expenseDupKey({
        label,
        amountDollars: round2(p.amountDollars),
        frequency: freq,
        spendDate,
      });
      if (seenDupKeys.has(dupKey)) {
        skippedDuplicates++;
        continue;
      }
      ctx.expenses.add({
        workspaceId,
        label,
        amountDollars: round2(p.amountDollars),
        frequency: freq,
        spendDate,
        categoryId: p.categoryId,
        source: "imported",
      });
      seenDupKeys.add(dupKey);
      added++;
    }
  });

  return { added, skippedDuplicates };
}
