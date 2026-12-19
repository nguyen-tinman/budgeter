// Chase credit-card PDF statement parser.
//
// Strategy: render the PDF via pdfjs-dist, concatenate per-page text items in
// reading order (with a heuristic to insert newlines based on Y-coordinate
// changes), then run a regex over each line.
//
// Chase transaction-line formats (observed across recent statements):
//   "MM/DD  MERCHANT DESCRIPTION  $AMOUNT"
//   "MM/DD MM/DD  MERCHANT DESCRIPTION  $AMOUNT"        (rare older fmt)
//   "MM/DD  PAYMENT THANK YOU - WEB  -$AMOUNT"
//
// Year inference: the statement period ("Opening/Closing Date") sits on the
// front page; we pull it out once and tag txns whose MM/DD falls inside the
// range. This handles Dec→Jan rollovers correctly.
//
// Unparsed lines (anything that looks like it could be a transaction but
// didn't match) go to `unparsedSamples` — the caller routes them to the
// review_queue table for user resolution. No silent drops.

import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { readFileSync } from "node:fs";
import type { RawTxn } from "./statement_parser.js";
import { normalizeMerchant } from "./statement_parser.js";
import { round2 } from "./money.js";

export interface ParseChaseResult {
  txns: RawTxn[];
  warnings: string[];
  /** Lines that resembled a transaction but failed to fully parse. */
  unparsedSamples: string[];
  /** True when the PDF didn't match the Chase template and rows were extracted
   *  via a best-effort generic scan (UI should recommend the local AI parser). */
  bestEffort?: boolean;
}

// MM/DD (or MM/DD/YY, MM/DD/YYYY), optional second post date, merchant text,
// then amount: "$1,234.56", "-$1,234.56", "($1,234.56)", "1,234.56-", or "1,234.56 CR".
export const TXN_LINE_RE =
  /^(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)(?:\s+\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)?\s+(.+?)\s+(\(?-?\$?\s?[\d,]+\.\d{2}-?\)?(?:\s*CR)?)\s*$/i;

// Balance summary lines that start with a date on checking/card statements
// but are NOT transactions.
const BALANCE_NOISE_RE =
  /^(?:opening|beginning|starting|previous|ending|closing|new|daily\s+ending)\s+balance\b|^balance\s+forward\b/i;

// Header period formats observed across Chase & US bank PDFs:
//   Credit cards (single line): "Opening/Closing Date 01/15/25 - 02/14/25"
//   Credit cards (separate):    "Opening Date 03/08/2025" / "Closing Date 04/07/2025"
//   Checking / prose:           "April 22, 2025 through May 21, 2025" or "Apr 22, 2025 - May 21, 2025"
const RANGE_PERIOD_RE =
  /(?:opening\s*\/\s*closing\s+date|statement\s+period|billing\s+period)[:\s]+(\d{1,2}\/\d{1,2}\/\d{2,4})\s*(?:-|–|—|to|through)\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i;
const OPENING_RE = /opening\s+date[:\s]+(\d{1,2}\/\d{1,2}\/\d{2,4})/i;
const CLOSING_RE = /(?:closing|statement)\s+date[:\s]+(\d{1,2}\/\d{1,2}\/\d{2,4})/i;

// e.g. "April 22, 2025 through May 21, 2025" or "Apr 22, 2025 - May 21, 2025"
const PROSE_PERIOD_RE =
  /(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2}),?\s+(\d{4})\s+(?:through|to|-|–|—)\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2}),?\s+(\d{4})/i;

const MONTH_NAME_TO_NUM: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04",
  may: "05", jun: "06", jul: "07", aug: "08",
  sep: "09", oct: "10", nov: "11", dec: "12",
};

function monthNameToIso(month: string, day: string, year: string): string | null {
  const mo = MONTH_NAME_TO_NUM[month.slice(0, 3).toLowerCase()];
  if (!mo) return null;
  const da = day.padStart(2, "0");
  return `${year}-${mo}-${da}`;
}

/**
 * Extract the statement open/close ISO dates from extracted PDF lines. Tries
 * the prose form first (real-world Chase checking PDFs) then the labeled form
 * (older Chase credit-card statements). Either field can be null if not found.
 *
 * Exported so tests can exercise period extraction without needing a real PDF.
 */
