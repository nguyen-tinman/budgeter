// csv_parser.ts — robust statement import for bank & credit-card CSV exports.
//
// Supported real-world shapes (detected automatically by header sniffing,
// scanning past up to 25 bank-preamble summary rows and stripping UTF-8 BOM):
//
//  1. Chase card "Activity" export:
//       Transaction Date, Post Date, Description, Category, Type, Amount, Memo
//     Signed amounts (purchases negative, credits positive).
//
//  2. Generic bank export with a Debit/Credit indicator column:
//       Posting Date, Transaction Date, Amount, Credit Debit Indicator, Description, ...
//     Magnitude amounts signed via indicator (Debit → negative, Credit → positive).
//
//  3. Separate Debit / Credit columns (Capital One, Citi, Bank of America,
//     Wells Fargo, Discover, etc.):
//       Date, Description, Debit, Credit
//     Debit → negative, Credit → positive.
//
//  4. Positive-charge card exports (Amex CSV, Discover CSV, Apple Card CSV):
//       Date, Description, Amount (+ Card Member / Appears On Your Statement As
//       or Clearing Date / Trans. Date / "amex" filename)
//     Charges arrive positive → negated to match RawTxn (charges negative).
//
// Handles quoted fields, UTF-8 BOM, semicolon delimiter fallback, accounting
// negatives like ($42.50) or 42.50-, and US / ISO / written month dates.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import {
  normalizeMerchant,
  type AccountType,
  type RawTxn,
} from "./statement_parser.js";
import { round2 } from "./money.js";

export interface ParseCsvResult {
  txns: RawTxn[];
  warnings: string[];
  /** True when the CSV didn't match a known header template and was parsed via
   *  best-effort column inference (UI should recommend the local AI parser). */
  bestEffort?: boolean;
}

/** Minimal RFC-4180 parser: quoted fields, doubled-quote escapes, embedded
 *  delimiters and newlines. Strips UTF-8 BOM and auto-detects `;` delimiter
 *  when the first non-empty line has semicolons and no commas. */
export function parseCsvText(rawText: string, delimiter?: "," | ";"): string[][] {
  const text = rawText.replace(/^\uFEFF/, "");
  const sep =
    delimiter ??
    (() => {
      const firstLine = text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
      return !firstLine.includes(",") && firstLine.includes(";") ? ";" : ",";
    })();

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === sep) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      rows.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const SHORT_MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

function expandYear(y: string): string {
  if (y.length === 4) return y;
  const n = Number(y);
  return n < 70 ? `20${y.padStart(2, "0")}` : `19${y.padStart(2, "0")}`;
}

/** Parse common bank CSV dates → ISO YYYY-MM-DD, else null. */
function toIsoDate(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  // MM/DD/YYYY, MM/DD/YY, MM-DD-YYYY, MM-DD-YY
  let m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/.exec(t);
  if (m) {
    const mo = Number(m[1]);
    const da = Number(m[2]);
    if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
      return `${expandYear(m[3]!)}-${String(mo).padStart(2, "0")}-${String(da).padStart(2, "0")}`;
    }
  }
  // ISO YYYY-MM-DD or YYYY/MM/DD (with optional trailing timestamp)
  m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})\b/.exec(t);
  if (m) {
    return `${m[1]}-${m[2]!.padStart(2, "0")}-${m[3]!.padStart(2, "0")}`;
  }
  // "Jan 15, 2025" or "January 15 2025"
  m = /^([a-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{2,4})$/i.exec(t);
  if (m) {
    const mo = SHORT_MONTHS[m[1]!.slice(0, 3).toLowerCase()];
    if (mo) return `${expandYear(m[3]!)}-${mo}-${m[2]!.padStart(2, "0")}`;
  }
  // "15 Jan 2025"
  m = /^(\d{1,2})\s+([a-z]{3,9})\.?,?\s+(\d{2,4})$/i.exec(t);
  if (m) {
    const mo = SHORT_MONTHS[m[2]!.slice(0, 3).toLowerCase()];
    if (mo) return `${expandYear(m[3]!)}-${mo}-${m[1]!.padStart(2, "0")}`;
  }
  return null;
}

/** Parse dollar amounts including accounting parentheses `($42.50)`, trailing
 *  minus `42.50-`, currency symbols, commas, and whitespace. */
