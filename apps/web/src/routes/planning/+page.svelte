<script lang="ts">
  import {
    api,
    resolveContributionSplit,
    type BenefitsSettings,
    type Income,
    type SavingsItem,
    type RetirementProjection,
    type SensitivityGrid,
    type SensitivitySettings,
    type TakeHome,
    type Workspace,
  } from "$lib/api.js";
  import { workspaceState, refreshWorkspaces } from "$lib/workspace.svelte.js";
  import {
    formatDollars,
    formatDollarsWhole,
    monthlyExpenseTotal,
    parseDollars,
  } from "$lib/helpers.js";
  import { round2 } from "@budgetkit/core/money";
  import { setModal } from "$lib/appShellState.svelte.js";

  import PageHead from "$lib/components/PageHead.svelte";
  import EdSection from "$lib/components/EdSection.svelte";
  import PullQuote from "$lib/components/PullQuote.svelte";
  import Chip from "$lib/components/Chip.svelte";
  import Icon from "$lib/components/Icon.svelte";
  import HelpDot from "$lib/components/HelpDot.svelte";
  import FootnoteRef from "$lib/components/FootnoteRef.svelte";

  function openFootnote(topic: string) {
    setModal(`help-${topic}`);
  }

  // Stable footnote numbering — each topic always gets the same [N] on this
  // page, in order of first appearance. Click any bracketed numeral for the
  // exact formula + leaf-level source.
  const FN_ORDER = [
    "gross-taxed-annual",
    "taxes-total",
    "federal-tax",
    "ca-tax",
    "fica",
    "annual-bonus",
    "stock-401k",
    "health-premium",
    "stipends",
    "retirement-contribs",
    "monthly-take-home",
    "monthly-expenses",
    "monthly-remaining",
    "delta-vs-base",
    "effective-rate",
    "cash-flow",
    "package-value",
    "compounded-30",
    "sensitivity",
    "roth-split",
    "retirement-annual",
    "retirement-pretax",
    "retirement-aftertax",
  ];
  const FN = Object.fromEntries(FN_ORDER.map((t, i) => [t, i + 1])) as Record<string, number>;

  const ws = workspaceState();

  // Workspaces to compare side-by-side; pre-select all.
  let selected = $state<Set<number>>(new Set());

  /** Annual retirement contributions pulled from the workspace's savings rows. */
  interface Contribs {
    traditional401k: number;
    roth401k: number;
    rothIra: number;
    hsa: number;
    employerMatch: number;
    /** Employer stock into the 401k (benefits input, not a savings row). */
    stock401k: number;
  }
  const NO_CONTRIBS: Contribs = { traditional401k: 0, roth401k: 0, rothIra: 0, hsa: 0, employerMatch: 0, stock401k: 0 };

  interface PerWs {
    takeHome: TakeHome | null;
    monthlyExp: number;
    remaining: number;
    contribs: Contribs;
    /** Annual: gross (incl. taxable stipends + bonus) + non-taxable stipends +
     *  employer match + 401k stock − health premium. Null without a take-home. */
    packageValue: number | null;
    /** Annual: (take-home − expenses) × 12 − from-cash savings (Roth IRA,
     *  brokerage, HYSA). Null without a take-home. */
    cashFlow: number | null;
    error: string | null;
  }

  // Federal / CA / FICA / SDI rows fold into one "Taxes" total by default,
  // and the per-account retirement lines into one "Total" row.
  let taxesOpen = $state(false);
  let contribsOpen = $state(false);

  // Bound text of the per-workspace benefit inputs (dollar strings), kept
  // apart from perWs so a refresh never overwrites what the user is typing in
  // another column.
  interface BenefitInputs { health: string; taxable: string; nontax: string; bonus: string; stock: string }
  let benefitInputs = $state<Record<number, BenefitInputs>>({});
  let benefitErrors = $state<Record<number, string | null>>({});

  /** Sum each account type's employee contribution and every row's employer
   *  match (annual). %-of-salary resolves against the OWNING filer's taxed
   *  salary — the same base compute_take_home and compute_retirement use
   *  (stipends excluded). */
  function sumContribs(savings: SavingsItem[], incomes: Income[], stock401k: number): Contribs {
    const taxedGross = (role: "primary" | "spouse") =>
      incomes
        .filter((i) => i.filingRole === role && i.taxStatus === "taxed")
        .reduce((sum, i) => sum + i.grossAnnualDollars, 0);
    const base = { primary: taxedGross("primary"), spouse: taxedGross("spouse") };
    const c = { ...NO_CONTRIBS };
    for (const row of savings) {
      const { employeeMonthly, employerMonthly } = resolveContributionSplit(row, base[row.filingRole]);
      const employeeAnnual = employeeMonthly * 12;
      if (row.accountType === "traditional_401k") c.traditional401k += employeeAnnual;
      else if (row.accountType === "roth_401k") c.roth401k += employeeAnnual;
      else if (row.accountType === "roth_ira") c.rothIra += employeeAnnual;
      else if (row.accountType === "hsa") c.hsa += employeeAnnual;
      c.employerMatch += employerMonthly * 12;
    }
    return {
      traditional401k: round2(c.traditional401k),
      roth401k: round2(c.roth401k),
      rothIra: round2(c.rothIra),
      hsa: round2(c.hsa),
      employerMatch: round2(c.employerMatch),
      stock401k: round2(stock401k),
    };
  }

  function toInputs(b: BenefitsSettings | null): BenefitInputs {
    if (!b) {
      return { health: "", taxable: "", nontax: "", bonus: "", stock: "" };
    }
    return {
      health: formatDollars(b.healthPremiumMonthlyDollars),
      taxable: formatDollars(b.taxableStipendsAnnualDollars),
      nontax: formatDollars(b.nontaxableStipendsAnnualDollars),
      bonus: formatDollars(b.annualBonusDollars),
      stock: formatDollars(b.annualStock401kDollars),
    };
  }
  function parseOptionalDollars(raw: string): number | null {
    return raw.trim() === "" ? 0 : parseDollars(raw);
  }
  // Per-workspace slice. Mutating one key only re-renders that row in the
  // comparison table; rows for other workspaces stay mounted as-is.
  let perWs = $state<Record<number, PerWs>>({});

  // Sensitivity grid inputs start empty (no pre-filled dollar assumptions).
  // Placeholders show example formats; empty fields highlight yellow.
  const SENS_PLACEHOLDERS = {
    primaryLow: "e.g. $50,000",
    primaryHigh: "e.g. $200,000",
    spouseLow: "e.g. $0",
    spouseHigh: "e.g. $100,000",
  } as const;
  let sensitivityPrimaryLow = $state<string>("");
  let sensitivityPrimaryHigh = $state<string>("");
  let sensitivitySpouseLow = $state<string>("");
  let sensitivitySpouseHigh = $state<string>("");
  let sensitivity = $state<SensitivityGrid | null>(null);
  let sensitivityError = $state<string | null>(null);
  let sensitivityBusy = $state(false);

  // Workspace-switch race guard. Each time the active workspace changes we
  // bump this counter and snapshot it locally inside the async load; a slow
  // load for workspace A that resolves AFTER the user switched to B sees a
  // stale generation and bails before mutating any shared state — so B's
  // freshly-loaded grid/projection can't be clobbered by A's late response.
  let wsGen = 0;

  // Retirement projection state — starts empty until the user saves values.
  let retirementAge = $state("");
  let retireAtAge = $state("");
  let retirementInitial = $state("");
  let retirementGrowth = $state("");
  let retirementRothSplit = $state("");
  let retirementProjection = $state<RetirementProjection | null>(null);
  let retirementError = $state<string | null>(null);
  let retirementBusy = $state(false);

  const hasRetirementGaps = $derived(
    !retirementAge.trim() ||
      !retireAtAge.trim() ||
      !retirementInitial.trim() ||
      !retirementGrowth.trim() ||
      !retirementRothSplit.trim(),
  );
  const hasSensitivityGaps = $derived(
    !sensitivityPrimaryLow.trim() ||
      !sensitivityPrimaryHigh.trim() ||
      !sensitivitySpouseLow.trim() ||
      !sensitivitySpouseHigh.trim(),
  );

  $effect(() => {
    if (ws.list.length > 0 && selected.size === 0) {
      selected = new Set(ws.list.map((w) => w.id));
      void reloadAll();
    }
  });

  $effect(() => {
    // Re-run whenever the active workspace changes. Bump the generation FIRST
    // so any in-flight load for the previous workspace is invalidated, then
    // kick off the guarded load for the new one.
    const id = ws.activeId;
    if (id !== null) {
      const gen = ++wsGen;
      void loadActiveWorkspace(id, gen);
    }
  });

  // Per-workspace load orchestration (race-guarded). Restores BOTH the
  // retirement form + sensitivity ranges from the DB, then auto-runs each
  // result so the page shows last session's figures without a click:
  //   - retirement auto-runs only if a retirement_settings row exists
  //     (runRetirement swallows the "no settings" case to a blank state).
  //   - sensitivity auto-runs only if a sensitivity_settings row exists; with
  //     no saved row the grid stays blank until the user presses Recalculate.
  // `gen` is the wsGen snapshot at dispatch; every async step re-checks it and
  // bails the moment a newer workspace load has superseded this one.
  async function loadActiveWorkspace(id: number, gen: number): Promise<void> {
    const hadRetirement = await loadRetirementForm(id, gen);
    if (gen !== wsGen) return;
    const hadSensitivity = await loadSensitivityForm(id, gen);
    if (gen !== wsGen) return;
    if (hadRetirement) void runRetirement(id, gen);
    // Only auto-compute the grid when the user has saved sensitivity ranges;
    // otherwise leave the inputs empty and highlighted yellow.
    if (hadSensitivity) void runSensitivityCompute(id, gen);
  }

  // firstLoadDone gates the initial-mount skeleton ONLY. After the very first
  // population of perWs, every subsequent refresh leaves the existing
  // comparison rows in place — only the affected workspace's row mutates.
  let firstLoadDone = $state(false);

  // Per-workspace refresher. Updates ONLY the slice for `id` in `perWs` so
  // Svelte's diff swaps just that one row in the comparison table; rows for
  // other workspaces stay rendered the whole time.
  async function refreshWorkspaceRow(id: number): Promise<void> {
    try {
      const [incs, exps, savings, benefits] = await Promise.all([
        api.listIncomes(id),
        api.listExpenses(id),
        api.listSavings(id),
        api.getBenefitsSettings(id),
      ]);
      const expMonthly = monthlyExpenseTotal(exps);
      let t: TakeHome | null = null;
      if (incs.some((i) => i.taxStatus === "taxed")) {
        t = await api.computeTakeHome(id);
      }
      const contribs = sumContribs(savings, incs, benefits?.annualStock401kDollars ?? 0);
      if (!benefitInputs[id]) benefitInputs = { ...benefitInputs, [id]: toInputs(benefits) };
      perWs = {
        ...perWs,
        [id]: {
          takeHome: t,
          monthlyExp: expMonthly,
          remaining: t ? round2(t.monthlyTakeHomeDollars - expMonthly) : 0,
          contribs,
          packageValue: t
            ? round2(
                t.grossCombinedDollars +
                  t.nontaxableStipendsDollars +
                  contribs.employerMatch +
                  contribs.stock401k -
                  t.healthPremiumDollars,
              )
            : null,
          cashFlow: t
            ? round2(12 * (t.monthlyTakeHomeDollars - expMonthly) - t.fromCashContribDollars)
            : null,
          error: null,
        },
      };
    } catch (e) {
      perWs = {
        ...perWs,
        [id]: {
          takeHome: null,
          monthlyExp: 0,
          remaining: 0,
          contribs: NO_CONTRIBS,
          packageValue: null,
          cashFlow: null,
          error: (e as Error).message,
        },
      };
    }
  }

  // Persist one workspace's benefit inputs (on change / Enter), then refresh
  // just that column. The active workspace's sensitivity grid uses the same
  // benefits, so it re-runs too.
  async function saveBenefits(id: number): Promise<void> {
    const inp = benefitInputs[id];
    if (!inp) return;
    const health = parseOptionalDollars(inp.health);
    const taxable = parseOptionalDollars(inp.taxable);
    const nontax = parseOptionalDollars(inp.nontax);
    const bonus = parseOptionalDollars(inp.bonus);
    const stock = parseOptionalDollars(inp.stock);
    const amounts = [health, taxable, nontax, bonus, stock];
    if (health === null || taxable === null || nontax === null || bonus === null || stock === null || amounts.some((v) => (v ?? 0) < 0)) {
      benefitErrors = { ...benefitErrors, [id]: "Enter dollar amounts of $0 or more." };
      return;
    }
    benefitErrors = { ...benefitErrors, [id]: null };
    try {
      await api.setBenefitsSettings({
        workspaceId: id,
        healthPremiumMonthlyDollars: health,
        taxableStipendsAnnualDollars: taxable,
        nontaxableStipendsAnnualDollars: nontax,
        annualBonusDollars: bonus,
        annualStock401kDollars: stock,
      });
      benefitInputs = {
        ...benefitInputs,
        [id]: {
          health: formatDollars(health),
          taxable: formatDollars(taxable),
          nontax: formatDollars(nontax),
          bonus: formatDollars(bonus),
          stock: formatDollars(stock),
        },
      };
      await refreshWorkspaceRow(id);
      if (id === ws.activeId && !hasSensitivityGaps) void runSensitivityCompute(id, wsGen);
    } catch (e) {
      benefitErrors = { ...benefitErrors, [id]: (e as Error).message };
    }
  }

  // Initial-mount fan-out: refresh every selected workspace in parallel. No
  // global busy flag — each row's promise resolves independently and Svelte
  // swaps each row as its data lands.
  async function reloadAll(): Promise<void> {
    await Promise.all(Array.from(selected).map((id) => refreshWorkspaceRow(id)));
    if (!firstLoadDone) firstLoadDone = true;
  }

  function toggle(id: number): void {
    const next = new Set(selected);
    if (next.has(id)) {
      // De-select: drop the row entirely so the table re-flows without that
      // column. No fetch needed.
      next.delete(id);
      selected = next;
      const { [id]: _removed, ...rest } = perWs;
      perWs = rest;
    } else {
      // Select: add the workspace and fetch JUST its row. The other rows are
      // untouched in perWs, so they don't re-render.
      next.add(id);
      selected = next;
      void refreshWorkspaceRow(id);
    }
  }

  function wsName(id: number): string {
    return ws.list.find((w) => w.id === id)?.name ?? `#${id}`;
  }
  function wsKind(id: number): Workspace["kind"] | undefined {
    return ws.list.find((w) => w.id === id)?.kind;
  }

  // Compare rows with Δ-vs-Current.
  interface CompareRow extends PerWs {
    ws: Workspace;
    isBase: boolean;
    deltaRemaining: number;
    deltaPackage: number | null;
    deltaCashFlow: number | null;
  }
  const compareRows = $derived<CompareRow[]>(((): CompareRow[] => {
    const ids = [...selected];
    const rows: CompareRow[] = [];
    for (const id of ids) {
      const w = ws.list.find((x) => x.id === id);
      const p = perWs[id];
      if (!w || !p) continue;
      rows.push({ ws: w, ...p, isBase: false, deltaRemaining: 0, deltaPackage: null, deltaCashFlow: null });
    }
    const base = rows.find((r) => r.ws.kind === "current") ?? rows[0];
    return rows.map((r) => ({
      ...r,
      isBase: r === base,
      deltaRemaining: base ? round2(r.remaining - base.remaining) : 0,
      deltaPackage:
        base && r.packageValue !== null && base.packageValue !== null
          ? round2(r.packageValue - base.packageValue)
          : null,
      deltaCashFlow:
        base && r.cashFlow !== null && base.cashFlow !== null
          ? round2(r.cashFlow - base.cashFlow)
          : null,
    }));
  })());

  // Hide the HSA row unless some compared workspace actually contributes.
  const showHsa = $derived(compareRows.some((r) => r.contribs.hsa > 0));
  function contribTotal(c: Contribs): number {
    return round2(c.traditional401k + c.roth401k + c.rothIra + c.hsa + c.employerMatch + c.stock401k);
  }
  const anyContribs = $derived(
    compareRows.some((r) => Object.values(r.contribs).some((v) => v > 0)),
  );
  const hasBenefitGaps = $derived(
    compareRows.some((r) => {
      const inp = benefitInputs[r.ws.id];
      return inp && (!inp.bonus.trim() || !inp.stock.trim() || !inp.health.trim() || !inp.taxable.trim() || !inp.nontax.trim());
    }),
  );


  // Restore the retirement form from the DB. Returns true if a saved row
  // existed (so the caller knows to auto-run the projection). `gen` is the
  // wsGen snapshot; if a newer load supersedes this one mid-flight we bail
  // without touching the form fields.
  async function loadRetirementForm(id: number, gen: number): Promise<boolean> {
    try {
      const rs = await api.getRetirementSettings(id);
      if (gen !== wsGen) return false;
      if (rs) {
        retirementAge = String(rs.currentAge);
        retireAtAge = String(rs.retirementAge);
        retirementInitial = formatDollars(rs.initialBalanceDollars);
        retirementGrowth = String(round2(rs.growthRate * 100));
        retirementRothSplit = String(round2(rs.rothSplitPct * 100));
        return true;
      }
      retirementAge = ""; retireAtAge = ""; retirementInitial = "";
      retirementGrowth = ""; retirementRothSplit = "";
      retirementProjection = null;
      return false;
    } catch {
      if (gen !== wsGen) return false;
      retirementAge = ""; retireAtAge = ""; retirementInitial = "";
      retirementGrowth = ""; retirementRothSplit = "";
      retirementProjection = null;
      return false;
    }
  }

  // Restore the sensitivity-grid ranges from the DB. Returns true if a saved
  // row existed (so the caller auto-runs the grid). With no saved row the
  // inputs fall back to SENS_DEFAULTS and the grid stays blank until the user
  // presses Recalculate. Race-guarded via `gen` like loadRetirementForm.
  async function loadSensitivityForm(id: number, gen: number): Promise<boolean> {
    let ss: SensitivitySettings | null = null;
    try {
      ss = await api.getSensitivitySettings(id);
    } catch {
      ss = null;
    }
    if (gen !== wsGen) return false;
    if (ss) {
      sensitivityPrimaryLow = formatDollars(ss.primaryLowDollars);
      sensitivityPrimaryHigh = formatDollars(ss.primaryHighDollars);
      sensitivitySpouseLow = formatDollars(ss.spouseLowDollars);
      sensitivitySpouseHigh = formatDollars(ss.spouseHighDollars);
      return true;
    }
    sensitivityPrimaryLow = "";
    sensitivityPrimaryHigh = "";
    sensitivitySpouseLow = "";
    sensitivitySpouseHigh = "";
    sensitivity = null;
    return false;
  }

  // Parse + validate the four range inputs. Returns the cents tuple or null
  // (setting sensitivityError) on bad input. Shared by the compute-only and
  // persist-then-compute paths.
  function parseSensitivityRanges():
    | { pLo: number; pHi: number; sLo: number; sHi: number }
    | null {
    const pLo = parseDollars(sensitivityPrimaryLow);
    const pHi = parseDollars(sensitivityPrimaryHigh);
    const sLo = parseDollars(sensitivitySpouseLow);
    const sHi = parseDollars(sensitivitySpouseHigh);
    if (pLo === null || pHi === null || sLo === null || sHi === null) {
      sensitivityError = "Enter valid dollar amounts for all four ranges.";
      return null;
    }
    if (pLo >= pHi || sLo > sHi) {
      sensitivityError = "Range low must be < high.";
      return null;
    }
    return { pLo, pHi, sLo, sHi };
  }

  // Compute the grid for `id` WITHOUT persisting the ranges. Used by the
  // auto-run-on-load path (the ranges were just restored from the DB, so
  // re-persisting them would be redundant). Race-guarded via `gen`.
  async function runSensitivityCompute(id: number, gen: number): Promise<void> {
    const r = parseSensitivityRanges();
    if (!r) return;
    sensitivityError = null;
    sensitivityBusy = true;
    try {
      const grid = await api.computeSensitivity({
        workspaceId: id,
        primaryRangeDollars: [r.pLo, r.pHi],
        spouseRangeDollars: [r.sLo, r.sHi],
      });
      if (gen !== wsGen) return;
      sensitivity = grid;
    } catch (e) {
      if (gen !== wsGen) return;
      sensitivityError = (e as Error).message;
      sensitivity = null;
    } finally {
      if (gen === wsGen) sensitivityBusy = false;
    }
  }

  // User-initiated run (the Recalculate button). PERSISTS the ranges to the
  // DB first — analogous to saveAndRunRetirement — so a reload/navigate
  // restores them, THEN computes the grid. Uses the current wsGen so a
  // mid-run workspace switch can't clobber the new workspace's state.
  async function runSensitivity(): Promise<void> {
    const id = ws.activeId;
    if (id === null) return;
    const r = parseSensitivityRanges();
    if (!r) return;
    const gen = wsGen;
    sensitivityError = null;
    sensitivityBusy = true;
    try {
      await api.setSensitivitySettings({
        workspaceId: id,
        primaryLowDollars: r.pLo,
        primaryHighDollars: r.pHi,
        spouseLowDollars: r.sLo,
        spouseHighDollars: r.sHi,
      });
      const grid = await api.computeSensitivity({
        workspaceId: id,
        primaryRangeDollars: [r.pLo, r.pHi],
        spouseRangeDollars: [r.sLo, r.sHi],
      });
      if (gen !== wsGen) return;
      sensitivity = grid;
    } catch (e) {
      if (gen !== wsGen) return;
      sensitivityError = (e as Error).message;
      sensitivity = null;
    } finally {
      if (gen === wsGen) sensitivityBusy = false;
    }
  }

  async function saveAndRunRetirement(): Promise<void> {
    const id = ws.activeId;
    if (id === null) return;
    const cur = Number.parseInt(retirementAge, 10);
    const ret = Number.parseInt(retireAtAge, 10);
    const initDollars = parseDollars(retirementInitial);
    const growthPct = Number.parseFloat(retirementGrowth.replace(/%/g, "").trim());
    const rothPct = Number.parseFloat(retirementRothSplit.replace(/%/g, "").trim());
    if (
      !Number.isFinite(cur) ||
      !Number.isFinite(ret) ||
      initDollars === null ||
      !Number.isFinite(growthPct) ||
      !Number.isFinite(rothPct)
    ) {
      retirementError = "Fill in all five required fields with valid numbers."; return;
    }
    if (growthPct < 0 || growthPct > 50) { retirementError = "Annual growth (%) must be between 0 and 50."; return; }
    if (ret <= cur) { retirementError = "Retirement age must be > current age."; return; }
    if (rothPct < 0 || rothPct > 100) { retirementError = "Roth share (%) must be between 0 and 100."; return; }
    const growth = growthPct / 100;
    const rothSplit = rothPct / 100;
    const gen = wsGen;
    retirementError = null;
    retirementBusy = true;
    try {
      await api.setRetirementSettings({
        workspaceId: id,
        currentAge: cur,
        retirementAge: ret,
        initialBalanceDollars: initDollars,
        growthRate: growth,
        rothSplitPct: rothSplit,
      });
      await runRetirement(id, gen);
    } catch (e) {
      if (gen === wsGen) retirementError = (e as Error).message;
    } finally {
      if (gen === wsGen) retirementBusy = false;
    }
  }

  // Compute + render the projection for `id`. Race-guarded via `gen`. The
  // "No retirement_settings" case is folded into a blank state (not an error)
  // so a workspace that never set retirement inputs shows the empty prompt.
  async function runRetirement(id: number, gen: number): Promise<void> {
    try {
      const proj = await api.computeRetirement(id);
      if (gen !== wsGen) return;
      retirementProjection = proj;
      retirementError = null;
    } catch (e) {
      if (gen !== wsGen) return;
      const msg = (e as Error).message;
      if (msg.includes("No retirement_settings")) {
        retirementProjection = null;
        retirementError = null;
      } else {
        retirementError = msg;
        retirementProjection = null;
      }
    }
  }

  // Color a sensitivity cell based on monthly-remaining sign and magnitude.
  function cellColor(cents: number, max: number): string {
    if (cents < 0) {
      const intensity = Math.min(1, Math.abs(cents) / Math.max(1, max));
      return `color-mix(in oklab, var(--negative) ${20 + intensity * 60}%, var(--surface))`;
    }
    const intensity = Math.min(1, cents / Math.max(1, max));
    return `color-mix(in oklab, var(--positive) ${10 + intensity * 50}%, var(--surface))`;
  }

  // Build SVG line-chart paths from year snapshots.
  const W = 720;
  const H = 260;
  function buildChart(p: RetirementProjection) {
    const yMax = Math.max(...p.years.map((y) => y.totalDollars), 1);
    const nYears = p.years.length;
    const stepX = nYears > 1 ? W / (nYears - 1) : 0;
    const toX = (i: number) => i * stepX;
    const toY = (cents: number) => H - (cents / yMax) * (H - 30) - 14;
    return {
      yMax,
      toX,
      toY,
      trad: p.years.map((y, i) => `${toX(i)},${toY(y.traditionalDollars)}`).join(" "),
      roth: p.years.map((y, i) => `${toX(i)},${toY(y.rothDollars)}`).join(" "),
      total: p.years.map((y, i) => `${toX(i)},${toY(y.totalDollars)}`).join(" "),
      areaPath: `M0,${H} ${p.years.map((y, i) => `L${toX(i)},${toY(y.totalDollars)}`).join(" ")} L${W},${H} Z`,
      annIdx: Math.floor(p.years.length / 2),
    };
  }
