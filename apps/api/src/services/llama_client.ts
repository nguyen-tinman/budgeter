// Thin client for an OpenAI-compatible /v1/chat/completions endpoint.
//
// Target: llama.cpp's `llama-server` (production), kobold.cpp (dev — running
// at LLAMA_SERVER_URL, default http://localhost:5001). Both speak the
// OpenAI Chat Completions wire format closely enough for our purposes.
//
// Caveat: kobold.cpp with jinja: false may not emit `tool_calls` cleanly.
// We surface the raw response so /api/chat can fall back to "chat-only" mode
// when no tool_calls show up after a system-prompt nudge.

import type { JsonSchema, ToolDef } from "@budgetkit/core";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: Array<{
    type: "function";
    function: { name: string; description: string; parameters: JsonSchema };
  }>;
  tool_choice?: "auto" | "none" | "required";
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  stop?: string[];
  /**
   * llama.cpp GBNF grammar. A non-OpenAI extension that llama-server reads as a
   * top-level field and uses to constrain decoding so the reply is guaranteed
   * to match the grammar. We use it to force the model to emit exactly one of a
   * fixed enum of strings (e.g. the canonical budget category names) — the key
   * reliability lever when classifying with a small local model. Ignored by
   * servers that don't support it (kobold dev), so callers must still tolerate
   * an unconstrained reply and fuzzy-match it.
   */
  grammar?: string;
  /**
   * llama-server chat-template controls. K2 Horizon uses `reasoning_effort`
   * ("high" | "medium" | "low"); user-facing turns pass "high" for best
   * reasoning and tool calling (while hiding the chain-of-thought from the
   * user via separated `reasoning_content` or think_filter), and lightweight
   * internal meta-calls pass "low". Other servers/models may accept their own
   * kwargs (e.g. Qwen's `enable_thinking`).
   */
  /**
   * llama-server per-request thinking token budget (`-1` unrestricted, `0` to
   * end thinking immediately). Used by lightweight meta-calls (summarization
   * and `/classify`) on models whose chat template always opens a think block.
   */
  reasoning_budget?: number;
  chat_template_kwargs?: Record<string, unknown>;
}

export interface ChatChoice {
  index: number;
  finish_reason: string | null;
  message: ChatMessage;
}

