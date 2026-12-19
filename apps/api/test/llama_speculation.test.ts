// MTP speculation is both a speed dial and a memory cost, so whether to enable
// it is a function of free VRAM. These pin the policy with synthetic GPU
// readings — no GPU required, which is the point of keeping it pure.

import { describe, it, expect } from "vitest";
import {
  speculationFor,
  defaultProfile,
  buildArgs,
  modelById,
  MODEL_REGISTRY,
  VRAM_HEADROOM_MIB,
  type GpuInfo,
  type ModelSpec,
} from "../src/services/llama_launcher.js";

const bundled = MODEL_REGISTRY[0]!;

// Synthetic MTP fixtures to keep speculationFor() policy covered even though
// the bundled K2 Horizon 3.7B model ships no draft heads.
const smallMtp: ModelSpec = {
  id: "fixture-2b-mtp",
  label: "Fixture 2B MTP",
  fileName: "fixture-2b.gguf",
  url: "https://example/2b.gguf",
  sizeRank: 1,
  blurb: "",
  specType: "draft-mtp",
  vramMib: { mtp: 2750, noMtp: 2377 },
  specDraftNMax: 8,
  cpuCapable: true,
};
const largeMtp: ModelSpec = {
  id: "fixture-4b-mtp",
  label: "Fixture 4B MTP",
  fileName: "fixture-4b.gguf",
  url: "https://example/4b.gguf",
  sizeRank: 2,
  blurb: "",
  specType: "draft-mtp",
  vramMib: { mtp: 6183, noMtp: 5542 },
  specDraftNMax: 3,
  cpuCapable: false,
};

const gpu = (freeMiB: number): GpuInfo => ({
  name: "Test GPU",
  totalMiB: freeMiB + 1024,
  freeMiB,
});

describe("speculationFor — MTP only when it fits", () => {
  it("disables speculation for models with no draft heads (like K2 Horizon 3.7B)", () => {
    const c = speculationFor(bundled, gpu(15194));
    expect(c.specType).toBe("none");
    expect(c.specDraftNMax).toBe(0);
    expect(c.reason).toMatch(/no draft heads/i);
  });

  it("enables MTP at the measured draft length when there is room", () => {
    const c = speculationFor(largeMtp, gpu(15194));
    expect(c.specType).toBe("draft-mtp");
    expect(c.specDraftNMax).toBe(largeMtp.specDraftNMax);
  });

  it("gives each model its own measured draft length", () => {
    expect(speculationFor(smallMtp, gpu(15194)).specDraftNMax).toBe(8);
    expect(speculationFor(largeMtp, gpu(15194)).specDraftNMax).toBe(3);
  });

  it("disables MTP rather than risking an allocation failure when VRAM is tight", () => {
    const c = speculationFor(largeMtp, gpu(5 * 1024));
    expect(c.specType).toBe("none");
    expect(c.specDraftNMax).toBe(0);
    expect(c.reason).toMatch(/without speculation/);
  });

  it("fits the large fixture WITH speculation on an 8 GB card", () => {
    expect(speculationFor(largeMtp, gpu(8 * 1024)).specType).toBe("draft-mtp");
  });

  it("keeps MTP on the small fixture at VRAM where the large fixture loses it", () => {
    const at6gb = 6 * 1024;
    expect(speculationFor(smallMtp, gpu(at6gb)).specType).toBe("draft-mtp");
    expect(speculationFor(largeMtp, gpu(at6gb)).specType).toBe("none");
  });

  it("uses each model's own measured peak plus headroom as the bar", () => {
    for (const spec of [smallMtp, largeMtp]) {
      const need = spec.vramMib.mtp + VRAM_HEADROOM_MIB;
      expect(speculationFor(spec, gpu(need)).specType).toBe("draft-mtp");
      expect(speculationFor(spec, gpu(need - 1)).specType).toBe("none");
      expect(spec.vramMib.noMtp).toBeLessThan(spec.vramMib.mtp);
    }
  });

  it("disables MTP when no GPU was detected", () => {
    const c = speculationFor(largeMtp, null);
    expect(c.specType).toBe("none");
    expect(c.reason).toMatch(/no gpu/i);
  });
});

describe("defaultProfile — speculation and KV cache wiring", () => {
  it("omits speculation flags for the bundled non-MTP K2 Horizon model", () => {
    const args = buildArgs(defaultProfile(bundled.id, gpu(15194)));
    expect(args).not.toContain("--spec-type");
    expect(args).not.toContain("--spec-draft-n-max");
    expect(args).not.toContain("-ctkd");
    expect(args).not.toContain("-ctvd");
  });

  it("passes q8_0 to both main and draft KV cache when speculation is enabled", () => {
    const args = buildArgs({
      ...defaultProfile(bundled.id, gpu(15194)),
      specType: "draft-mtp",
      specDraftNMax: 3,
    });
    for (const flag of ["-ctk", "-ctv", "-ctkd", "-ctvd"]) {
      expect(args[args.indexOf(flag) + 1]).toBe("q8_0");
    }
  });

  it("uses q8_0 KV on EVERY path — roomy, tight, no GPU, and CPU fallback", () => {
    const cases: Array<[string, GpuInfo | null]> = [
      ["roomy", gpu(15194)],
      ["tight", gpu(5 * 1024)],
      ["no gpu", null],
    ];
    for (const spec of MODEL_REGISTRY) {
      for (const [label, g] of cases) {
        const args = buildArgs(defaultProfile(spec.id, g));
        expect(args[args.indexOf("-ctk") + 1], `${spec.id} ${label}`).toBe("q8_0");
        expect(args[args.indexOf("-ctv") + 1], `${spec.id} ${label}`).toBe("q8_0");
      }
      const cpu = { ...defaultProfile(spec.id, gpu(15194)), nGpuLayers: 0, specType: "none" as const };
      const args = buildArgs(cpu);
      expect(args[args.indexOf("-ctk") + 1], `${spec.id} cpu`).toBe("q8_0");
      expect(args).not.toContain("-ctkd");
    }
  });

  it("still resolves an unknown model id to the bundled default", () => {
    expect(defaultProfile("nope", gpu(15194)).modelPath).toContain(
      modelById(bundled.id)!.fileName,
    );
  });
});
