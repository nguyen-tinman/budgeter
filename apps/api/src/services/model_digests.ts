// Pinned SHA-256 digests for downloadable assets (C5 — download integrity).
//
// Keyed by ASSET ID = the on-disk basename the downloader writes (for model
// GGUFs this is ModelSpec.fileName from llama_launcher's MODEL_REGISTRY).
// model_downloader.ts consults this manifest automatically: a pinned asset
// whose streamed hash mismatches is deleted and the download fails loud.
//
// Provenance: GGUF digests were read from the HuggingFace git-LFS pointer
// files (https://huggingface.co/<repo>/raw/main/<file> → `oid sha256:<hex>`),
// which is the same digest HF's storage layer verifies on upload. Fetched
// 2026-06-10. If a model is re-uploaded upstream (same filename, new bytes),
// downloads will fail closed until this manifest is updated — that is the
// intended behavior; re-read the pointer file and update the pin.
//
// The llama-server BINARY is intentionally NOT pinned here: the updater
// installs whatever the LATEST llama.cpp release is, so a checked-in pin
// would go stale on every upstream release. It is verified instead against
// the per-asset `digest` field the GitHub releases API returns (see
// llama_updater.ts) — weaker than an out-of-band pin (same source serves
// metadata and bytes) but still catches truncation, corruption, and CDN
// tampering.
//
// Adding a new model: ship the entry with `sha256: "TODO"` if the digest is
// not yet known — the downloader then WARNS and proceeds unverified for that
// asset instead of failing closed, so a missing pin never bricks setup.

export interface PinnedDigest {
  /** Lowercase hex SHA-256 of the complete asset, or "TODO" when not yet
   *  pinned (warn-and-proceed). */
  sha256: string;
  /** Expected size in bytes — advisory documentation; the byte count is
   *  enforced separately via Content-Length during streaming. */
  sizeBytes?: number;
  /** Where the digest came from, for reviewers. */
  source?: string;
}

export const MODEL_DIGESTS: Record<string, PinnedDigest> = {
  // k2-horizon-3.7b (MODEL_REGISTRY id) — default bundled model (Q6_K imatrix).
  // Unsloth has not published a K2-Horizon GGUF; bartowski's imatrix Q6_K
  // (calibration-v6 with 290 tool-use chunks + --parse-special) is the closest
  // dynamic/imatrix equivalent.
  "K2-Horizon-3.7B-Q6_K.gguf": {
    sha256: "c1a208b130eb37494bcfe4b9a34d9dae5be72a123e4557658363dd8d6a562255",
    sizeBytes: 4_388_699_424,
    source:
      "huggingface.co/bartowski/K2-Horizon-3.7B-GGUF LFS pointer (api/models blobs), 2026-12-18",
  },
};

/** Manifest lookup result for one asset id. */
export type DigestLookup =
  | { state: "pinned"; sha256: string }
  | { state: "todo" }
  | { state: "absent" };

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Resolve an asset id against the manifest. Entries whose sha256 is not a
 *  valid 64-char hex string (e.g. "TODO") report state "todo" — present but
 *  intentionally unpinned. */
export function lookupDigest(assetId: string): DigestLookup {
  const entry = MODEL_DIGESTS[assetId];
  if (!entry) return { state: "absent" };
  const normalized = entry.sha256.trim().toLowerCase();
  if (SHA256_HEX.test(normalized)) return { state: "pinned", sha256: normalized };
  return { state: "todo" };
}
