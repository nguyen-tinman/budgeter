// Degradation ladder: what happens when a launch fails for want of memory.
//
// Two halves. The first exercises the policy as pure functions (no GPU, no
// GGUFs, no subprocess). The second drives the real launcher with a spawn stub
// that fails on command, because the ordering only matters if start() actually
// walks it.

import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { cpus } from "node:os";
import {
  LlamaLauncher,
  MODEL_REGISTRY,
  CPU_SPEC_DRAFT_N_MAX,
  cpuFallbackModel,
  cpuProfileFor,
  degradationLadder,
  describeProfile,
  installCpuModelAction,
  isOutOfMemoryFailure,
  isVulkanInitFailure,
  defaultProfile,
  modelPathFor,
  type ModelSpec,
  type LlamaProfile,
} from "../src/services/llama_launcher.js";

const sorted = [...MODEL_REGISTRY].sort((a, b) => a.sizeRank - b.sizeRank);
const small = sorted[0]!;
const large = sorted[sorted.length - 1]!;

const presentAll = () => true;
const presentNone = () => false;
const only = (...specs: ModelSpec[]) => (s: ModelSpec) => specs.some((x) => x.id === s.id);

/** A GPU profile for `spec` with speculation on, as launchProfile would build. */
function gpuProfile(spec: ModelSpec): LlamaProfile {
  return {
    ...defaultProfile(spec.id),
    modelPath: modelPathFor(spec),
    nGpuLayers: 99,
    specType: spec.specType,
    specDraftNMax: spec.specDraftNMax,
  };
}

/**
 * Verbatim stderr from a real allocation failure: Qwen3.5-4B on Vulkan, asked
 * for a 1.5M-token context on a 16 GB card (2026-08-14). Captured rather than
 * invented, because the heuristics below are only worth anything if they match
 * what llama.cpp actually prints.
 */
const REAL_OOM_STDERR = [
  "0.02.678.576 W llama_context: n_ctx_seq (1500160) > n_ctx_train (262144) -- possible training context overflow",
  "ggml_vulkan: Device memory allocation of size 1632174080 failed.",
  "ggml_vulkan: vk::Device::allocateMemory: ErrorOutOfDeviceMemory",
  "0.05.982.175 E alloc_tensor_range: failed to allocate Vulkan0 buffer of size 1632174080",
  "0.06.650.537 E llama_init_from_model: failed to initialize the context: failed to allocate buffer for kv cache",
  "0.06.650.549 E srv    load_model: failed to create_context with model './data/models/Qwen3.5-4B-MTP-UD-Q5_K_XL.gguf'",
  "0.06.660.464 E srv  llama_server: exiting due to model loading error",
].join("\n");

describe("isOutOfMemoryFailure", () => {
  it("matches real llama.cpp output", () => {
    expect(isOutOfMemoryFailure(REAL_OOM_STDERR)).toBe(true);
  });

  it("outranks the backend-init heuristic, which the same text also trips", () => {
    // "ErrorOutOfDeviceMemory" contains "error", so ggml_vulkan.*error matches.
    // If backend-init won this tie, every genuine OOM would skip the GPU rungs
    // and drop the user straight to the CPU.
    expect(isVulkanInitFailure(REAL_OOM_STDERR)).toBe(true);
    expect(isOutOfMemoryFailure(REAL_OOM_STDERR)).toBe(true);
  });

  it("recognizes the allocator, the KV cache, and the driver", () => {
    for (const line of [
      "ggml_vulkan: Device memory allocation of size 2147483648 failed.",
      "vk::Device::allocateMemory: ErrorOutOfDeviceMemory",
      "llama_kv_cache_init: failed to allocate buffer for kv cache",
      "ggml_backend_alloc_ctx_tensors_from_buft: failed to allocate buffer",
      "cudaMalloc failed: out of memory",
      "terminate called after throwing an instance of 'std::bad_alloc'",
    ]) {
      expect(isOutOfMemoryFailure(line), line).toBe(true);
    }
  });

  it("does not fire on unrelated failures", () => {
    expect(isOutOfMemoryFailure("error: failed to open model file 'foo.gguf'")).toBe(false);
    expect(isOutOfMemoryFailure("unknown value for --flash-attn: '--jinja'")).toBe(false);
    expect(isOutOfMemoryFailure("")).toBe(false);
  });

  it("is a DIFFERENT signal from a backend-init failure", () => {
    // The distinction drives the response: no GPU at all -> jump to CPU;
    // GPU present but full -> step down one rung and stay on the GPU.
    const noDevice = "ggml_vulkan: No Vulkan devices found.";
    expect(isVulkanInitFailure(noDevice)).toBe(true);
    expect(isOutOfMemoryFailure(noDevice)).toBe(false);

    const oom = "ggml_vulkan: Device memory allocation of size 4294967296 failed.";
    expect(isOutOfMemoryFailure(oom)).toBe(true);
    expect(isVulkanInitFailure(oom)).toBe(false);
  });
});