export function parseCsvAmount(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  let neg = false;
  let inner = s;
  if (/^\(.*\)$/.test(inner)) {
    neg = true;
    inner = inner.slice(1, -1).trim();
  } else if (inner.startsWith("$(") && inner.endsWith(")")) {
    neg = true;
    inner = inner.slice(2, -1).trim();
  }
  if (inner.endsWith("-")) {
    neg = !neg;
    inner = inner.slice(0, -1).trim();
  }
  const cleaned = inner.replace(/[$,\s]/g, "");
  if (!cleaned) return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return null;
  return neg ? -Math.abs(n) : n;
}

function normHeader(h: string): string {
  return h.replace(/^\uFEFF/, "").replace(/\u00a0/g, " ").trim().toLowerCase().replace(/\s+/g, " ");
}

function findCol(header: string[], candidates: readonly string[]): number {
  for (const name of candidates) {
    const idx = header.indexOf(name);
    if (idx >= 0) return idx;
  }
  return -1;
}

const POSTED_DATE_HEADERS = ["posting date", "post date", "date posted", "clearing date", "settlement date"] as const;
const TXN_DATE_HEADERS = ["transaction date", "trans. date", "trans date", "date", "purchase date"] as const;
const DESC_HEADERS = [
  "description",
  "merchant",
  "merchant name",
  "payee",
  "name",
  "details",
  "original description",
  "transaction description",
  "memo",
] as const;
const AMOUNT_HEADERS = ["amount", "amount ($)", "amount (usd)", "transaction amount"] as const;
const DEBIT_HEADERS = ["debit", "debits", "withdrawal", "withdrawals", "outflow", "charge", "charges"] as const;
const CREDIT_HEADERS = ["credit", "credits", "deposit", "deposits", "inflow", "payment", "payments"] as const;
const INDICATOR_HEADERS = ["credit debit indicator", "debit/credit", "dr/cr"] as const;
const CATEGORY_HEADERS = ["category", "merchant category"] as const;

function isPositiveChargeFormat(header: string[], fileBase: string): boolean {
  const hasAmexCol =
    header.includes("card member") ||
    header.includes("appears on your statement as") ||
    header.includes("extended details");
  if (hasAmexCol || fileBase.includes("amex")) return true;
  // Discover CSV: "Trans. Date", "Post Date", "Description", "Amount", "Category"
  if (header.includes("trans. date") && header.includes("amount")) return true;
  // Apple Card CSV: "Transaction Date", "Clearing Date", "Description", "Merchant", "Category", "Type", "Amount (USD)"
  if (header.includes("clearing date") && header.includes("amount (usd)")) return true;
  return false;
}

function inferAccountType(fileBase: string, header: string[]): AccountType {
  if (fileBase.includes("chase")) return "chase";
  if (fileBase.includes("amex") && fileBase.includes("gold")) return "amex_gold";
  if (fileBase.includes("amex") && fileBase.includes("plat")) return "amex_plat";
  if (header.includes("card member") && fileBase.includes("gold")) return "amex_gold";
  if (header.includes("card member") && fileBase.includes("plat")) return "amex_plat";
  return "unknown";
}

/**
 * Parse a statement CSV. `opts.accountType` overrides the inferred source
 * account; without it, filenames containing "chase" or "amex" map to those
 * buckets and everything else maps to "unknown" (each account clusters cleanly).
 */