export function extractStatementPeriod(
  lines: readonly string[],
): { openIso: string | null; closeIso: string | null } {
  let openIso: string | null = null;
  let closeIso: string | null = null;

  for (const line of lines) {
    if (!openIso || !closeIso) {
      const rm = line.match(RANGE_PERIOD_RE);
      if (rm && rm[1] && rm[2]) {
        const o = parseMmDdYyyy(rm[1]);
        const c = parseMmDdYyyy(rm[2]);
        if (o && !openIso) openIso = o;
        if (c && !closeIso) closeIso = c;
      }
    }
    if (!openIso || !closeIso) {
      const pm = line.match(PROSE_PERIOD_RE);
      if (pm && pm[1] && pm[2] && pm[3] && pm[4] && pm[5] && pm[6]) {
        const o = monthNameToIso(pm[1], pm[2], pm[3]);
        const c = monthNameToIso(pm[4], pm[5], pm[6]);
        if (o && !openIso) openIso = o;
        if (c && !closeIso) closeIso = c;
      }
    }
    if (!openIso) {
      const om = line.match(OPENING_RE);
      if (om && om[1]) openIso = parseMmDdYyyy(om[1]);
    }
    if (!closeIso) {
      const cm = line.match(CLOSING_RE);
      if (cm && cm[1]) closeIso = parseMmDdYyyy(cm[1]);
    }
    if (openIso && closeIso) break;
  }
  return { openIso, closeIso };
}

function parseMmDdYyyy(s: string): string | null {
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (!m || !m[1] || !m[2] || !m[3]) return null;
  const mo = m[1].padStart(2, "0");
  const da = m[2].padStart(2, "0");
  let y = m[3];
  if (y.length === 2) {
    const yn = Number(y);
    y = yn < 70 ? `20${y}` : `19${y}`;
  }
  return `${y}-${mo}-${da}`;
}

export function parseChaseDate(mmdd: string, fallbackYear: number): string {
  const [mo, da] = mmdd.split("/").map((s) => s.padStart(2, "0"));
  return `${fallbackYear}-${mo}-${da}`;
}

/**
 * Pick the right year for an MM/DD transaction date given a known
 * statement period. Handles Dec/Jan rollover.
 *
 * Strategy: try each year in [openYear..closeYear] and pick the one
 * that places the MM/DD inside [openIso, closeIso] inclusive. If none
 * fits, fall back to closeYear.
 */
export function pickStatementYear(
  mmdd: string,
  openIso: string | null,
  closeIso: string | null,
  fallbackYear: number,
): number {
  const [moStr, daStr] = mmdd.split("/");
  if (!moStr || !daStr) return fallbackYear;
  const mo = moStr.padStart(2, "0");
  const da = daStr.padStart(2, "0");

  const tryYears: number[] = [];
  if (closeIso) tryYears.push(Number(closeIso.slice(0, 4)));
  if (openIso) {
    const oy = Number(openIso.slice(0, 4));
    if (!tryYears.includes(oy)) tryYears.push(oy);
  }
  if (tryYears.length === 0) return fallbackYear;

  const lower = openIso ?? "0000-00-00";
  const upper = closeIso ?? "9999-12-31";
  for (const y of tryYears) {
    const candidate = `${y}-${mo}-${da}`;
    if (candidate >= lower && candidate <= upper) return y;
  }
  // No year placed the date in range — prefer the closing year (more recent).
  return closeIso ? Number(closeIso.slice(0, 4)) : fallbackYear;
}

export function parseChaseAmount(s: string): number | null {
  let raw = s.trim();
  let isCredit = false;
  if (/\bCR$/i.test(raw)) {
    isCredit = true;
    raw = raw.replace(/\s*CR$/i, "").trim();
  }
  if (/^\(.*\)$/.test(raw)) {
    isCredit = !isCredit;
    raw = raw.slice(1, -1).trim();
  }
  if (raw.endsWith("-")) {
    isCredit = !isCredit;
    raw = raw.slice(0, -1).trim();
  }
  const cleaned = raw.replace(/[$,\s]/g, "");
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return null;
  const signed = isCredit ? -Math.abs(n) : n;
  // Chase convention: positive = charge, negative = payment/credit.
  // We store charges as negative, credits as positive (same as Amex parser).
  return round2(-signed);
}

/** Parse a single line of Chase statement text. Returns null if it isn't a transaction. */
export function parseChaseLine(
  line: string,
  statementYear: number,
): RawTxn | null {
  if (!/^\d{1,2}\/\d{1,2}\b/.test(line)) return null;
  const m = line.match(TXN_LINE_RE);
  if (!m || !m[1] || !m[2] || !m[3]) return null;
  const desc = m[2].trim();
  if (desc.length < 3 || BALANCE_NOISE_RE.test(desc)) return null;
  const amt = parseChaseAmount(m[3]);
  if (amt === null) return null;
  const postedDate = m[1].split("/").length === 3
    ? (parseMmDdYyyy(m[1]) ?? parseChaseDate(m[1], statementYear))
    : parseChaseDate(m[1], statementYear);
  return {
    postedDate,
    merchantRaw: desc,
    merchantNormalized: normalizeMerchant(desc),
    amountDollars: amt,
    accountType: "chase",
  };
}

