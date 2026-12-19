<script lang="ts">
  import { goto } from "$app/navigation";
  import { onDestroy, onMount } from "svelte";

  interface Props {
    onclose: () => void;
  }
  const { onclose }: Props = $props();

  interface TourStep {
    href: string;
    targetTestId: string;
    kicker: string;
    title: string;
    caption: string;
    tips: string[];
  }

  const STEPS: TourStep[] = [
    {
      href: "/budget",
      targetTestId: "nav-budget",
      kicker: "Step 1 · Budget",
      title: "Start with your income & bills",
      caption:
        "Enter your paycheck, filing status, recurring bills, and savings in one place — red boxes mark required items, yellow marks recommended ones.",
      tips: [
        "Pick Single or Married and your state tax option right above Incomes",
        "Click any name or dollar figure to edit it inline; deletions offer quick Undo",
        "Use the top-right Workspace picker to clone a safe what-if scenario",
      ],
    },
    {
      href: "/library",
      targetTestId: "nav-import",
      kicker: "Step 2 · Import",
      title: "Drag & drop bank statements",
      caption:
        "Turn raw Chase PDFs, Amex spreadsheets, and bank CSVs into clean, reviewable expenses — parsed 100% locally on your machine.",
      tips: [
        "Drag and drop statement files straight into the Import page (or click Choose files)",
        "Preview detected recurring bills before anything touches your budget",
        "Commit only the rows you trust; duplicates are skipped automatically",
      ],
    },
    {
      href: "/planning",
      targetTestId: "nav-planning",
      kicker: "Step 3 · Planning",
      title: "Compare offers & project ahead",
      caption:
        "Stack scenarios side by side — salary, health premiums, stipends, bonuses, and employer stock — next to retirement growth.",
      tips: [
        "Select multiple workspaces to compare take-home, cash flow, and offer differences",
        "Click Taxes & FICA or retirement totals to expand the full breakdown",
        "Enter age, starting balance, and % growth to project pre-tax vs after-tax wealth",
      ],
    },
    {
      href: "/trends",
      targetTestId: "nav-trends",
      kicker: "Step 4 · Trends",
      title: "Spot drift & ask the assistant",
      caption:
        "See how spending tracks month by month against your take-home and savings — all private, all local.",
      tips: [
        "Switch between Absolute, % of spend, and Stacked views across categories",
        "Hover any month for categories ranked greatest-first plus one-offs",
        "Open the optional local AI assistant anytime via the top-right chat icon or Alt+A",
      ],
    },
  ];

  interface Rect {
    top: number;
    left: number;
    width: number;
    height: number;
  }

  let idx = $state(0);
  let rect = $state<Rect | null>(null);
  let vw = $state(typeof window !== "undefined" ? window.innerWidth : 1280);
  let vh = $state(typeof window !== "undefined" ? window.innerHeight : 800);
  let rafId = 0;

  const step = $derived(STEPS[idx]!);
  const isFirst = $derived(idx === 0);
  const isLast = $derived(idx === STEPS.length - 1);

  const CARD_W = 420;
  const PAD = 6;

  const cardStyle = $derived.by(() => {
    const maxW = Math.min(CARD_W, vw - 32);
    if (!rect) {
      return `top: 50%; left: 50%; width: ${maxW}px; transform: translate(-50%, -50%);`;
    }
    const anchorX = rect.left + rect.width / 2;
    const rawLeft = anchorX - maxW / 2;
    const left = Math.max(16, Math.min(vw - maxW - 16, rawLeft));
    const belowTop = rect.top + rect.height + PAD + 14;
    const top = Math.min(Math.max(16, belowTop), Math.max(16, vh - 320));
    return `top: ${top}px; left: ${left}px; width: ${maxW}px;`;
  });

  const caretLeft = $derived.by(() => {
    if (!rect) return null;
    const maxW = Math.min(CARD_W, vw - 32);
    const anchorX = rect.left + rect.width / 2;
    const cardLeft = Math.max(16, Math.min(vw - maxW - 16, anchorX - maxW / 2));
    return Math.max(20, Math.min(maxW - 20, anchorX - cardLeft));
  });

  function measure(): void {
    if (typeof window === "undefined") return;
    vw = window.innerWidth;
    vh = window.innerHeight;
    const el = document.querySelector<HTMLElement>(`[data-testid="${step.targetTestId}"]`);
    if (!el) {
      rect = null;
      return;
    }
    const r = el.getBoundingClientRect();
    rect = {
      top: Math.max(0, r.top - PAD),
      left: Math.max(0, r.left - PAD),
      width: r.width + PAD * 2,
      height: r.height + PAD * 2,
    };
  }

  function scheduleMeasure(): void {
    if (typeof cancelAnimationFrame === "function" && rafId) cancelAnimationFrame(rafId);
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        measure();
        rafId = 0;
      });
    } else {
      measure();
    }
  }

  async function goToStep(nextIdx: number): Promise<void> {
    const clamped = Math.max(0, Math.min(STEPS.length - 1, nextIdx));
    idx = clamped;
    const target = STEPS[clamped]!;
    await goto(target.href);
    scheduleMeasure();
  }

  function next(): void {
    if (isLast) onclose();
    else void goToStep(idx + 1);
  }

  function back(): void {
    if (!isFirst) void goToStep(idx - 1);
  }

  function onKey(e: KeyboardEvent): void {
    const tag = (e.target as HTMLElement | null)?.tagName;
    const inField = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    if (e.key === "Escape") {
      e.preventDefault();
      onclose();
    } else if (!inField && e.key === "ArrowRight") {
      e.preventDefault();
      next();
    } else if (!inField && e.key === "ArrowLeft") {
      e.preventDefault();
      back();
    }
  }

  onMount(() => {
    void goToStep(0);
    window.addEventListener("resize", scheduleMeasure);
    window.addEventListener("scroll", scheduleMeasure, true);
    document.addEventListener("keydown", onKey);
  });

  onDestroy(() => {
    if (typeof cancelAnimationFrame === "function" && rafId) cancelAnimationFrame(rafId);
    if (typeof window !== "undefined") {
      window.removeEventListener("resize", scheduleMeasure);
      window.removeEventListener("scroll", scheduleMeasure, true);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("keydown", onKey);
    }
  });