</script>

<article class="ed-article">
  <PageHead
    section="Section IV"
    kicker="The Field Guide"
    title="What if"
    rightLabel="Planning"
    byline="Scenarios, sensitivities, and a year-by-year retirement projection. Every figure recomputes live as you edit the underlying budget."
  />

  <p class="ed-lede">
    <em>Scenarios are sandboxes</em> — clones of <strong>Current</strong> where you can model a move, a raise, or a new fixed cost without disturbing the original ledger. Toggle any to include or exclude it from the comparison below.
  </p>

  {#if hasRetirementGaps || hasSensitivityGaps || hasBenefitGaps}
    <div class="bk-field-legend" data-testid="planning-field-legend" role="note">
      <span class="bk-legend-item"><span class="bk-legend-swatch needed"></span><strong>Red</strong> = required to calculate</span>
      <span class="bk-legend-item"><span class="bk-legend-swatch recommended"></span><strong>Yellow</strong> = recommended / optional</span>
      <span class="bk-text-3" style="margin-left: auto">Click any <code class="bk-mono">req</code> / <code class="bk-mono">rec</code> tag or empty box for help.</span>
    </div>
  {/if}

  <EdSection
    id="pay-package"
    num={1}
    title="Scenarios, side-by-side"
    deck="Compare job offers: each scenario column takes its own bonus, 401k stock, health premium and stipends, pulls 401k / Roth / IRA contributions and employer match from that workspace's savings accounts, and runs the full tax math. Δ rows compare against the base workspace (Current)."
  >
    <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 18px" data-testid="ws-toggles">
      {#each ws.list as w (w.id)}
        <Chip
          on={selected.has(w.id)}
          onclick={() => toggle(w.id)}
          ariaLabel={`Toggle ${w.name}`}
        >
          <span class="bk-ws-dot" style:background={w.kind === "current" ? "var(--accent)" : "var(--info)"}></span>
          <span data-testid={`ws-toggle-${w.id}`}>{w.name}</span>
          <span class="bk-text-3" style="margin-left: 4px">· {w.kind}</span>
        </Chip>
      {/each}
      <button class="bk-btn bk-btn-sm" onclick={() => setModal("new-scenario")}>
        <Icon name="plus" size={12} /> New scenario
      </button>
    </div>

    {#if !firstLoadDone}
      <p class="bk-text">Loading workspaces…</p>
    {:else if compareRows.length === 0}
      <p class="bk-text">Select at least one workspace.</p>
    {:else}
      <table class="bk-table" data-testid="comparison-table">
        <thead>
          <tr>
            <th>Metric</th>
            {#each compareRows as r (r.ws.id)}
              <th class="bk-cell-num" data-testid={`ws-header-${r.ws.id}`}>
                {r.ws.name}{#if r.isBase}<span
                  style="margin-left: 6px; font-style: italic; color: var(--text-3); font-weight: 400"
                  title="The 'Current' workspace — every scenario row's Δ vs base is measured against this column."
                >(base = Current)</span>{/if}
              </th>
            {/each}
          </tr>
        </thead>
        <tbody>
          <tr class="pl-group">
            <td colspan={compareRows.length + 1}>
              Pay package — edit per scenario
              {#if hasBenefitGaps}
                <button type="button" class="bk-tag-recommended bk-tag-btn" onclick={() => setModal("guide-benefits")}>rec · help</button>
              {/if}
            </td>
          </tr>
          <tr>
            <td style="color: var(--text-2)">
              Annual bonus <span class="bk-text-3">/yr</span><FootnoteRef topic="annual-bonus" n={FN["annual-bonus"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num">
                {#if benefitInputs[r.ws.id]}
                  <input
                    class="bk-input pl-money-input"
                    class:bk-recommended={!benefitInputs[r.ws.id].bonus.trim()}
                    placeholder="0"
                    aria-label={`Annual bonus, ${r.ws.name}`}
                    data-testid={`benefit-bonus-${r.ws.id}`}
                    bind:value={benefitInputs[r.ws.id].bonus}
                    onchange={() => saveBenefits(r.ws.id)}
                  />
                {/if}
              </td>
            {/each}
          </tr>
          <tr>
            <td style="color: var(--text-2)">
              Annual stock → 401k <span class="bk-text-3">/yr</span><FootnoteRef topic="stock-401k" n={FN["stock-401k"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num">
                {#if benefitInputs[r.ws.id]}
                  <input
                    class="bk-input pl-money-input"
                    class:bk-recommended={!benefitInputs[r.ws.id].stock.trim()}
                    placeholder="0"
                    aria-label={`Annual employer stock into 401k, ${r.ws.name}`}
                    data-testid={`benefit-stock-${r.ws.id}`}
                    bind:value={benefitInputs[r.ws.id].stock}
                    onchange={() => saveBenefits(r.ws.id)}
                  />
                {/if}
              </td>
            {/each}
          </tr>
          <tr>
            <td style="color: var(--text-2)">
              Health premium <span class="bk-text-3">/mo</span><FootnoteRef topic="health-premium" n={FN["health-premium"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num">
                {#if benefitInputs[r.ws.id]}
                  <input
                    class="bk-input pl-money-input"
                    class:bk-recommended={!benefitInputs[r.ws.id].health.trim()}
                    placeholder="0"
                    aria-label={`Health premium per month, ${r.ws.name}`}
                    data-testid={`benefit-health-${r.ws.id}`}
                    bind:value={benefitInputs[r.ws.id].health}
                    onchange={() => saveBenefits(r.ws.id)}
                  />
                {/if}
              </td>
            {/each}
          </tr>
          <tr>
            <td style="color: var(--text-2)">
              Taxable stipends <span class="bk-text-3">/yr</span><FootnoteRef topic="stipends" n={FN["stipends"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num">
                {#if benefitInputs[r.ws.id]}
                  <input
                    class="bk-input pl-money-input"
                    class:bk-recommended={!benefitInputs[r.ws.id].taxable.trim()}
                    placeholder="0"
                    aria-label={`Taxable stipends per year, ${r.ws.name}`}
                    data-testid={`benefit-taxable-${r.ws.id}`}
                    bind:value={benefitInputs[r.ws.id].taxable}
                    onchange={() => saveBenefits(r.ws.id)}
                  />
                {/if}
              </td>
            {/each}
          </tr>
          <tr>
            <td style="color: var(--text-2)">
              Non-taxable stipends <span class="bk-text-3">/yr</span>
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num">
                {#if benefitInputs[r.ws.id]}
                  <input
                    class="bk-input pl-money-input"
                    class:bk-recommended={!benefitInputs[r.ws.id].nontax.trim()}
                    placeholder="0"
                    aria-label={`Non-taxable stipends per year, ${r.ws.name}`}
                    data-testid={`benefit-nontax-${r.ws.id}`}
                    bind:value={benefitInputs[r.ws.id].nontax}
                    onchange={() => saveBenefits(r.ws.id)}
                  />
                {/if}
                {#if benefitErrors[r.ws.id]}
                  <div style="color: var(--negative); font-size: calc(12px * var(--font-scale, 1))" data-testid={`benefit-error-${r.ws.id}`}>{benefitErrors[r.ws.id]}</div>
                {/if}
              </td>
            {/each}
          </tr>

          <tr class="pl-group">
            <td colspan={compareRows.length + 1}>
              Retirement contributions <span class="bk-text-3">/yr, from each workspace's savings accounts</span><FootnoteRef topic="retirement-contribs" n={FN["retirement-contribs"]} onopen={openFootnote} />
            </td>
          </tr>
          {#if !anyContribs}
            <tr
              class="bk-guide-row recommended"
              role="button"
              tabindex="0"
              onclick={() => setModal("guide-savings")}
              onkeydown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setModal("guide-savings"); } }}
            >
              <td colspan={compareRows.length + 1} style="color: var(--warning); font-style: italic">
                No 401k / Roth / IRA accounts with contributions in these workspaces — add them on the Budget page (savings), per scenario.
                <span class="bk-guide-hint recommended" style="margin-left: 8px; font-style: normal">How to fill →</span>
              </td>
            </tr>
          {:else}
            <tr>
              <td style="color: var(--text-2)">
                <button
                  type="button"
                  class="pl-disclosure"
                  aria-expanded={contribsOpen}
                  data-testid="contribs-toggle"
                  onclick={() => (contribsOpen = !contribsOpen)}
                ><span class="pl-caret" class:pl-caret-open={contribsOpen}>▸</span> Total, incl. employer</button>
              </td>
              {#each compareRows as r (r.ws.id)}
                <td class="bk-cell-num" data-testid={`row-contrib-total-${r.ws.id}`}>
                  <span class="bk-num">{formatDollars(contribTotal(r.contribs))}</span>
                </td>
              {/each}
            </tr>
            {#if contribsOpen}
            {#each [
              { key: "traditional401k", label: "Traditional 401k" },
              { key: "roth401k", label: "Roth 401k" },
              { key: "rothIra", label: "Roth IRA" },
              ...(showHsa ? [{ key: "hsa", label: "HSA" }] : []),
              { key: "employerMatch", label: "Employer match" },
              { key: "stock401k", label: "Employer stock (401k)" },
            ] as line (line.key)}
              <tr class="pl-detail">
                <td style="color: var(--text-2)">{line.label}</td>
                {#each compareRows as r (r.ws.id)}
                  <td class="bk-cell-num" data-testid={`row-contrib-${line.key}-${r.ws.id}`}>
                    <span class="bk-num">{formatDollars(r.contribs[line.key as keyof Contribs])}</span>
                  </td>
                {/each}
              </tr>
            {/each}
            {/if}
          {/if}

          <tr class="pl-group"><td colspan={compareRows.length + 1}>Taxes &amp; cash flow</td></tr>
          <tr>
            <td style="color: var(--text-2)">
              Gross combined<FootnoteRef topic="gross-taxed-annual" n={FN["gross-taxed-annual"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num" data-testid={`row-gross-${r.ws.id}`}>
                <span class="bk-num">{r.takeHome ? formatDollars(r.takeHome.grossCombinedDollars) : "—"}</span>
              </td>
            {/each}
          </tr>
          <tr>
            <td style="color: var(--text-2)">
              <button
                type="button"
                class="pl-disclosure"
                aria-expanded={taxesOpen}
                data-testid="taxes-toggle"
                onclick={() => (taxesOpen = !taxesOpen)}
              ><span class="pl-caret" class:pl-caret-open={taxesOpen}>▸</span> Taxes &amp; FICA</button><FootnoteRef topic="taxes-total" n={FN["taxes-total"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num" data-testid={`row-taxes-${r.ws.id}`}>
                <span class="bk-num">{r.takeHome
                  ? formatDollars(-round2(r.takeHome.federalTaxDollars + r.takeHome.caTaxDollars + r.takeHome.ficaDollars + r.takeHome.caSdiDollars))
                  : "—"}</span>
              </td>
            {/each}
          </tr>
          {#if taxesOpen}
          <tr class="pl-detail">
            <td style="color: var(--text-2)">
              Federal tax<FootnoteRef topic="federal-tax" n={FN["federal-tax"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num" data-testid={`row-fed-${r.ws.id}`}>
                <span class="bk-num">{r.takeHome ? formatDollars(-r.takeHome.federalTaxDollars) : "—"}</span>
              </td>
            {/each}
          </tr>
          <tr class="pl-detail">
            <td style="color: var(--text-2)">
              State tax<FootnoteRef topic="ca-tax" n={FN["ca-tax"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num" data-testid={`row-ca-${r.ws.id}`}>
                <span class="bk-num">{r.takeHome ? formatDollars(-r.takeHome.caTaxDollars) : "—"}</span>
              </td>
            {/each}
          </tr>
          <tr class="pl-detail">
            <td style="color: var(--text-2)">
              FICA<FootnoteRef topic="fica" n={FN["fica"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num"><span class="bk-num">{r.takeHome ? formatDollars(-r.takeHome.ficaDollars) : "—"}</span></td>
            {/each}
          </tr>
          <tr class="pl-detail">
            <td style="color: var(--text-2)">CA SDI</td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num"><span class="bk-num">{r.takeHome ? formatDollars(-r.takeHome.caSdiDollars) : "—"}</span></td>
            {/each}
          </tr>
          {/if}
          <tr>
            <td style="color: var(--text-2)">Health premium <span class="bk-text-3">/yr</span></td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num" data-testid={`row-health-${r.ws.id}`}>
                <span class="bk-num">{r.takeHome ? formatDollars(-r.takeHome.healthPremiumDollars) : "—"}</span>
              </td>
            {/each}
          </tr>
          <tr>
            <td style="color: var(--text-2)">
              Monthly take-home<FootnoteRef topic="monthly-take-home" n={FN["monthly-take-home"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num" data-testid={`row-takehome-${r.ws.id}`}>
                <span class="bk-num">{r.takeHome ? formatDollars(r.takeHome.monthlyTakeHomeDollars) : "—"}</span>
              </td>
            {/each}
          </tr>
          <tr>
            <td style="color: var(--text-2)">
              Monthly expenses<FootnoteRef topic="monthly-expenses" n={FN["monthly-expenses"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num"><span class="bk-num">{formatDollars(-r.monthlyExp)}</span></td>
            {/each}
          </tr>
          <tr style="background: var(--surface-2)">
            <td style="font-family: var(--font-display); font-weight: 600">
              Monthly remaining<FootnoteRef topic="monthly-remaining" n={FN["monthly-remaining"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num" data-testid={`row-monthly-${r.ws.id}`}>
                <span
                  class="bk-num"
                  style="font-weight: 600; font-size: calc(15px * var(--font-scale, 1))"
                  style:color={r.remaining < 0 ? "var(--negative)" : "var(--positive)"}
                >{r.takeHome ? formatDollars(r.remaining) : "—"}</span>
              </td>
            {/each}
          </tr>
          <tr>
            <td style="font-style: italic; color: var(--text-3)">
              Difference vs Current<FootnoteRef topic="delta-vs-base" n={FN["delta-vs-base"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num">
                {#if r.isBase}
                  <span class="bk-text-3">—</span>
                {:else}
                  <span
                    class="bk-num"
                    style:color={r.deltaRemaining >= 0 ? "var(--positive)" : "var(--negative)"}
                  >{formatDollars(r.deltaRemaining, { withSign: true })}</span>
                {/if}
              </td>
            {/each}
          </tr>
          <tr>
            <td>
              Effective rate<FootnoteRef topic="effective-rate" n={FN["effective-rate"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num"><span class="bk-num">{r.takeHome ? `${(r.takeHome.effectiveTaxRate * 100).toFixed(1)}%` : "—"}</span></td>
            {/each}
          </tr>
          <tr style="background: var(--surface-2)">
            <td style="font-family: var(--font-display); font-weight: 600">
              Cash flow <span class="bk-text-3" style="font-weight: 400">/yr</span><FootnoteRef topic="cash-flow" n={FN["cash-flow"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num" data-testid={`row-cashflow-${r.ws.id}`}>
                <span
                  class="bk-num"
                  style="font-weight: 600; font-size: calc(15px * var(--font-scale, 1))"
                  style:color={r.cashFlow !== null && r.cashFlow < 0 ? "var(--negative)" : "var(--positive)"}
                >{r.cashFlow !== null ? formatDollars(r.cashFlow) : "—"}</span>
              </td>
            {/each}
          </tr>
          <tr>
            <td style="font-style: italic; color: var(--text-3)">Cash flow Δ vs base</td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num">
                {#if r.isBase || r.deltaCashFlow === null}
                  <span class="bk-text-3">—</span>
                {:else}
                  <span
                    class="bk-num"
                    style:color={r.deltaCashFlow >= 0 ? "var(--positive)" : "var(--negative)"}
                  >{formatDollars(r.deltaCashFlow, { withSign: true })}</span>
                {/if}
              </td>
            {/each}
          </tr>
          <tr style="background: var(--surface-2)">
            <td style="font-family: var(--font-display); font-weight: 600">
              Package value <span class="bk-text-3" style="font-weight: 400">/yr</span><FootnoteRef topic="package-value" n={FN["package-value"]} onopen={openFootnote} />
            </td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num" data-testid={`row-package-${r.ws.id}`}>
                <span class="bk-num" style="font-weight: 600; font-size: calc(15px * var(--font-scale, 1))">{r.packageValue !== null ? formatDollars(r.packageValue) : "—"}</span>
              </td>
            {/each}
          </tr>
          <tr>
            <td style="font-style: italic; color: var(--text-3)">Package Δ vs base</td>
            {#each compareRows as r (r.ws.id)}
              <td class="bk-cell-num">
                {#if r.isBase || r.deltaPackage === null}
                  <span class="bk-text-3">—</span>
                {:else}
                  <span
                    class="bk-num"
                    style:color={r.deltaPackage >= 0 ? "var(--positive)" : "var(--negative)"}
                  >{formatDollars(r.deltaPackage, { withSign: true })}</span>
                {/if}
              </td>
            {/each}
          </tr>
        </tbody>
      </table>
    {/if}
  </EdSection>

  {#if compareRows.length >= 2}
    {@const best = [...compareRows].sort((a, b) => b.remaining - a.remaining)[0]}
    {#if best && !best.isBase && best.deltaRemaining > 0}
      {@const compounded30 = round2(best.deltaRemaining * 12 * 30 * 1.07)}
      <PullQuote attribution="Scenario math, this workspace">
        "A {formatDollarsWhole(best.deltaRemaining)}/mo delta on <em>{best.ws.name}</em> compounds to ~{formatDollarsWhole(compounded30)}<FootnoteRef topic="compounded-30" n={FN["compounded-30"]} onopen={openFootnote} /> by retirement at 7%."
      </PullQuote>
    {/if}
  {/if}

  <EdSection
    id="sensitivity"
    num={2}
    title="Sensitivity grid"
    deck="A 5×5 sweep of monthly remaining across primary × spouse annual gross. Red cells = expenses outpace take-home; green = surplus. Every cell uses the same formula — click for the breakdown."
  >
    <div style="display: flex; gap: 8px; flex-wrap: wrap; align-items: end; margin-bottom: 12px">
      <label class="bk-field" style="min-width: 110px">
        <span class="bk-field-label">Primary low {#if !sensitivityPrimaryLow.trim()}<button type="button" class="bk-tag-recommended bk-tag-btn" onclick={(e) => { e.preventDefault(); e.stopPropagation(); setModal("guide-sensitivity"); }}>rec</button>{/if}</span>
        <input class="bk-input" class:bk-recommended={!sensitivityPrimaryLow.trim()} placeholder={SENS_PLACEHOLDERS.primaryLow} data-testid="sens-primary-low" bind:value={sensitivityPrimaryLow} />
      </label>
      <label class="bk-field" style="min-width: 110px">
        <span class="bk-field-label">Primary high {#if !sensitivityPrimaryHigh.trim()}<button type="button" class="bk-tag-recommended bk-tag-btn" onclick={(e) => { e.preventDefault(); e.stopPropagation(); setModal("guide-sensitivity"); }}>rec</button>{/if}</span>
        <input class="bk-input" class:bk-recommended={!sensitivityPrimaryHigh.trim()} placeholder={SENS_PLACEHOLDERS.primaryHigh} data-testid="sens-primary-high" bind:value={sensitivityPrimaryHigh} />
      </label>
      <label class="bk-field" style="min-width: 110px">
        <span class="bk-field-label">Spouse low {#if !sensitivitySpouseLow.trim()}<button type="button" class="bk-tag-recommended bk-tag-btn" onclick={(e) => { e.preventDefault(); e.stopPropagation(); setModal("guide-sensitivity"); }}>rec</button>{/if}</span>
        <input class="bk-input" class:bk-recommended={!sensitivitySpouseLow.trim()} placeholder={SENS_PLACEHOLDERS.spouseLow} data-testid="sens-spouse-low" bind:value={sensitivitySpouseLow} />
      </label>
      <label class="bk-field" style="min-width: 110px">
        <span class="bk-field-label">Spouse high {#if !sensitivitySpouseHigh.trim()}<button type="button" class="bk-tag-recommended bk-tag-btn" onclick={(e) => { e.preventDefault(); e.stopPropagation(); setModal("guide-sensitivity"); }}>rec</button>{/if}</span>
        <input class="bk-input" class:bk-recommended={!sensitivitySpouseHigh.trim()} placeholder={SENS_PLACEHOLDERS.spouseHigh} data-testid="sens-spouse-high" bind:value={sensitivitySpouseHigh} />
      </label>
      <button
        type="button"
        class="bk-btn"
        data-testid="sens-recalc"
        disabled={sensitivityBusy}
        onclick={runSensitivity}
      >{sensitivityBusy ? "Computing…" : "Recalculate"}</button>
    </div>

    {#if sensitivityError}
      <p class="bk-text" style="color: var(--negative)" data-testid="sens-error">{sensitivityError}</p>
    {/if}

    {#if sensitivity}
      {@const maxAbs = Math.max(...sensitivity.grid.flat().map((v) => Math.abs(v)), 1)}
      <div style="display: flex; justify-content: flex-end; margin-bottom: 6px">
        <span class="bk-text-3" style="font-size: calc(12px * var(--font-scale, 1)); font-style: italic">
          Each cell<FootnoteRef topic="sensitivity" n={FN["sensitivity"]} onopen={openFootnote} /> = takeHome(primary, spouse) − monthly expenses
        </span>
      </div>
      <div style="overflow-x: auto; border: 1px solid var(--border); border-radius: var(--radius-sm)">
        <table class="bk-table" style="min-width: 540px" data-testid="sens-grid">
          <thead>
            <tr>
              <th style="color: var(--text-3); text-align: right; border-right: 1px solid var(--border)">primary &nbsp;\&nbsp; spouse →</th>
              {#each sensitivity.spouseAxisDollars as s (s)}
                <th class="bk-cell-num" data-testid={`sens-col-${s}`}><span class="bk-num">{formatDollarsWhole(s)}</span></th>
              {/each}
            </tr>
          </thead>
          <tbody>
            {#each sensitivity.grid as row, i (i)}
              <tr>
                <th
                  style="text-align: right; color: var(--text-2); border-right: 1px solid var(--border)"
                  data-testid={`sens-row-${sensitivity.primaryAxisDollars[i]}`}
                >
                  <span class="bk-num">{formatDollarsWhole(sensitivity.primaryAxisDollars[i] ?? 0)}</span>
                </th>
                {#each row as cell, j (j)}
                  <td
                    class="bk-cell-num bk-num"
                    data-testid={`sens-cell-${i}-${j}`}
                    data-cents={cell}
                    style="text-align: center; font-weight: 600; border-left: 1px solid var(--border)"
                    style:background-color={cellColor(cell, maxAbs)}
                  >{formatDollarsWhole(cell)}</td>
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <div class="bk-text-3" style="margin-top: 10px; font-size: calc(12px * var(--font-scale, 1)); font-style: italic">
        Uses this workspace's expenses, tax settings, and pretax buckets.
      </div>
    {:else if !sensitivityBusy}
      <button
        type="button"
        class="bk-text bk-guide-row recommended"
        data-testid="sens-empty"
        onclick={() => setModal("guide-sensitivity")}
        style="width: 100%; text-align: left; padding: 12px 14px; border: 1px dashed color-mix(in oklab, var(--warning) 60%, var(--border)); border-radius: var(--radius-sm); background: color-mix(in oklab, var(--warning) 6%, transparent); color: var(--warning)"
      >
        Fill in the yellow salary ranges above and press Recalculate.
        <span class="bk-guide-hint recommended" style="margin-left: 8px">How to fill →</span>
      </button>
    {/if}
  </EdSection>

  <EdSection
    id="retirement"
    num={3}
    title="Retirement projection"
    deck="Year-by-year balance growth from current age to retirement age. Contributions sum from this workspace's 401k / Roth‑IRA / Roth‑401k buckets."
  >
    <div style="display: grid; grid-template-columns: repeat(5, 1fr) auto; gap: 10px; margin-bottom: 22px; align-items: end">
      <label class="bk-field"><span class="bk-field-label">Current age {#if !retirementAge.trim()}<button type="button" class="bk-tag-needed bk-tag-btn" onclick={(e) => { e.preventDefault(); e.stopPropagation(); setModal("guide-retirement"); }}>req</button>{/if}</span>
        <input class="bk-input" class:bk-needed={!retirementAge.trim()} placeholder="e.g. 30" data-testid="ret-current-age" bind:value={retirementAge} />
      </label>
      <label class="bk-field"><span class="bk-field-label">Retire at {#if !retireAtAge.trim()}<button type="button" class="bk-tag-needed bk-tag-btn" onclick={(e) => { e.preventDefault(); e.stopPropagation(); setModal("guide-retirement"); }}>req</button>{/if}</span>
        <input class="bk-input" class:bk-needed={!retireAtAge.trim()} placeholder="e.g. 65" data-testid="ret-retire-age" bind:value={retireAtAge} />
      </label>
      <label class="bk-field"><span class="bk-field-label">Initial balance {#if !retirementInitial.trim()}<button type="button" class="bk-tag-needed bk-tag-btn" onclick={(e) => { e.preventDefault(); e.stopPropagation(); setModal("guide-retirement"); }}>req</button>{/if}</span>
        <input class="bk-input" class:bk-needed={!retirementInitial.trim()} placeholder="e.g. $0" data-testid="ret-initial" bind:value={retirementInitial} />
      </label>
      <label class="bk-field"><span class="bk-field-label">Annual growth (%) {#if !retirementGrowth.trim()}<button type="button" class="bk-tag-needed bk-tag-btn" onclick={(e) => { e.preventDefault(); e.stopPropagation(); setModal("guide-retirement"); }}>req</button>{/if}</span>
        <input class="bk-input" class:bk-needed={!retirementGrowth.trim()} placeholder="e.g. 7" data-testid="ret-growth" bind:value={retirementGrowth} />
      </label>
      <label class="bk-field">
        <span class="bk-field-label">
          Roth share (%)<FootnoteRef topic="roth-split" n={FN["roth-split"]} onopen={openFootnote} />
          {#if !retirementRothSplit.trim()}<button type="button" class="bk-tag-needed bk-tag-btn" onclick={(e) => { e.preventDefault(); e.stopPropagation(); setModal("guide-retirement"); }}>req</button>{/if}
        </span>
        <input class="bk-input" class:bk-needed={!retirementRothSplit.trim()} placeholder="e.g. 50" data-testid="ret-roth-split" bind:value={retirementRothSplit} />
      </label>
      <button
        type="button"
        class="bk-btn bk-btn-primary"
        data-testid="ret-save"
        disabled={retirementBusy}
        onclick={saveAndRunRetirement}
      >{retirementBusy ? "Saving…" : "Save & project"}</button>
    </div>

    {#if retirementError}
      <p class="bk-text" style="color: var(--negative)" data-testid="ret-error">{retirementError}</p>
    {/if}

    {#if retirementProjection}
      {@const chart = buildChart(retirementProjection)}
      {@const annY = retirementProjection.years[chart.annIdx]}
      <div style="display: grid; grid-template-columns: repeat(3, 1fr); border-top: 1px solid var(--text); border-bottom: 1px solid var(--text); margin-bottom: 22px">
        <div style="padding: 18px 20px; border-right: 1px solid var(--border)" data-testid="ret-annual-contrib">
          <div class="ed-money-label">
            Annual contribution<FootnoteRef topic="retirement-annual" n={FN["retirement-annual"]} onopen={openFootnote} />
          </div>
          <div class="ed-money-val" style="font-size: calc(32px * var(--font-scale, 1))">{formatDollars(retirementProjection.annualContributionDollars)}</div>
        </div>
        <div style="padding: 18px 20px; border-right: 1px solid var(--border)" data-testid="ret-pretax">
          <div class="ed-money-label">
            Pre-tax @ retirement<FootnoteRef topic="retirement-pretax" n={FN["retirement-pretax"]} onopen={openFootnote} />
          </div>
          <div class="ed-money-val" style="font-size: calc(32px * var(--font-scale, 1))">{formatDollarsWhole(retirementProjection.preTaxAtRetirementDollars)}</div>
        </div>
        <div style="padding: 18px 20px" data-testid="ret-aftertax">
          <div class="ed-money-label">
            After-tax @ retirement<FootnoteRef topic="retirement-aftertax" n={FN["retirement-aftertax"]} onopen={openFootnote} />
          </div>
          <div class="ed-money-val" style="font-size: calc(32px * var(--font-scale, 1)); color: var(--positive)">{formatDollarsWhole(retirementProjection.afterTaxAtRetirementDollars)}</div>
        </div>
      </div>

      <div style="position: relative">
        <svg
          viewBox={`0 0 ${W} ${H + 36}`}
          style="width: 100%; height: auto; background: var(--surface-2); border: 1px solid var(--border); border-radius: var(--radius-sm)"
          aria-label="Retirement balance projection over time"
          data-testid="ret-chart"
          data-pretax-cents={retirementProjection.preTaxAtRetirementDollars}
          data-aftertax-cents={retirementProjection.afterTaxAtRetirementDollars}
          data-y-max={chart.yMax}
        >
          {#each [0.25, 0.5, 0.75, 1] as f (f)}
            {@const y = H - f * (H - 30) - 14}
            <line x1="0" x2={W} y1={y} y2={y} stroke="var(--border)" stroke-dasharray="2 4" />
            <text x={W - 6} y={y - 4} fill="var(--text-3)" font-size="11" text-anchor="end" font-family="var(--font-num)">
              {formatDollarsWhole(chart.yMax * f)}
            </text>
          {/each}
          <path d={chart.areaPath} fill="var(--accent)" opacity="0.10" />
          <polyline class="line" points={chart.trad} fill="none" stroke="var(--warning)" stroke-width="2" />
          <polyline class="line" points={chart.roth} fill="none" stroke="var(--info)" stroke-width="2" />
          <polyline class="line" points={chart.total} fill="none" stroke="var(--positive)" stroke-width="2.5" />
          {#if annY}
            <g>
              <circle cx={chart.toX(chart.annIdx)} cy={chart.toY(annY.totalDollars)} r="5" fill="var(--positive)" stroke="var(--bg)" stroke-width="2" />
              <line
                x1={chart.toX(chart.annIdx)} x2={chart.toX(chart.annIdx)}
                y1={chart.toY(annY.totalDollars) - 6} y2={chart.toY(annY.totalDollars) - 50}
                stroke="var(--text-2)" stroke-dasharray="2 3"
              />
              <text x={chart.toX(chart.annIdx)} y={chart.toY(annY.totalDollars) - 56} fill="var(--text)" font-size="13" font-family="var(--font-display)" text-anchor="middle">
                age {annY.age}
              </text>
              <text x={chart.toX(chart.annIdx)} y={chart.toY(annY.totalDollars) - 70} fill="var(--text-2)" font-size="11" font-family="var(--font-num)" text-anchor="middle">
                {formatDollarsWhole(annY.totalDollars)}
              </text>
            </g>
          {/if}
          <text x="6" y={H + 22} fill="var(--text-3)" font-size="11" font-family="var(--font-num)">
            age {retirementProjection.years[0]?.age}
          </text>
          <text x={W - 6} y={H + 22} fill="var(--text-3)" font-size="11" font-family="var(--font-num)" text-anchor="end">
            age {retirementProjection.years[retirementProjection.years.length - 1]?.age}
          </text>
        </svg>
      </div>

      <div style="display: flex; gap: 18px; margin-top: 12px; font-size: calc(12px * var(--font-scale, 1)); color: var(--text-2)">
        <span style="display: flex; align-items: center; gap: 6px"><i style="width: 14px; height: 2px; background: var(--positive); display: inline-block"></i>Total balance</span>
        <span style="display: flex; align-items: center; gap: 6px"><i style="width: 14px; height: 2px; background: var(--warning); display: inline-block"></i>Traditional (pre-tax)</span>
        <span style="display: flex; align-items: center; gap: 6px"><i style="width: 14px; height: 2px; background: var(--info); display: inline-block"></i>Roth (post-tax)</span>
      </div>
    {:else if !retirementBusy}
      <button
        type="button"
        class="bk-text bk-guide-row needed"
        data-testid="ret-empty"
        onclick={() => setModal("guide-retirement")}
        style="width: 100%; text-align: left; padding: 12px 14px; border: 1px dashed color-mix(in oklab, var(--negative) 60%, var(--border)); border-radius: var(--radius-sm); background: color-mix(in oklab, var(--negative) 6%, transparent); color: var(--negative)"
      >
        No projection yet — fill in the 5 red boxes above and press Save &amp; project.
        <span class="bk-guide-hint needed" style="margin-left: 8px">How to fill →</span>
      </button>
    {/if}
  </EdSection>

  <div class="ed-footnotes" data-testid="footnotes">
    <div><b>[{FN["gross-taxed-annual"]}] Annual gross (taxed).</b> Σ income.grossAnnualDollars where taxStatus='taxed', per workspace.</div>
    <div><b>[{FN["taxes-total"]}] Taxes &amp; FICA.</b> federal + CA + FICA + CA SDI, per year. Click the row to expand the breakdown.</div>
    <div><b>[{FN["federal-tax"]}] Federal tax.</b> Progressive bracket math on (taxedGross − pretax) using 2025 federal brackets at this workspace's filing status.</div>
    <div><b>[{FN["ca-tax"]}] CA state tax.</b> CA progressive brackets + CA-SDI surcharge on the same base.</div>
    <div><b>[{FN["fica"]}] FICA.</b> grossTaxed × 7.65% (6.2% SS + 1.45% Medicare).</div>
    <div><b>[{FN["annual-bonus"]}] Annual bonus.</b> Added to the primary filer's taxed wages (income tax + FICA), not to the salary a %-of-salary 401k uses.</div>
    <div><b>[{FN["stock-401k"]}] Annual stock → 401k.</b> Employer stock contributed into the 401k: not taxed now, not in take-home; added to the retirement projection's annual contribution and to package value.</div>
    <div><b>[{FN["health-premium"]}] Health premium.</b> Employee share, withheld pre-tax: reduces federal + CA taxable income and FICA/SDI wages, and comes out of take-home. Annual = monthly × 12.</div>
    <div><b>[{FN["stipends"]}] Stipends.</b> Taxable stipends are added to the primary filer's taxed wages (not to the salary a %-of-salary 401k uses); non-taxable stipends are added to take-home cash.</div>
    <div><b>[{FN["retirement-contribs"]}] Retirement contributions.</b> Σ employee contribution × 12 per account type, and Σ employer match × 12, from the workspace's savings rows, plus employer 401k stock; %-of-salary resolves against the owner's taxed salary. The total row sums them; click it for the per-account lines.</div>
    <div><b>[{FN["monthly-take-home"]}] Monthly take-home.</b> (gross − taxes − pre-tax payroll − health premium − post-tax payroll + non-taxable stipends) ÷ 12.</div>
    <div><b>[{FN["monthly-expenses"]}] Monthly expenses.</b> Σ freqToMonthly(expense) per workspace.</div>
    <div><b>[{FN["monthly-remaining"]}] Monthly remaining.</b> monthlyTakeHome − monthlyExpenses per workspace.</div>
    <div><b>[{FN["delta-vs-base"]}] Δ vs base.</b> thisWorkspace.monthlyRemaining − baseWorkspace.monthlyRemaining (base = Current).</div>
    <div><b>[{FN["effective-rate"]}] Effective rate.</b> (fed + ca + fica + caSdi) ÷ grossTaxed annual.</div>
    <div><b>[{FN["cash-flow"]}] Cash flow.</b> (monthly take-home − monthly expenses) × 12 − from-cash savings (Roth IRA, brokerage, HYSA): the cash left each year after bills and the saving that comes out of your bank account. Payroll 401k/HSA/Roth 401k is already out of take-home.</div>
    <div><b>[{FN["package-value"]}] Package value.</b> gross (incl. taxable stipends + bonus) + non-taxable stipends + employer match + 401k stock − health premium, per year. Excludes employer-paid premiums and equity.</div>
    <div><b>[{FN["compounded-30"]}] 30-year compounded delta.</b> Δ_monthly × 12 × 30 × 1.07 — rough projection at 7%.</div>
    <div><b>[{FN["sensitivity"]}] Sensitivity cells.</b> For each (primary, spouse) pair: computeTakeHome(...) − monthlyExpenses.</div>
    <div><b>[{FN["roth-split"]}] Roth split.</b> Fraction of new contributions routed to Roth (post-tax) vs Traditional (pre-tax).</div>
    <div><b>[{FN["retirement-annual"]}] Annual retirement contribution.</b> Σ savings.monthlyContributionDollars (401k / Roth IRA / Roth 401k rows) × 12, plus employer match and any annual employer stock into the 401k (section 1).</div>
    <div><b>[{FN["retirement-pretax"]}] Pre-tax @ retirement.</b> Initial balance compounded for (retirementAge − currentAge) years at growthRate, plus annual contribution per year (split traditional/roth by rothSplitPct).</div>
    <div><b>[{FN["retirement-aftertax"]}] After-tax @ retirement.</b> preTax − (traditionalBalance × ~22% effective-rate proxy). Replace with bracket math at retirement age when it ships.</div>
    <div style="margin-top: 8px"><em>Click any bracketed numeral to see the exact formula and trace it back to the raw inputs.</em></div>
  </div>
</article>

<style>
  .pl-group td {
    padding-top: 14px;
    font-size: calc(11px * var(--font-scale, 1));
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--text-3);
    border-bottom: 1px solid var(--border);
  }
  .pl-disclosure {
    all: unset;
    cursor: pointer;
    color: inherit;
  }
  .pl-disclosure:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .pl-caret {
    display: inline-block;
    width: 1em;
    transition: transform 120ms ease;
  }
  .pl-caret-open {
    transform: rotate(90deg);
  }
  .pl-detail td:first-child {
    padding-left: 28px;
    font-size: calc(13px * var(--font-scale, 1));
  }
  .pl-money-input {
    width: 100%;
    max-width: 130px;
    margin-left: auto;
    text-align: right;
  }
</style>