describe("cpuFallbackModel", () => {
  it("picks the largest CPU-capable model that is downloaded", () => {
    expect(cpuFallbackModel(presentAll)?.id).toBe(small.id);
  });

  it("returns null when nothing is downloaded", () => {
    expect(cpuFallbackModel(presentNone)).toBeNull();
  });
});

describe("cpuProfileFor", () => {
  it("moves every knob that must move with nGpuLayers", () => {
    const p = cpuProfileFor(gpuProfile(large), small);
    expect(p.nGpuLayers).toBe(0);
    expect(p.modelPath).toBe(modelPathFor(small));
    expect(p.nThreads).toBe(cpus().length);
    // K2 Horizon has no MTP heads, so draft length stays 0 on CPU.
    expect(p.specType).toBe(small.specType);
    expect(p.specDraftNMax).toBe(small.specType === "none" ? 0 : CPU_SPEC_DRAFT_N_MAX);
  });
});

describe("degradationLadder", () => {
  it("steps GPU context down (64k, then 32k) before dropping to CPU", () => {
    const steps = degradationLadder(gpuProfile(large), presentAll);
    expect(steps.map((s) => [s.profile.nGpuLayers, s.profile.ctxSize, s.profile.maxTokens])).toEqual([
      [99, 65536, 16384],
      [99, 32768, 8192],
      [0, 32768, 8192],
    ]);
    expect(steps[0]!.label).toMatch(/64k context/);
    expect(steps[1]!.label).toMatch(/32k context/);
    expect(steps[2]!.profile.modelPath).toBe(modelPathFor(small));
    expect(steps[2]!.label).toMatch(/on the CPU/);
  });

  it("drops speculation before context step-down and CPU when a profile is speculating", () => {
    const specProfile: LlamaProfile = {
      ...gpuProfile(large),
      specType: "draft-mtp",
      specDraftNMax: 3,
    };
    const steps = degradationLadder(specProfile, presentAll);
    expect(steps[0]!.profile.specType).toBe("none");
    expect(steps[0]!.profile.nGpuLayers).toBe(99);
    expect(steps[0]!.profile.ctxSize).toBe(specProfile.ctxSize);
    expect(steps[0]!.label).toMatch(/without speculation/);
    expect(steps[1]!.profile.ctxSize).toBe(65536);
    expect(steps[2]!.profile.ctxSize).toBe(32768);
    expect(steps[steps.length - 1]!.profile.nGpuLayers).toBe(0);
  });

  it("skips the CPU rung when no CPU-capable model is downloaded", () => {
    const steps = degradationLadder(gpuProfile(large), presentNone);
    expect(steps).toHaveLength(0);
  });

  it("does not offer the CPU rung to a profile already on the CPU", () => {
    const cpu = cpuProfileFor(gpuProfile(small), small);
    expect(degradationLadder(cpu, presentAll)).toHaveLength(0);
  });
});

describe("describeProfile", () => {
  it("names the tier", () => {
    expect(describeProfile({ ...gpuProfile(large), specType: "draft-mtp" })).toBe(
      `${large.label} with speculation`,
    );
    expect(describeProfile({ ...gpuProfile(large), specType: "none" })).toBe(large.label);
    expect(describeProfile(cpuProfileFor(gpuProfile(small), small))).toBe(
      `${small.label} on the CPU`,
    );
  });
});

