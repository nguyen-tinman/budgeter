import { read, utils } from "xlsx";
import { readFileSync } from "node:fs";
import { round2 } from "./money.js";

export type AccountType = "chase" | "amex_gold" | "amex_plat" | "unknown";

export interface RawTxn {
  /** ISO date string YYYY-MM-DD. */
  postedDate: string;
  /** Original merchant string from the statement. */
  merchantRaw: string;
  /** Whitespace-collapsed, lowercased, suffix-stripped merchant key. */
  merchantNormalized: string;
  /** Dollars, signed. Negative = charge, positive = credit/refund. */
  amountDollars: number;
  /** Source account so the detector can cluster per-card. */
  accountType: AccountType;
  /** Statement category string when present (Amex provides this). */
  categoryHint?: string;
}

export interface ParseAmexResult {
  txns: RawTxn[];
  warnings: string[];
  /** True when no standard header row matched and rows were extracted via
   *  best-effort column inference (UI should recommend the local AI parser). */
  bestEffort?: boolean;
}

/**
 * Normalize a merchant string for clustering:
 *   - lowercase
 *   - strip trailing store numbers / IDs (e.g. " #1234", "*4521", " 0123")
 *   - strip URL-like suffixes (".com", "www.")
 *   - collapse internal whitespace
 *   - strip trailing state abbreviations and zip codes
 */
// US state postal codes (50 + DC). Used to distinguish real state suffixes
// from common 2-letter tokens like "US" or "JR" that should be kept.
const US_STATES = new Set([
  "al", "ak", "az", "ar", "ca", "co", "ct", "de", "fl", "ga",
  "hi", "id", "il", "in", "ia", "ks", "ky", "la", "me", "md",
  "ma", "mi", "mn", "ms", "mo", "mt", "ne", "nv", "nh", "nj",
  "nm", "ny", "nc", "nd", "oh", "ok", "or", "pa", "ri", "sc",
  "sd", "tn", "tx", "ut", "vt", "va", "wa", "wv", "wi", "wy", "dc",
]);

function stripTrailingState(s: string): string {
  // Match optional " <state> [zip]" at end. Only strip if the 2-letter
  // token is a real US state code.
  const m = s.match(/^(.*?)\s+([a-z]{2})(?:\s+\d{5}(?:-\d{4})?)?\s*$/i);
  if (m && m[2] && US_STATES.has(m[2].toLowerCase())) {
    return m[1] ?? "";
  }
  return s;
}

export function normalizeMerchant(raw: string): string {
  let s = raw.toLowerCase();
  // Strip suffix IDs FIRST so any trailing state+zip is still terminal.
  s = s.replace(/[*#][a-z0-9]+/g, "");
  s = s.replace(/\s+\d{4,}\b/g, "");
  // Strip URL fragments
  s = s.replace(/\s+(?:https?:\/\/|www\.)\S+/g, "");
  s = s.replace(/\.(?:com|net|org|io|co)\b/g, "");
  // Strip trailing US state + optional zip. Run twice in case stripping
  // surfaces another trailing state ("City, CA" → "City").
  s = stripTrailingState(s);
  s = stripTrailingState(s);
  // Strip punctuation, collapse whitespace
  s = s.replace(/[^a-z0-9 ]+/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  return s;
}

function rawDateToISO(value: unknown): string | null {
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, "0");
    const d = String(value.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  if (typeof value === "number") {
    // Excel serial date (days since 1900-01-01 with the historical leap-year bug)
    const utcDays = Math.floor(value - 25569);
    const ms = utcDays * 86400 * 1000;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    const y = d.getUTCFullYear();
    const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
    const da = String(d.getUTCDate()).padStart(2, "0");
    return `${y}-${mo}-${da}`;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    // Common formats: "MM/DD/YY", "MM/DD/YYYY", "MM-DD-YYYY"
    const m = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
    if (m && m[1] && m[2] && m[3]) {
      const mo = m[1].padStart(2, "0");
      const d = m[2].padStart(2, "0");
      let y = m[3];
      if (y.length === 2) {
        const yn = Number(y);
        y = yn < 70 ? `20${y}` : `19${y}`;
      }
      return `${y}-${mo}-${d}`;
    }
    // ISO YYYY-MM-DD or YYYY/MM/DD
    const iso = trimmed.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})\b/);
    if (iso && iso[1] && iso[2] && iso[3]) {
      return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
    }
  }
  return null;
}

function parseRawNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    let raw = value.trim();
    if (!raw) return null;
    let neg = false;
    if (/^\(.*\)$/.test(raw)) {
      neg = true;
      raw = raw.slice(1, -1).trim();
    } else if (raw.startsWith("$(") && raw.endsWith(")")) {
      neg = true;
      raw = raw.slice(2, -1).trim();
    }
    if (raw.endsWith("-")) {
      neg = !neg;
      raw = raw.slice(0, -1).trim();
    }
    const cleaned = raw.replace(/[$,\s]/g, "");
    if (!cleaned) return null;
    const n = Number(cleaned);
    if (!Number.isFinite(n)) return null;
    return neg ? -Math.abs(n) : n;
  }
  return null;
}

function parseAmount(value: unknown, invertPositiveCharges: boolean): number | null {
  const n = parseRawNumber(value);
  if (n === null) return null;
  // SIGN CONVENTION:
  // Amex / Discover / Apple Card exports use positive for CHARGES and negative
  // for credits/payments. Signed bank exports already store charges as negative.
  // We store charges as negative dollars so totals across accounts sum cleanly.
  return round2(invertPositiveCharges ? -n : n);
}

/** True when a spreadsheet uses the positive-charge card convention. */
function isPositiveChargeSpreadsheet(header: unknown[], filePath: string): boolean {
  const names = header.map((v) =>
    typeof v === "string" ? v.replace(/\u00a0/g, " ").trim().toLowerCase() : "",
  );
  const fileBase = filePath.toLowerCase();
  const hasAmexCol =
    names.includes("card member") ||
    names.includes("appears on your statement as") ||
    names.includes("extended details");
  if (hasAmexCol || fileBase.includes("amex")) return true;
  // Discover: "Trans. Date", "Post Date", "Description", "Amount", "Category"
  if (names.includes("trans. date") && names.includes("amount")) return true;
  // Apple Card: "Transaction Date", "Clearing Date", ..., "Amount (USD)"
  if (names.includes("clearing date") && names.some((s) => s === "amount" || s.startsWith("amount "))) {
    return true;
  }
  return false;
}

function inferAmexFlavor(filename: string): AccountType {
  const f = filename.toLowerCase();
  if (f.includes("gold")) return "amex_gold";
  if (f.includes("plat")) return "amex_plat";
  return "unknown";
}

/**
 * Parse an Amex Gold or Platinum activity .xlsx export.
 * Format (verified for current exports):
 *   - Rows 1-6: cardholder name, account number, statement period, etc. (skipped)
 *   - Row 7: column headers — Date, Description, Card Member, Account #, Amount,
 *           Extended Details, Appears On Your Statement As, Address, City/State,
 *           Zip Code, Country, Reference, Category
 *   - Rows 8+: transaction rows
 *
 * Defensive against minor variations: locates the header row by searching for "Date"
 * + "Amount" in the same row, rather than hard-coding row index 7.
 */