export function parseStatementCsv(
  filePath: string,
  opts?: { accountType?: AccountType },
): ParseCsvResult {
  const warnings: string[] = [];
  const text = readFileSync(filePath, "utf8");
  const rows = parseCsvText(text).filter((r) => r.some((c) => c.trim() !== ""));
  if (rows.length < 2) {
    return { txns: [], warnings: ["No data rows in CSV"] };
  }

  // Scan the first 25 non-empty rows for a recognizable header row so bank
  // summary/account preambles above the table are skipped cleanly.
  let headerIdx = -1;
  let header: string[] = [];
  let iPosted = -1;
  let iTxnDate = -1;
  let iDesc = -1;
  let iAmount = -1;
  let iDebit = -1;
  let iCredit = -1;
  let iIndicator = -1;
  let iCategory = -1;

  const scanLimit = Math.min(rows.length, 25);
  for (let r = 0; r < scanLimit; r++) {
    const h = rows[r]!.map(normHeader);
    const p = findCol(h, POSTED_DATE_HEADERS);
    const t = findCol(h, TXN_DATE_HEADERS);
    const d = findCol(h, DESC_HEADERS);
    const a = findCol(h, AMOUNT_HEADERS);
    const deb = findCol(h, DEBIT_HEADERS);
    const cred = findCol(h, CREDIT_HEADERS);
    const hasDate = p >= 0 || t >= 0;
    const hasMoney = a >= 0 || deb >= 0 || cred >= 0;
    if (hasDate && d >= 0 && hasMoney) {
      headerIdx = r;
      header = h;
      iPosted = p;
      iTxnDate = t;
      iDesc = d;
      iAmount = a;
      iDebit = deb;
      iCredit = cred;
      iIndicator = findCol(h, INDICATOR_HEADERS);
      iCategory = findCol(h, CATEGORY_HEADERS);
      break;
    }
  }

  if (headerIdx < 0) {
    // Best-effort heuristic fallback for unsupported CSV templates (unfamiliar
    // headers or headerless exports): score columns across sample rows to find
    // a date column, a dollar-amount column, and a non-numeric description column.
    const best = bestEffortParseCsvRows(rows, basename(filePath).toLowerCase(), opts?.accountType);
    if (best && best.txns.length > 0) {
      return best;
    }
    return {
      txns: [],
      warnings: [
        `Unrecognized CSV header (need Description + Amount or Debit/Credit + a date column): ${rows[0]!.join(", ")}`,
      ],
    };
  }

  const fileBase = basename(filePath).toLowerCase();
  const accountType: AccountType = opts?.accountType ?? inferAccountType(fileBase, header);
  const invertPositiveCharges = iIndicator < 0 && iDebit < 0 && iCredit < 0 && isPositiveChargeFormat(header, fileBase);

  const txns: RawTxn[] = [];
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i]!;
    const dateRaw = String((iPosted >= 0 ? r[iPosted] : "") || (iTxnDate >= 0 ? r[iTxnDate] : "") || "");
    const iso = toIsoDate(dateRaw);
    const merchantRaw = String(r[iDesc] ?? "").trim();

    let amountDollars: number | null = null;
    if (iAmount >= 0) {
      const amt = parseCsvAmount(String(r[iAmount] ?? ""));
      if (amt !== null) {
        if (iIndicator >= 0) {
          const ind = String(r[iIndicator] ?? "").trim().toLowerCase();
          amountDollars = ind === "debit" || ind === "dr" ? -Math.abs(amt) : Math.abs(amt);
        } else if (invertPositiveCharges) {
          amountDollars = -amt;
        } else {
          amountDollars = amt;
        }
      }
    } else {
      const deb = iDebit >= 0 ? parseCsvAmount(String(r[iDebit] ?? "")) : null;
      const cred = iCredit >= 0 ? parseCsvAmount(String(r[iCredit] ?? "")) : null;
      if (deb !== null && deb !== 0) amountDollars = -Math.abs(deb);
      else if (cred !== null && cred !== 0) amountDollars = Math.abs(cred);
      else if (deb === 0 || cred === 0) amountDollars = 0;
    }

    if (!iso || !merchantRaw || amountDollars === null) {
      warnings.push(`row ${i + 1}: skipped (unparseable date, description, or amount)`);
      continue;
    }

    const txn: RawTxn = {
      postedDate: iso,
      merchantRaw,
      merchantNormalized: normalizeMerchant(merchantRaw),
      amountDollars: round2(amountDollars),
      accountType,
    };
    const cat = iCategory >= 0 ? String(r[iCategory] ?? "").trim() : "";
    if (cat) txn.categoryHint = cat;
    txns.push(txn);
  }
  return { txns, warnings };
}

/**
 * Best-effort column inference for unsupported CSV templates (unfamiliar column
 * names or headerless exports). Requires genuine date values, numeric amounts,
 * and distinct text descriptions so non-statement garbage still fails loudly.
 */
