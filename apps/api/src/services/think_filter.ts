// Hide model "thinking" (chain-of-thought) from the user-facing answer.
//
// With reasoning enabled, local models emit thinking one of two ways:
//   (a) in a separate `reasoning_content` field — which the chat bridge simply
//       never forwards (it only reads `content` / `delta.content`); or
//   (b) inline in `content`, wrapped in <think>…</think> (Qwen) or
//       <ifm|think>…</ifm|think> / <ifm|think_fast>… / <ifm|think_faster>…
//       (K2 Horizon) — depending on the server's --reasoning-format. This
//       module strips the inline forms so only the final answer reaches the
//       user, covering BOTH the non-streaming response (stripThinkBlocks) and
//       the SSE token stream (createThinkStreamFilter), where an open/close tag
//       can split across chunk boundaries (e.g. "<ifm|thi" then "nk>").
//
// The model still reasons — we only suppress the chain-of-thought from the
// user's view, never from the model's own generation.

const TAG_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["<think>", "</think>"],
  ["<ifm|think>", "</ifm|think>"],
  ["<ifm|think_fast>", "</ifm|think_fast>"],
  ["<ifm|think_faster>", "</ifm|think_faster>"],
];

const COMPLETE_BLOCK_RE =
  /<(think|ifm\|think|ifm\|think_fast|ifm\|think_faster)>[\s\S]*?<\/\1>/gi;
const OPEN_BLOCK_RE =
  /<(think|ifm\|think|ifm\|think_fast|ifm\|think_faster)>[\s\S]*$/i;
const ANY_OPEN_TAG_RE = /<(think|ifm\|think|ifm\|think_fast|ifm\|think_faster)>/i;

/**
 * Strip complete (and any dangling unterminated) think blocks from a whole
 * string. Used on the non-streaming path where the full content is in hand.
 * A no-op (returns input unchanged) when there's no think tag — so the
 * separated `reasoning_content` case, where `content` is already clean, costs
 * nothing.
 */
export function stripThinkBlocks(text: string): string {
  if (!text || !ANY_OPEN_TAG_RE.test(text)) return text;
  let s = text.replace(COMPLETE_BLOCK_RE, "");
  s = s.replace(OPEN_BLOCK_RE, "");
  // Drop blank lines emitted after closing tags so the answer doesn't begin
  // with leading whitespace.
  return s.replace(/^\s+/, "");
}

/**
 * Longest PROPER suffix of `buf` that is a prefix of ANY known open tag.
 */
function partialOpenTagSuffix(buf: string): number {
  let best = 0;
  for (const [open] of TAG_PAIRS) {
    const max = Math.min(buf.length, open.length - 1);
    for (let k = max; k > best; k--) {
      if (buf.endsWith(open.slice(0, k))) {
        best = k;
        break;
      }
    }
  }
  return best;
}

function partialTagSuffix(buf: string, tag: string): number {
  const max = Math.min(buf.length, tag.length - 1);
  for (let k = max; k > 0; k--) {
    if (buf.endsWith(tag.slice(0, k))) return k;
  }
  return 0;
}

function findNextOpenTag(buf: string): { index: number; open: string; close: string } | null {
  let best: { index: number; open: string; close: string } | null = null;
  for (const [open, close] of TAG_PAIRS) {
    const idx = buf.indexOf(open);
    if (idx !== -1 && (best === null || idx < best.index)) {
      best = { index: idx, open, close };
    }
  }
  return best;
}

export interface ThinkStreamFilter {
  /** Feed one content delta; returns the visible text to forward (may be ""). */
  push(chunk: string): string;
  /** Call once at end of stream; returns any held-back trailing text. */
  flush(): string;
  /** True while the filter is currently INSIDE an inline think block (i.e.
   *  suppressing reasoning). Lets the chat bridge surface a "Thinking…"
   *  indicator for the inline case, mirroring separated `reasoning_content`. */
  inThinkBlock(): boolean;
}

/**
 * Stateful, streaming-safe stripper for inline think blocks (<think> and
 * <ifm|think*>) across SSE chunks.
 */
export function createThinkStreamFilter(): ThinkStreamFilter {
  let activeClose: string | null = null;
  let buf = "";
  let emittedVisible = false;

  const emit = (text: string): string => {
    if (!text) return "";
    let out = text;
    if (!emittedVisible) {
      out = out.replace(/^\s+/, "");
      if (out.length === 0) return "";
    }
    emittedVisible = true;
    return out;
  };

  return {
    push(chunk: string): string {
      buf += chunk;
      let out = "";
      for (;;) {
        if (activeClose === null) {
          const hit = findNextOpenTag(buf);
          if (!hit) {
            const hold = partialOpenTagSuffix(buf);
            out += emit(buf.slice(0, buf.length - hold));
            buf = buf.slice(buf.length - hold);
            break;
          }
          out += emit(buf.slice(0, hit.index));
          buf = buf.slice(hit.index + hit.open.length);
          activeClose = hit.close;
        } else {
          const i = buf.indexOf(activeClose);
          if (i === -1) {
            const hold = partialTagSuffix(buf, activeClose);
            buf = buf.slice(buf.length - hold);
            break;
          }
          buf = buf.slice(i + activeClose.length);
          activeClose = null;
        }
      }
      return out;
    },
    flush(): string {
      if (activeClose !== null) {
        buf = "";
        return "";
      }
      const tail = emit(buf);
      buf = "";
      return tail;
    },
    inThinkBlock(): boolean {
      return activeClose !== null;
    },
  };
}