export function parseAmexXlsx(
  filePath: string,
  opts?: { accountType?: AccountType },
): ParseAmexResult {
  const buf = readFileSync(filePath);
  const wb = read(buf, { cellDates: true });
  if (wb.SheetNames.length === 0) {
    return { txns: [], warnings: ["No sheets in workbook"] };
  }

  const warnings: string[] = [];

  // Header row: any row containing a date-like header AND an amount-like (or
  // debit/credit) header. Scans all sheets (cover/summary tabs first are
  // skipped cleanly) and up to 30 rows per sheet.
  const norm = (v: unknown): string =>
    typeof v === "string"
      ? v.replace(/\u00a0/g, " ").trim().toLowerCase()
      : "";
  const isDateHeader = (v: unknown) => {
    const s = norm(v);
    return s === "date" || s === "transaction date" || s === "posted date" || s === "posting date" || s === "post date";
  };
  const isAmountHeader = (v: unknown) => {
    const s = norm(v);
    return s === "amount" || s.startsWith("amount ");
  };
  const isDebitHeader = (v: unknown) => {
    const s = norm(v);
    return s === "debit" || s === "debits" || s === "withdrawal" || s === "withdrawals" || s === "charge";
  };
  const isCreditHeader = (v: unknown) => {
    const s = norm(v);
    return s === "credit" || s === "credits" || s === "deposit" || s === "deposits" || s === "payment";
  };
  const isDescHeader = (v: unknown) => {
    const s = norm(v);
    return s === "description" || s === "details" || s === "merchant" || s === "payee" || s === "name";
  };
  const isCategoryHeader = (v: unknown) => norm(v) === "category";

  let rows: unknown[][] = [];
  let headerRowIdx = -1;
  for (const name of wb.SheetNames) {
    const sheet = wb.Sheets[name];
    if (!sheet) continue;
    const candidateRows = utils.sheet_to_json<Record<string, unknown>>(sheet, {
      header: 1,
      raw: true,
      defval: null,
    }) as unknown as unknown[][];
    for (let i = 0; i < Math.min(candidateRows.length, 30); i++) {
      const r = candidateRows[i] ?? [];
      if (r.some(isDateHeader) && (r.some(isAmountHeader) || r.some(isDebitHeader) || r.some(isCreditHeader))) {
        rows = candidateRows;
        headerRowIdx = i;
        break;
      }
    }
    if (headerRowIdx >= 0) break;
  }
  if (headerRowIdx === -1) {
    const best = bestEffortParseWorkbook(wb, filePath, opts?.accountType);
    if (best && best.txns.length > 0) {
      return best;
    }
    return {
      txns: [],
      warnings: ["Header row (with date and amount columns) not found"],
    };
  }

  const header = rows[headerRowIdx] ?? [];
  const cDate = header.findIndex(isDateHeader);
  const cDesc = header.findIndex(isDescHeader);
  const cAmount = header.findIndex(isAmountHeader);
  const cDebit = header.findIndex(isDebitHeader);
  const cCredit = header.findIndex(isCreditHeader);
  const cCategory = header.findIndex(isCategoryHeader);

  if (cDate < 0 || cDesc < 0 || (cAmount < 0 && cDebit < 0 && cCredit < 0)) {
    return {
      txns: [],
      warnings: [
        `Required columns missing (Date=${cDate}, Description=${cDesc}, Amount=${cAmount})`,
      ],
    };
  }

  const accountType = opts?.accountType ?? inferAmexFlavor(filePath);
  const invertPositiveCharges =
    cAmount >= 0 && cDebit < 0 && cCredit < 0 && isPositiveChargeSpreadsheet(header, filePath);
  const txns: RawTxn[] = [];

  for (let i = headerRowIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r) continue;
    const dateRaw = r[cDate];
    const descRaw = r[cDesc];
    const amountRaw = cAmount >= 0 ? r[cAmount] : null;
    const debitRaw = cDebit >= 0 ? r[cDebit] : null;
    const creditRaw = cCredit >= 0 ? r[cCredit] : null;
    if (dateRaw === null && descRaw === null && amountRaw === null && debitRaw === null && creditRaw === null) {
      continue; // blank row
    }

    const date = rawDateToISO(dateRaw);
    let amount: number | null = null;
    if (cAmount >= 0) {
      amount = parseAmount(amountRaw, invertPositiveCharges);
    } else {
      const d = parseRawNumber(debitRaw);
      const c = parseRawNumber(creditRaw);
      if (d !== null && d !== 0) amount = round2(-Math.abs(d));
      else if (c !== null && c !== 0) amount = round2(Math.abs(c));
      else if (d === 0 || c === 0) amount = 0;
    }
    const desc =
      typeof descRaw === "string"
        ? descRaw.trim()
        : descRaw === null
          ? ""
          : String(descRaw);

    if (!date || amount === null || !desc) {
      // PII-safe: report only WHICH field was bad, not the raw value.
      warnings.push(
        `Row ${i + 1} skipped (date=${date ? "ok" : "bad"}, amount=${amount === null ? "bad" : "ok"}, desc=${desc ? "ok" : "missing"})`,
      );
      continue;
    }

    const category =
      cCategory >= 0 && typeof r[cCategory] === "string"
        ? (r[cCategory] as string).trim() || undefined
        : undefined;

    txns.push({
      postedDate: date,
      merchantRaw: desc,
      merchantNormalized: normalizeMerchant(desc),
      amountDollars: amount,
      accountType,
      categoryHint: category,
    });
  }

  return { txns, warnings };
}

/** Extract all non-empty rows from every sheet of an Excel workbook as CSV-like
 *  text lines so the local AI statement parser can read unsupported spreadsheets. */