</script>

<div class="bk-tour-layer" data-testid="intro-tour">
  <!-- Subtle click-catcher so background stays calm while spotlighting the nav tab -->
  <div
    class="bk-tour-catcher"
    role="presentation"
    class:bk-tour-dim={!rect}
    onclick={onclose}
  ></div>

  {#if rect}
    <div
      class="bk-tour-spot"
      aria-hidden="true"
      style="top: {rect.top}px; left: {rect.left}px; width: {rect.width}px; height: {rect.height}px;"
    ></div>
  {/if}

  <div
    class="bk-tour-card"
    role="dialog"
    aria-modal="false"
    aria-label={step.title}
    data-testid="intro-tour-card"
    style={cardStyle}
  >
    {#if caretLeft !== null}
      <div class="bk-tour-caret" aria-hidden="true" style="left: {caretLeft}px;"></div>
    {/if}

    <div class="bk-tour-head">
      <span class="bk-tour-kicker">{step.kicker}</span>
      <button
        type="button"
        class="bk-btn bk-btn-sm bk-btn-ghost"
        data-testid="intro-tour-skip"
        onclick={onclose}
      >Skip</button>
    </div>

    <h2 class="bk-tour-title">{step.title}</h2>
    <p class="bk-tour-caption">{step.caption}</p>

    <ul class="bk-tour-tips">
      {#each step.tips as tip (tip)}
        <li>{tip}</li>
      {/each}
    </ul>

    <div class="bk-tour-foot">
      <div class="bk-tour-dots" role="tablist" aria-label="Tour steps">
        {#each STEPS as s, i (s.href)}
          <button
            type="button"
            class="bk-tour-dot"
            class:active={i === idx}
            aria-label={`Go to ${s.kicker}`}
            aria-selected={i === idx}
            role="tab"
            onclick={() => void goToStep(i)}
          ></button>
        {/each}
      </div>

      <div class="bk-tour-actions">
        {#if !isFirst}
          <button
            type="button"
            class="bk-btn bk-btn-sm bk-btn-ghost"
            data-testid="intro-tour-back"
            onclick={back}
          >Back</button>
        {/if}
        <button
          type="button"
          class="bk-btn bk-btn-sm bk-btn-primary"
          data-testid="intro-tour-next"
          onclick={next}
        >{isLast ? "Get started" : "Next"}</button>
      </div>
    </div>
  </div>
</div>

<style>
  .bk-tour-layer {
    position: fixed;
    inset: 0;
    z-index: 40;
    pointer-events: none;
  }
  .bk-tour-catcher {
    position: fixed;
    inset: 0;
    pointer-events: auto;
    background: transparent;
  }
  .bk-tour-dim {
    background: color-mix(in oklab, var(--bg) 55%, rgba(0, 0, 0, 0.55));
    backdrop-filter: blur(2px);
  }
  .bk-tour-spot {
    position: fixed;
    border-radius: 6px;
    border: 2px solid var(--accent);
    box-shadow:
      0 0 0 9999px color-mix(in oklab, var(--bg) 58%, rgba(0, 0, 0, 0.55)),
      0 0 0 4px color-mix(in oklab, var(--accent) 28%, transparent);
    pointer-events: none;
    transition: top 0.2s ease, left 0.2s ease, width 0.2s ease, height 0.2s ease;
  }
  .bk-tour-card {
    position: fixed;
    z-index: 41;
    pointer-events: auto;
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-top: 3px solid var(--accent);
    border-radius: var(--radius);
    box-shadow: var(--shadow), 0 24px 60px rgba(0, 0, 0, 0.4);
    padding: 18px 20px 16px;
    transition: top 0.2s ease, left 0.2s ease;
  }
  .bk-tour-caret {
    position: absolute;
    top: -9px;
    width: 14px;
    height: 14px;
    background: var(--accent);
    transform: translateX(-50%) rotate(45deg);
    z-index: -1;
  }
  .bk-tour-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 6px;
  }
  .bk-tour-kicker {
    font-family: var(--font-num);
    font-size: calc(11px * var(--font-scale, 1));
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--accent);
    font-weight: 600;
  }
  .bk-tour-title {
    font-family: var(--font-display);
    font-weight: 500;
    font-size: calc(22px * var(--font-scale, 1));
    letter-spacing: -0.015em;
    line-height: 1.15;
    margin: 0 0 8px;
    color: var(--text);
  }
  .bk-tour-caption {
    font-size: calc(13px * var(--font-scale, 1));
    line-height: 1.5;
    color: var(--text-2);
    margin: 0 0 12px;
  }
  .bk-tour-tips {
    margin: 0 0 16px;
    padding: 10px 12px 10px 26px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: calc(12.5px * var(--font-scale, 1));
    line-height: 1.48;
    color: var(--text);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .bk-tour-tips li::marker {
    color: var(--accent);
  }
  .bk-tour-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .bk-tour-dots {
    display: flex;
    align-items: center;
    gap: 7px;
  }
  .bk-tour-dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: var(--border-strong);
    padding: 0;
    border: 0;
    cursor: pointer;
    transition: width 0.15s ease, background 0.15s ease;
  }
  .bk-tour-dot.active {
    width: 22px;
    background: var(--accent);
  }
  .bk-tour-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }
</style>