describe("installCpuModelAction", () => {
  it("offers the smallest CPU-capable model, with the cause", () => {
    const a = installCpuModelAction("Vulkan unavailable (no device).")!;
    expect(a.kind).toBe("install-model");
    expect(a.modelId).toBe(small.id);
    expect(a.message).toContain("Vulkan unavailable");
    expect(a.message).toContain(small.label);
  });
});

// ---------------------------------------------------------------------------
// The launcher actually walking the ladder.
// ---------------------------------------------------------------------------

interface Harness {
  launcher: LlamaLauncher;
  /** Args of every spawn attempt, in order. */
  attempts: string[][];
}

/**
 * Build a launcher whose spawns fail with `stderr` until `succeedOn` says the
 * attempt should work. Failing children emit stderr and exit, which is exactly
 * how llama-server reports an allocation failure.
 */
function harness(opts: {
  stderr: string;
  succeedOn: (args: string[]) => boolean;
  present?: (spec: ModelSpec) => boolean;
}): Harness {
  const attempts: string[][] = [];
  let healthy = false;

  const spawnFn = ((_bin: string, args: string[]) => {
    attempts.push(args);
    const proc = Object.assign(new EventEmitter(), {
      pid: 4242 + attempts.length,
      killed: false,
      kill: () => true,
      stderr: new EventEmitter(),
      stdout: new EventEmitter(),
    });
    if (opts.succeedOn(args)) {
      healthy = true;
    } else {
      healthy = false;
      setTimeout(() => {
        proc.stderr.emit("data", Buffer.from(opts.stderr));
        proc.emit("exit", 1);
      }, 0);
    }
    return proc;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any;

  const launcher = new LlamaLauncher({
    binPath: process.execPath,
    spawnFn,
    client: {
      baseUrl: "stub://",
      chat: async () => {
        throw new Error("not used");
      },
      health: async () => ({ ok: healthy, status: healthy ? 200 : 503 }),
    },
    portProbe: async () => true,
    modelPresent: opts.present ?? presentAll,
  });
  return { launcher, attempts };
}

/** Did this spawn ask for speculative decoding? */
const speculates = (args: string[]) =>
  args.includes("--spec-type") && args[args.indexOf("--spec-type") + 1] !== "none";

describe("launcher — recovery from an allocation failure", () => {
  const OOM = "ggml_vulkan: Device memory allocation of size 2147483648 failed.\n";

  it("drops speculation and keeps the model and the GPU", async () => {
    const { launcher, attempts } = harness({
      stderr: OOM,
      // Anything without speculation fits.
      succeedOn: (args) => !speculates(args),
    });
    const r = await launcher.start({ ...gpuProfile(large), specType: "draft-mtp", specDraftNMax: 3 });
    expect(r.status).toBe("ready");
    expect(attempts).toHaveLength(2);

    const st = launcher.getStatus();
    expect(st.backendMode).toBe("vulkan");
    expect(st.backendWarning).toMatch(/Not enough memory/);
    expect(st.backendWarning).toContain(large.label);
    expect(st.action).toBeNull();
    expect(speculates(attempts[0]!)).toBe(true);
    expect(attempts[1]!).not.toContain("--spec-type");
    expect(attempts[1]!.some((a) => a.endsWith(large.fileName))).toBe(true);
    expect(attempts[1]![attempts[1]!.indexOf("-ngl") + 1]).toBe("99");
  });

  it("stays on the GPU at 64k context when 96k overflows VRAM", async () => {
    const { launcher, attempts } = harness({
      stderr: OOM,
      succeedOn: (args) => Number(args[args.indexOf("-c") + 1]) <= 65536,
    });
    const r = await launcher.start(gpuProfile(large));
    expect(r.status).toBe("ready");
    expect(attempts).toHaveLength(2);
    expect(attempts[1]![attempts[1]!.indexOf("-c") + 1]).toBe("65536");
    expect(attempts[1]![attempts[1]!.indexOf("-n") + 1]).toBe("16384");
    expect(launcher.getStatus().backendMode).toBe("vulkan");
    expect(launcher.getStatus().ctxSize).toBe(65536);
    expect(launcher.getStatus().backendWarning).toMatch(/64k context/);
  });

  it("lands on the CPU when nothing fits on the GPU", async () => {
    const { launcher, attempts } = harness({
      stderr: OOM,
      succeedOn: (args) => args[args.indexOf("-ngl") + 1] === "0",
    });
    const r = await launcher.start(gpuProfile(large));
    expect(r.status).toBe("ready");

    const st = launcher.getStatus();
    expect(st.backendMode).toBe("cpu-fallback");
    expect(st.backendWarning).toMatch(/on the CPU/);
    const winner = attempts[attempts.length - 1]!;
    expect(winner.some((a) => a.endsWith(small.fileName))).toBe(true);
    expect(winner).not.toContain("--spec-type");
  });

  it("offers a download instead of a stderr tail when no CPU-capable model is present", async () => {
    const { launcher } = harness({
      stderr: OOM,
      succeedOn: () => false,
      present: presentNone,
    });
    const r = await launcher.start(gpuProfile(large));
    expect(r.status).toBe("error");

    const st = launcher.getStatus();
    expect(st.action).not.toBeNull();
    expect(st.action!.kind).toBe("install-model");
    expect(st.action!.modelId).toBe(small.id);
    expect(st.error).toContain(small.label);
  });

  it("walks the GPU rungs on the REAL out-of-memory stderr", async () => {
    const { launcher, attempts } = harness({
      stderr: `${REAL_OOM_STDERR}\n`,
      succeedOn: (args) => !speculates(args),
    });
    const r = await launcher.start({ ...gpuProfile(large), specType: "draft-mtp", specDraftNMax: 3 });
    expect(r.status).toBe("ready");
    expect(attempts).toHaveLength(2);
    expect(launcher.getStatus().backendMode).toBe("vulkan");
    expect(attempts[1]![attempts[1]!.indexOf("-ngl") + 1]).toBe("99");
  });

  it("does not walk the ladder for a failure that is not about memory", async () => {
    const { launcher, attempts } = harness({
      stderr: "error: failed to open model file 'foo.gguf'\n",
      succeedOn: () => false,
    });
    const r = await launcher.start(gpuProfile(large));
    expect(r.status).toBe("error");
    // Exactly one attempt: retrying a smaller model would only hide the real
    // problem behind a slower assistant.
    expect(attempts).toHaveLength(1);
    expect(launcher.getStatus().action).toBeNull();
  });
});

describe("launcher — recovery from a backend-init failure", () => {
  const NO_GPU = "ggml_vulkan: No Vulkan devices found.\n";

  it("skips the GPU rungs entirely and goes to the CPU", async () => {
    const { launcher, attempts } = harness({
      stderr: NO_GPU,
      succeedOn: (args) => args[args.indexOf("-ngl") + 1] === "0",
    });
    const r = await launcher.start(gpuProfile(large));
    expect(r.status).toBe("ready");
    // No point trying "4B without speculation" when there is no GPU at all:
    // the original attempt, then straight to the CPU.
    expect(attempts).toHaveLength(2);
    expect(attempts[1]![attempts[1]!.indexOf("-ngl") + 1]).toBe("0");

    const st = launcher.getStatus();
    expect(st.backendMode).toBe("cpu-fallback");
    expect(st.backendWarning).toMatch(/Vulkan unavailable/);
  });

  it("lands on the CPU-capable model when Vulkan is unavailable", async () => {
    const { launcher, attempts } = harness({
      stderr: NO_GPU,
      succeedOn: (args) => args[args.indexOf("-ngl") + 1] === "0",
    });
    await launcher.start(gpuProfile(large));
    const winner = attempts[attempts.length - 1]!;
    expect(winner[winner.indexOf("-ngl") + 1]).toBe("0");
    expect(winner.some((a) => a.endsWith(small.fileName))).toBe(true);
  });

  it("asks the user to install the CPU model when there is no GPU and none is downloaded", async () => {
    const { launcher } = harness({
      stderr: NO_GPU,
      succeedOn: () => false,
      present: presentNone,
    });
    const r = await launcher.start(gpuProfile(large));
    expect(r.status).toBe("error");
    const action = launcher.getStatus().action!;
    expect(action.modelId).toBe(small.id);
    expect(action.message).toMatch(/Vulkan unavailable/);
    expect(action.message).toMatch(/CPU/);
  });
});