interface PdfTextItem {
  str: string;
  transform: number[]; // 6-element affine
}

/** Extract visual text lines from a PDF using pdfjs with ±2pt baseline clustering.
 *  Exported so the local AI statement parser can reuse the exact same text extractor. */
export async function extractPdfTextLines(filePath: string): Promise<string[]> {
  const buf = readFileSync(filePath);
  // pdfjs needs a Uint8Array sized to its data, not a Node Buffer share.
  const data = new Uint8Array(buf.byteLength);
  buf.copy(data);
  const doc = await getDocument({
    data,
    isEvalSupported: false,
    useSystemFonts: true,
  }).promise;

  const lines: string[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    const items = tc.items as PdfTextItem[];

    // Group items into visual lines by Y-coordinate with ±2.0pt tolerance.
    // Sorting high-to-low first keeps items whose baselines drift by ~0.5–1.5pt
    // (common between merchant text and right-aligned amounts) on the same line.
    const sortedItems = items
      .filter((it) => typeof it.str === "string" && it.str.length > 0)
      .sort((a, b) => (b.transform[5] ?? 0) - (a.transform[5] ?? 0));
    const lineGroups: Array<{ y: number; items: PdfTextItem[] }> = [];
    const Y_TOLERANCE = 2.0;
    for (const it of sortedItems) {
      const y = it.transform[5] ?? 0;
      const last = lineGroups[lineGroups.length - 1];
      if (last && Math.abs(last.y - y) <= Y_TOLERANCE) {
        last.items.push(it);
      } else {
        lineGroups.push({ y, items: [it] });
      }
    }
    for (const group of lineGroups) {
      const lineItems = group.items.sort(
        (a, b) => (a.transform[4] ?? 0) - (b.transform[4] ?? 0),
      );
      // Insert a space between items whose horizontal gap is large enough
      const parts: string[] = [];
      let lastEnd = -Infinity;
      for (const it of lineItems) {
        const x = it.transform[4] ?? 0;
        if (x - lastEnd > 4 && parts.length > 0) parts.push(" ");
        parts.push(it.str);
        // approximate width: PDFs don't expose per-glyph widths cheaply via this path
        lastEnd = x + it.str.length * 5;
      }
      const text = parts.join("").replace(/\s+/g, " ").trim();
      if (text) lines.push(text);
    }
  }
  return lines;
}

/**
 * Parse already-extracted text lines from a Chase statement. Pulled out of
 * `parseChasePdf` so tests can exercise the full extraction pipeline (period
 * detection + year inference + txn line parsing) without needing a real PDF.
 */
export function parseChaseLines(lines: readonly string[]): ParseChaseResult {
  const warnings: string[] = [];
  const unparsedSamples: string[] = [];
  const txns: RawTxn[] = [];

  const { openIso, closeIso } = extractStatementPeriod(lines);
  const fallbackYear = closeIso
    ? Number(closeIso.slice(0, 4))
    : new Date().getFullYear();

  for (const line of lines) {
    if (!/^\d{1,2}\/\d{1,2}\b/.test(line)) continue;
    // Pick the year for THIS line (handles Dec→Jan rollover).
    const mmddMatch = line.match(/^(\d{1,2}\/\d{1,2})/);
    const year = mmddMatch
      ? pickStatementYear(mmddMatch[1]!, openIso, closeIso, fallbackYear)
      : fallbackYear;
    const txn = parseChaseLine(line, year);
    if (txn) {
      txns.push(txn);
    } else {
      // PII scrub: keep digits/amounts out of the surfaced sample.
      unparsedSamples.push(
        line.replace(/\$?[\d,]+\.\d{2}/g, "$AMT").slice(0, 80),
      );
    }
  }

  if (txns.length === 0) {
    // Best-effort fallback for non-Chase bank/card PDFs (ISO dates, written
    // month dates like "Jan 15" / "15 Jan", hyphenated dates, etc.).
    const bestTxns = bestEffortScanPdfLines(lines, openIso, closeIso, fallbackYear);
    if (bestTxns.length > 0) {
      return {
        txns: bestTxns,
        bestEffort: true,
        warnings: [
          `Unrecognized PDF template — ran best-effort extraction (${bestTxns.length} transaction${bestTxns.length === 1 ? "" : "s"}). Review carefully or try the local AI parser.`,
        ],
        unparsedSamples,
      };
    }
    warnings.push("No transactions extracted — verify statement format or try the local AI parser");
  }

  return { txns, warnings, unparsedSamples };
}