export interface ChatResponse {
  id: string;
  model?: string;
  choices: ChatChoice[];
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

/**
 * One streamed chunk from llama-server's SSE `chat.completion.chunk` stream
 * (OpenAI-compatible). Each event carries a `delta` rather than a full
 * `message`. We model only the fields the chat bridge consumes:
 *   - `delta.content` — incremental assistant text tokens.
 *   - `delta.tool_calls` — incremental tool-call construction. The `index`
 *     groups fragments of the same call across chunks; `function.name`
 *     arrives once and `function.arguments` streams in pieces.
 *   - `finish_reason` — "stop" | "tool_calls" | "length" on the terminal chunk.
 */
export interface ChatStreamChunkChoice {
  index: number;
  finish_reason: string | null;
  delta: {
    role?: string;
    content?: string | null;
    /** Model "thinking" chain-of-thought, streamed separately from `content`
     *  when the server runs in separated-reasoning mode (the default). The
     *  chat bridge never forwards this text to the user — it only uses its
     *  presence to signal that the model is mid-reasoning ("Thinking…"). */
    reasoning_content?: string | null;
    tool_calls?: Array<{
      index: number;
      id?: string;
      type?: "function";
      function?: { name?: string; arguments?: string };
    }>;
  };
}

export interface ChatStreamChunk {
  id: string;
  model?: string;
  choices: ChatStreamChunkChoice[];
}

export interface LlamaClient {
  baseUrl: string;
  chat: (req: ChatRequest, signal?: AbortSignal) => Promise<ChatResponse>;
  /**
   * Streaming variant of `chat`. Yields OpenAI-compatible
   * `chat.completion.chunk` objects as llama-server emits them over SSE
   * ({ stream: true }). Optional so existing stub clients in tests that only
   * implement `chat` still satisfy the interface; the chat route falls back
   * to non-streaming when `chatStream` is undefined.
   */
  chatStream?: (
    req: ChatRequest,
    signal?: AbortSignal,
  ) => AsyncIterable<ChatStreamChunk>;
  health: (signal?: AbortSignal) => Promise<{ ok: boolean; status: number }>;
}

export function defaultLlamaUrl(): string {
  // Default now points at the in-app llama-server (M8b launcher), port 8090.
  // (8080 is often held by Windows services on this box; defaultProfile()
  // sets the same port.) The old kobold.cpp dev override (5001) is still
  // respected via the LLAMA_SERVER_URL env var if you need to bounce back.
  return process.env.LLAMA_SERVER_URL ?? "http://127.0.0.1:8090";
}

/**
 * Create a default HTTP-backed client. `fetcher` is parameterizable so tests
 * can stub the network without monkey-patching globalThis.fetch.
 */
export function createLlamaClient(
  baseUrl: string = defaultLlamaUrl(),
  fetcher: typeof fetch = fetch,
): LlamaClient {
  return {
    baseUrl,
    async chat(req, signal) {
      const url = `${baseUrl.replace(/\/+$/, "")}/v1/chat/completions`;
      const res = await fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
        signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`llama chat failed: ${res.status} ${text.slice(0, 200)}`);
      }
      return (await res.json()) as ChatResponse;
    },
    async *chatStream(req, signal) {
      const url = `${baseUrl.replace(/\/+$/, "")}/v1/chat/completions`;
      const res = await fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({ ...req, stream: true }),
        signal,
      });
      if (!res.ok || !res.body) {
        const text = res.body ? await res.text().catch(() => "") : "";
        throw new Error(`llama chat stream failed: ${res.status} ${text.slice(0, 200)}`);
      }
      // Parse the SSE byte stream into `data:` events. llama-server frames each
      // chunk as `data: {json}\n\n` and terminates with `data: [DONE]`. We
      // buffer across reads because a single JSON event can split across TCP
      // chunks; only emit once we've seen the `\n\n` event delimiter.
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          // Events are delimited by a blank line.
          let sep: number;
          while ((sep = buf.indexOf("\n\n")) !== -1) {
            const rawEvent = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            // An event may carry multiple `data:` lines; concatenate them.
            const dataLines = rawEvent
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trimStart());
            if (dataLines.length === 0) continue;
            const payload = dataLines.join("");
            if (payload === "[DONE]") return;
            try {
              yield JSON.parse(payload) as ChatStreamChunk;
            } catch {
              // Skip malformed keep-alive / partial frames; the buffer logic
              // above should prevent this, but a defensive skip is cheaper
              // than aborting the whole stream on one bad line.
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
    },
    async health(signal) {
      try {
        // llama-server exposes /health (returning 503 while loading the model,
        // even though "/" already serves the web UI with 200). Treat 503 as
        // definitively NOT ready; only fall back to "/" when /health is absent.
        const healthRes = await fetcher(`${baseUrl.replace(/\/+$/, "")}/health`, {
          signal,
          method: "GET",
        });
        if (healthRes.ok) return { ok: true, status: healthRes.status };
        if (healthRes.status === 503) return { ok: false, status: 503 };
        const rootRes = await fetcher(baseUrl, { signal, method: "GET" });
        if (rootRes.ok) return { ok: true, status: rootRes.status };
        return { ok: false, status: rootRes.status };
      } catch {
        return { ok: false, status: 0 };
      }
    },
  };
}

/**
 * Convert a `ToolDef` to the OpenAI `tools` schema. The LLM sees only the
 * input schema — output schema stays local to our registry.
 */
export function toolsToOpenAi(tools: ToolDef[]): NonNullable<ChatRequest["tools"]> {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));
}
