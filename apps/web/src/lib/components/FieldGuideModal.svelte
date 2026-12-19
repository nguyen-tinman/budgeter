<script lang="ts">
  import { goto } from "$app/navigation";
  import Overlay from "./Overlay.svelte";
  import Icon from "./Icon.svelte";

  export type FieldGuideId =
    | "incomes"
    | "expenses"
    | "savings"
    | "retirement"
    | "sensitivity"
    | "benefits"
    | "categories";

  interface GuideAction {
    label: string;
    href: string;
    sectionId?: string;
    focusTestId?: string;
    primary?: boolean;
  }

  interface GuideDef {
    tone: "needed" | "recommended";
    badge: string;
    title: string;
    why: string;
    where: string;
    steps: string[];
    actions: GuideAction[];
  }

  const GUIDES: Record<FieldGuideId, GuideDef> = {
    incomes: {
      tone: "needed",
      badge: "Required",
      title: "Add your income",
      why: "BudgetKit needs at least one taxed (W-2) income to estimate taxes, take-home pay, and how much you have left each month.",
      where: "Budget tab → 1. Incomes → bottom row",
      steps: [
        'Type a short name like "Main Salary" in the first box.',
        'Leave Role as "primary" and Status as "taxed (W-2)" for a regular paycheck.',
        'Enter your yearly salary before taxes (e.g. 65000) and click Add.',
      ],
      actions: [
        {
          label: "Go to Budget → Incomes",
          href: "/budget#incomes",
          sectionId: "incomes",
          focusTestId: "new-income-label",
          primary: true,
        },
      ],
    },
    expenses: {
      tone: "needed",
      badge: "Required",
      title: "Add your expenses",
      why: "Expenses tell BudgetKit what leaves your account each month so it can calculate your remaining cash and spending breakdown.",
      where: "Budget tab → 2. Expenses (or Import tab for statements)",
      steps: [
        'Fastest way: open the Import tab and drag-and-drop (or choose) PDF, Excel, or CSV bank statements.',
        'Manual way: go to Budget → 2. Expenses, type a bill name (e.g. "Rent"), pick how often it repeats, enter the dollar amount, and click Add.',
      ],
      actions: [
        {
          label: "Go to Budget → Expenses",
          href: "/budget#expenses",
          sectionId: "expenses",
          focusTestId: "new-expense-label",
          primary: true,
        },
        {
          label: "Go to Import statements",
          href: "/library",
        },
      ],
    },
    savings: {
      tone: "recommended",
      badge: "Recommended",
      title: "Add savings & retirement accounts",
      why: "Tracking savings, 401k, Roth IRA, or HSA accounts powers your net worth total, retirement projection, and employer match math.",
      where: "Budget tab → 4. Savings & investments → bottom row",
      steps: [
        'Type an account name (e.g. "Emergency HYSA" or "Work 401k").',
        "Pick the account type and enter your current balance (optional if starting at $0).",
        "Enter your monthly contribution (or % of salary for a 401k) and click Add.",
      ],
      actions: [
        {
          label: "Go to Budget → Savings",
          href: "/budget#savings",
          sectionId: "savings",
          focusTestId: "new-savings-label",
          primary: true,
        },
      ],
    },
    retirement: {
      tone: "needed",
      badge: "Required to project",
      title: "Fill in retirement projection",
      why: "These five numbers are required to draw your year-by-year retirement growth chart.",
      where: "Planning tab → 3. Retirement projection",
      steps: [
        "Enter your Current age and target Retire at age (e.g. 30 and 65).",
        "Enter your starting Initial balance (use $0 if starting fresh).",
        "Enter Annual growth (%) (e.g. 7 for 7%) and Roth share (%) (e.g. 50 for half Roth / half Traditional), then click Save & project.",
        "Tip: yearly contributions pull automatically from 401k / Roth IRA / HSA accounts on Budget → Savings.",
      ],
      actions: [
        {
          label: "Jump to retirement boxes",
          href: "/planning#retirement",
          sectionId: "retirement",
          focusTestId: "ret-current-age",
          primary: true,
        },
        {
          label: "Go to Budget → Savings",
          href: "/budget#savings",
          sectionId: "savings",
          focusTestId: "new-savings-label",
        },
      ],
    },
    sensitivity: {
      tone: "recommended",
      badge: "Recommended",
      title: "Set salary sensitivity ranges",
      why: "The 5×5 sensitivity grid shows whether you'd have a monthly surplus or shortfall across different salary levels.",
      where: "Planning tab → 2. Sensitivity grid",
      steps: [
        "Enter a low and high annual salary for Primary (e.g. $50,000 and $200,000).",
        "For a single-income household, enter $0 for both Spouse low and Spouse high.",
        "Click Recalculate to draw the color-coded table.",
      ],
      actions: [
        {
          label: "Jump to salary ranges",
          href: "/planning#sensitivity",
          sectionId: "sensitivity",
          focusTestId: "sens-primary-low",
          primary: true,
        },
        {
          label: "Go to Budget",
          href: "/budget#incomes",
          sectionId: "incomes",
          focusTestId: "new-income-label",
        },
      ],
    },
    benefits: {
      tone: "recommended",
      badge: "Optional / Recommended",
      title: "Add pay-package benefits",
      why: "Bonuses, health premiums, stipends, and employer stock into a 401k fine-tune your take-home pay and side-by-side job offer comparisons.",
      where: "Planning tab → 1. Scenarios, side-by-side",
      steps: [
        "Click any yellow box in the Pay package rows to type an amount.",
        "Leave any box blank (or enter 0) if it does not apply to you.",
        "Press Enter or click outside the box to save — taxes and take-home update automatically.",
      ],
      actions: [
        {
          label: "Jump to benefit boxes",
          href: "/planning#pay-package",
          sectionId: "pay-package",
          focusTestId: "benefit-bonus-1",
          primary: true,
        },
        {
          label: "Go to Budget → Incomes",
          href: "/budget#incomes",
          sectionId: "incomes",
          focusTestId: "new-income-label",
        },
      ],
    },
    categories: {
      tone: "recommended",
      badge: "Recommended",
      title: "Categorize expenses & date one-time spends",
      why: "Categories power the Dashboard donut and Trends chart. One-time expenses also need a spend date so Trends places them in the right month.",
      where: "Budget tab → 2. Expenses",
      steps: [
        "Click any yellow category dropdown on an expense row to pick a category.",
        "For one-time expenses, click the yellow date box to set when you spent it.",
      ],
      actions: [
        {
          label: "Go to Budget → Expenses",
          href: "/budget#expenses",
          sectionId: "expenses",
          primary: true,
        },
      ],
    },
  };

  interface Props {
    guideId: string;
    onclose: () => void;
  }
  const { guideId, onclose }: Props = $props();

  const guide = $derived<GuideDef>(
    GUIDES[guideId as FieldGuideId] ?? GUIDES.incomes,
  );

  function focusTarget(sectionId?: string, focusTestId?: string): void {
    if (sectionId) {
      const sec = document.getElementById(sectionId);
      if (sec) {
        sec.scrollIntoView({ behavior: "smooth", block: "start" });
        sec.classList.remove("bk-section-flash");
        // Force reflow so repeating the jump replays the pulse animation.
        void sec.offsetWidth;
        sec.classList.add("bk-section-flash");
      }
    }
    if (focusTestId) {
      const el =
        (document.querySelector(`[data-testid="${focusTestId}"]`) as HTMLElement | null) ??
        (sectionId
          ? (document.querySelector(`#${sectionId} input`) as HTMLElement | null)
          : null);
      if (el) el.focus({ preventScroll: true });
    }
  }

  async function go(action: GuideAction): Promise<void> {
    onclose();
    const targetPath = action.href.split("#")[0] ?? "/";
    if (window.location.pathname !== targetPath) {
      await goto(action.href);
      // Give the target page a tick to load workspace data before scrolling/focusing.
      setTimeout(() => focusTarget(action.sectionId, action.focusTestId), 260);
    } else {
      setTimeout(() => focusTarget(action.sectionId, action.focusTestId), 60);
    }
  }