const BEST_EFFORT_PDF_RE =
  /^(?:(\d{4}[/-]\d{1,2}[/-]\d{1,2})|(\d{1,2}-\d{1,2}(?:-\d{2,4})?)|((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:,?\s+\d{2,4})?)|(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?(?:\s+\d{2,4})?))\s+(.+?)\s+(\(?-?\$?\s?[\d,]+\.\d{2}-?\)?(?:\s*CR)?)\s*$/i;

function parseFlexiblePdfDate(
  raw: string,
  openIso: string | null,
  closeIso: string | null,
  fallbackYear: number,
): string | null {
  const t = raw.trim();
  let m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(t);
  if (m) return `${m[1]}-${m[2]!.padStart(2, "0")}-${m[3]!.padStart(2, "0")}`;
  m = /^(\d{1,2})-(\d{1,2})(?:-(\d{2,4}))?$/.exec(t);
  if (m) {
    if (m[3]) {
      const y = m[3].length === 2 ? (Number(m[3]) < 70 ? `20${m[3]}` : `19${m[3]}`) : m[3];
      return `${y}-${m[1]!.padStart(2, "0")}-${m[2]!.padStart(2, "0")}`;
    }
    const y = pickStatementYear(`${m[1]}/${m[2]}`, openIso, closeIso, fallbackYear);
    return `${y}-${m[1]!.padStart(2, "0")}-${m[2]!.padStart(2, "0")}`;
  }
  m = /^([a-z]{3,9})\.?\s+(\d{1,2})(?:,?\s+(\d{2,4}))?$/i.exec(t);
  if (m) {
    const mo = MONTH_NAME_TO_NUM[m[1]!.slice(0, 3).toLowerCase()];
    if (!mo) return null;
    const da = m[2]!.padStart(2, "0");
    if (m[3]) {
      const y = m[3].length === 2 ? (Number(m[3]) < 70 ? `20${m[3]}` : `19${m[3]}`) : m[3];
      return `${y}-${mo}-${da}`;
    }
    const y = pickStatementYear(`${mo}/${da}`, openIso, closeIso, fallbackYear);
    return `${y}-${mo}-${da}`;
  }
  m = /^(\d{1,2})\s+([a-z]{3,9})\.?(?:\s+(\d{2,4}))?$/i.exec(t);
  if (m) {
    const mo = MONTH_NAME_TO_NUM[m[2]!.slice(0, 3).toLowerCase()];
    if (!mo) return null;
    const da = m[1]!.padStart(2, "0");
    if (m[3]) {
      const y = m[3].length === 2 ? (Number(m[3]) < 70 ? `20${m[3]}` : `19${m[3]}`) : m[3];
      return `${y}-${mo}-${da}`;
    }
    const y = pickStatementYear(`${mo}/${da}`, openIso, closeIso, fallbackYear);
    return `${y}-${mo}-${da}`;
  }
  return null;
}

function bestEffortScanPdfLines(
  lines: readonly string[],
  openIso: string | null,
  closeIso: string | null,
  fallbackYear: number,
): RawTxn[] {
  const out: RawTxn[] = [];
  for (const line of lines) {
    const m = line.match(BEST_EFFORT_PDF_RE);
    if (!m) continue;
    const dateToken = m[1] || m[2] || m[3] || m[4] || "";
    const desc = (m[5] ?? "").trim();
    const amtRaw = m[6] ?? "";
    if (desc.length < 3 || BALANCE_NOISE_RE.test(desc)) continue;
    const postedDate = parseFlexiblePdfDate(dateToken, openIso, closeIso, fallbackYear);
    const amt = parseChaseAmount(amtRaw);
    if (!postedDate || amt === null) continue;
    out.push({
      postedDate,
      merchantRaw: desc,
      merchantNormalized: normalizeMerchant(desc),
      amountDollars: amt,
      accountType: "unknown",
    });
  }
  return out;
}

export async function parseChasePdf(filePath: string): Promise<ParseChaseResult> {
  let lines: string[];
  try {
    lines = await extractPdfTextLines(filePath);
  } catch (e) {
    return {
      txns: [],
      warnings: [`PDF read failed: ${(e as Error).message}`],
      unparsedSamples: [],
    };
  }
  return parseChaseLines(lines);
}