export function extractSpreadsheetTextLines(filePath: string): string[] {
  const buf = readFileSync(filePath);
  const wb = read(buf, { cellDates: true });
  const lines: string[] = [];
  for (const name of wb.SheetNames) {
    const sheet = wb.Sheets[name];
    if (!sheet) continue;
    const csv = utils.sheet_to_csv(sheet, { blankrows: false });
    const sheetLines = csv
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && l.replace(/,/g, "").trim().length > 0);
    if (sheetLines.length > 0) {
      lines.push(`--- Sheet: ${name} ---`, ...sheetLines);
    }
  }
  return lines;
}

/**
 * Best-effort column inference across workbook sheets when no known header
 * template is found. Requires valid dates, numeric amounts, and text
 * descriptions so arbitrary non-statement spreadsheets still fail cleanly.
 */
function bestEffortParseWorkbook(
  wb: ReturnType<typeof read>,
  filePath: string,
  accountOverride?: AccountType,
): ParseAmexResult | null {
  const accountType = accountOverride ?? inferAmexFlavor(filePath);
  for (const name of wb.SheetNames) {
    const sheet = wb.Sheets[name];
    if (!sheet) continue;
    const rows = (
      utils.sheet_to_json<Record<string, unknown>>(sheet, {
        header: 1,
        raw: true,
        defval: null,
      }) as unknown as unknown[][]
    ).filter((r) => Array.isArray(r) && r.some((c) => c !== null && String(c).trim() !== ""));
    if (rows.length === 0) continue;

    const maxCols = rows.reduce((m, r) => Math.max(m, r.length), 0);
    if (maxCols < 3) continue;

    const sample = rows.slice(0, Math.min(rows.length, 40));
    const dateScores = new Array<number>(maxCols).fill(0);
    const amountScores = new Array<number>(maxCols).fill(0);
    const textScores = new Array<number>(maxCols).fill(0);

    for (const r of sample) {
      for (let c = 0; c < maxCols; c++) {
        const v = r[c];
        if (v === null || v === undefined) continue;
        // Avoid treating plain small integers (like 1, 2, 3) as Excel serial dates.
        const isPlausibleDate =
          v instanceof Date ||
          (typeof v === "number" && v >= 30_000 && v <= 65_000) ||
          typeof v === "string";
        if (isPlausibleDate && rawDateToISO(v) !== null) {
          dateScores[c]!++;
          continue;
        }
        const n = parseRawNumber(v);
        if (n !== null) {
          amountScores[c]!++;
          continue;
        }
        const s = String(v).trim();
        if (s.length >= 3 && /[a-zA-Z]/.test(s)) {
          textScores[c]! += Math.min(s.length, 40) / 10;
        }
      }
    }

    let cDate = -1;
    for (let c = 0; c < maxCols; c++) {
      if (dateScores[c]! > (cDate >= 0 ? dateScores[cDate]! : 0)) cDate = c;
    }
    if (cDate < 0 || dateScores[cDate]! < 1) continue;

    let cAmt = -1;
    for (let c = 0; c < maxCols; c++) {
      if (c === cDate) continue;
      if (amountScores[c]! > (cAmt >= 0 ? amountScores[cAmt]! : 0)) cAmt = c;
    }
    if (cAmt < 0 || amountScores[cAmt]! < 1) continue;

    let cDesc = -1;
    for (let c = 0; c < maxCols; c++) {
      if (c === cDate || c === cAmt) continue;
      if (textScores[c]! > (cDesc >= 0 ? textScores[cDesc]! : 0)) cDesc = c;
    }
    if (cDesc < 0 || textScores[cDesc]! <= 0) continue;

    const extracted: Array<{ iso: string; desc: string; amt: number }> = [];
    let hasNeg = false;
    let hasPos = false;
    for (const r of rows) {
      const vDate = r[cDate];
      const plausible =
        vDate instanceof Date ||
        (typeof vDate === "number" && vDate >= 30_000 && vDate <= 65_000) ||
        typeof vDate === "string";
      const iso = plausible ? rawDateToISO(vDate) : null;
      const amt = parseRawNumber(r[cAmt]);
      const desc = r[cDesc] === null || r[cDesc] === undefined ? "" : String(r[cDesc]).trim();
      if (!iso || amt === null || !desc) continue;
      if (amt < 0) hasNeg = true;
      if (amt > 0) hasPos = true;
      extracted.push({ iso, desc, amt });
    }
    if (extracted.length === 0) continue;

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
        `Unrecognized spreadsheet template — ran best-effort column matching on sheet "${name}" (${txns.length} row${txns.length === 1 ? "" : "s"}). Review signs/descriptions or try the local AI parser.`,
      ],
    };
  }
  return null;
}