</script>

<Overlay onclose={onclose}>
  <div
    class="bk-modal"
    data-testid="field-guide-modal"
    data-guide={guideId}
    style="width: min(490px, 95vw)"
  >
    <div class="bk-modal-hd">
      <div style="display: flex; align-items: center; gap: 10px; min-width: 0">
        <span class={guide.tone === "needed" ? "bk-tag-needed" : "bk-tag-recommended"} style="margin-left: 0">
          {guide.badge}
        </span>
        <h2 class="bk-h2" style="margin: 0">{guide.title}</h2>
      </div>
      <button type="button" class="bk-iconbtn" style="margin-left: auto" aria-label="Close guide" onclick={onclose}>
        <Icon name="close" size={14} />
      </button>
    </div>

    <div class="bk-modal-body" style="display: flex; flex-direction: column; gap: 14px">
      <p class="bk-text" style="margin: 0; font-size: calc(13.5px * var(--font-scale, 1)); line-height: 1.55">
        {guide.why}
      </p>

      <div
        class="bk-guide-where"
        data-tone={guide.tone}
      >
        <span class="bk-eyebrow" style="display: block; margin-bottom: 3px">Where to fill this in</span>
        <strong style="font-size: calc(13.5px * var(--font-scale, 1))">{guide.where}</strong>
      </div>

      <div>
        <span class="bk-eyebrow" style="display: block; margin-bottom: 6px">Quick steps</span>
        <ol class="bk-guide-steps">
          {#each guide.steps as step (step)}
            <li>{step}</li>
          {/each}
        </ol>
      </div>
    </div>

    <div class="bk-modal-ft" style="flex-wrap: wrap; gap: 8px">
      <button type="button" class="bk-btn bk-btn-ghost" onclick={onclose}>Close</button>
      {#each guide.actions as action (action.label)}
        <button
          type="button"
          class={action.primary ? "bk-btn bk-btn-primary" : "bk-btn"}
          data-testid={action.primary ? "field-guide-primary-action" : "field-guide-secondary-action"}
          onclick={() => void go(action)}
        >
          {action.label}
        </button>
      {/each}
    </div>
  </div>
</Overlay>