function bestEffortParseCsvRows(
  rows: string[][],
  fileBase: string,
  accountOverride?: AccountType,
): ParseCsvResult | null {
  const maxCols = rows.reduce((m, r) => Math.max(m, r.length), 0);
  if (maxCols < 3) return null;

  // Determine whether row 0 looks like a header (no parseable date in any cell).
  const firstRowHasDate = rows[0]!.some((c) => toIsoDate(c) !== null);
  const startRow = firstRowHasDate ? 0 : 1;
  const sampleRows = rows.slice(startRow, Math.min(rows.length, startRow + 40));
  if (sampleRows.length === 0) return null;

  const dateScores = new Array<number>(maxCols).fill(0);
  const amountScores = new Array<number>(maxCols).fill(0);
  const textScores = new Array<number>(maxCols).fill(0);
  const hasDecimalOrCurrency = new Array<number>(maxCols).fill(0);

  for (const r of sampleRows) {
    for (let c = 0; c < maxCols; c++) {
      const raw = String(r[c] ?? "").trim();
      if (!raw) continue;
      if (toIsoDate(raw) !== null) {
        dateScores[c]!++;
        continue;
      }
      const num = parseCsvAmount(raw);
      if (num !== null) {
        amountScores[c]!++;
        if (/[$.]/.test(raw) || raw.startsWith("-") || raw.startsWith("(")) {
          hasDecimalOrCurrency[c]!++;
        }
        continue;
      }
      if (raw.length >= 3 && /[a-zA-Z]/.test(raw)) {
        textScores[c]! += Math.min(raw.length, 40) / 10;
      }
    }
  }

  // Pick best date column (must parse at least 1 row and >= 40% of sample).
  let bestDate = -1;
  let bestDateScore = 0;
  for (let c = 0; c < maxCols; c++) {
    if (dateScores[c]! > bestDateScore) {
      bestDateScore = dateScores[c]!;
      bestDate = c;
    }
  }
  if (bestDate < 0 || bestDateScore < Math.max(1, Math.ceil(sampleRows.length * 0.4))) {
    return null;
  }

  // Pick best amount column (prefer columns with $, decimals, or signs; avoid date col).
  let bestAmt = -1;
  let bestAmtRank = 0;
  for (let c = 0; c < maxCols; c++) {
    if (c === bestDate) continue;
    const score = amountScores[c]!;
    if (score === 0) continue;
    const rank = score * 2 + hasDecimalOrCurrency[c]! * 3;
    if (rank > bestAmtRank) {
      bestAmtRank = rank;
      bestAmt = c;
    }
  }
  if (bestAmt < 0 || amountScores[bestAmt]! < Math.max(1, Math.ceil(sampleRows.length * 0.4))) {
    return null;
  }

  // Pick best description column (longest average alphabetic text, not date or amount).
  let bestDesc = -1;
  let bestTextScore = 0;
  for (let c = 0; c < maxCols; c++) {
    if (c === bestDate || c === bestAmt) continue;
    if (textScores[c]! > bestTextScore) {
      bestTextScore = textScores[c]!;
      bestDesc = c;
    }
  }
  if (bestDesc < 0 || bestTextScore <= 0) return null;

  const rawHeader = firstRowHasDate ? [] : rows[0]!.map(normHeader);
  const accountType: AccountType = accountOverride ?? inferAccountType(fileBase, rawHeader);

  // If every extracted amount is positive (no negative values at all), assume
  // positive-charge statement convention and negate charges.
  const extracted: Array<{ iso: string; desc: string; amt: number }> = [];
  let hasNeg = false;
  let hasPos = false;
  for (let i = startRow; i < rows.length; i++) {
    const r = rows[i]!;
    const iso = toIsoDate(String(r[bestDate] ?? ""));
    const desc = String(r[bestDesc] ?? "").trim();
    const amt = parseCsvAmount(String(r[bestAmt] ?? ""));
    if (!iso || !desc || amt === null) continue;
    if (amt < 0) hasNeg = true;
    if (amt > 0) hasPos = true;
    extracted.push({ iso, desc, amt });
  }
  if (extracted.length === 0) return null;

  const invertAllPositive = hasPos && !hasNeg;
  const txns: RawTxn[] = extracted.map((e) => ({
    postedDate: e.iso,
    merchantRaw: e.desc,
    merchantNormalized: normalizeMerchant(e.desc),
    amountDollars: round2(invertAllPositive ? -e.amt : e.amt),
    accountType,
  }));

  return {
    txns,
    bestEffort: true,
    warnings: [
      `Unrecognized CSV template — ran best-effort column matching (${txns.length} row${txns.length === 1 ? "" : "s"}). Review signs/descriptions or try the local AI parser.`,
    ],
  };
}
