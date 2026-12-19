// Reactive UI state shared across the editorial shell — theme, density, mono,
// font scale, chat-open, and the modal stack. Persisted to localStorage so
// page reloads keep the user's preferences.

const STORAGE_KEY = "budgetkit.editorial.prefs.v1";

interface Prefs {
  theme: "dark" | "light";
  density: "compact" | "comfortable" | "spacious";
  mono: boolean;
  fontScale: number;
  chatOpen: boolean;
  /** Whether the assistant panel should open on initial app load. */
  chatOpenOnLoad: boolean;
  /** Whether the first-run welcome & privacy modal has been dismissed. */
  welcomeSeen: boolean;
  /** Whether the first-run spotlight tour has been dismissed/completed. */
  tourSeen: boolean;
  /** Whether the user has confirmed the ~4.4 GB offline AI download notice. */
  aiNoticeSeen: boolean;
  /** Whether the one-time "no cloud sync / backup" reminder was dismissed. */
  backupReminderSeen: boolean;
  /** Whether the one-time Import privacy reassurance card was dismissed. */
  importNoticeSeen: boolean;
}

const DEFAULTS: Prefs = {
  theme: "dark",
  density: "comfortable",
  mono: true,
  fontScale: 1,
  chatOpen: false,
  chatOpenOnLoad: false,
  welcomeSeen: false,
  tourSeen: false,
  aiNoticeSeen: false,
  backupReminderSeen: false,
  importNoticeSeen: false,
};

const FONT_SCALE_MIN = 0.85;
const FONT_SCALE_MAX = 1.35;

function clampFontScale(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return DEFAULTS.fontScale;
  return +Math.max(FONT_SCALE_MIN, Math.min(FONT_SCALE_MAX, v)).toFixed(2);
}

function applyRootTheme(theme: "dark" | "light"): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

function loadPrefs(): Prefs {
  if (typeof localStorage === "undefined") return { ...DEFAULTS };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULTS };
    const p = JSON.parse(raw) as Partial<Prefs>;
    const tourSeen = typeof p.tourSeen === "boolean" ? p.tourSeen : DEFAULTS.tourSeen;
    return {
      theme: p.theme === "light" ? "light" : "dark",
      density:
        p.density === "compact" || p.density === "spacious" ? p.density : "comfortable",
      mono: typeof p.mono === "boolean" ? p.mono : DEFAULTS.mono,
      fontScale: clampFontScale(p.fontScale),
      chatOpen: typeof p.chatOpen === "boolean" ? p.chatOpen : DEFAULTS.chatOpen,
      chatOpenOnLoad:
        typeof p.chatOpenOnLoad === "boolean" ? p.chatOpenOnLoad : DEFAULTS.chatOpenOnLoad,
      // Returning users who already dismissed the tour don't get re-prompted by Welcome.
      welcomeSeen: typeof p.welcomeSeen === "boolean" ? p.welcomeSeen : tourSeen,
      tourSeen,
      aiNoticeSeen: typeof p.aiNoticeSeen === "boolean" ? p.aiNoticeSeen : DEFAULTS.aiNoticeSeen,
      backupReminderSeen:
        typeof p.backupReminderSeen === "boolean" ? p.backupReminderSeen : DEFAULTS.backupReminderSeen,
      importNoticeSeen:
        typeof p.importNoticeSeen === "boolean" ? p.importNoticeSeen : DEFAULTS.importNoticeSeen,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

interface ShellState {
  // Prefs
  theme: "dark" | "light";
  density: "compact" | "comfortable" | "spacious";
  mono: boolean;
  fontScale: number;
  chatOpen: boolean;
  /** Persisted default: should the assistant panel be open when the app first loads? */
  chatOpenOnLoad: boolean;
  welcomeSeen: boolean;
  tourSeen: boolean;
  aiNoticeSeen: boolean;
  backupReminderSeen: boolean;
  importNoticeSeen: boolean;
  // Live session UI state (not persisted)
  welcomeOpen: boolean;
  tourOpen: boolean;
  /** Prompt queued by another page (e.g. Import "Try AI Parser") for ChatPanel
   *  to run as soon as it opens. */
  queuedChatPrompt: string | null;
  // Modal stack — current modal id, or null.
  modal: string | null;
}

const state = $state<ShellState>({
  ...DEFAULTS,
  welcomeOpen: false,
  tourOpen: false,
  queuedChatPrompt: null,
  modal: null,
});

function persistPrefs(): void {
  if (typeof localStorage === "undefined") return;
  try {
    const toSave: Prefs = {
      theme: state.theme,
      density: state.density,
      mono: state.mono,
      fontScale: state.fontScale,
      chatOpen: state.chatOpen,
      chatOpenOnLoad: state.chatOpenOnLoad,
      welcomeSeen: state.welcomeSeen,
      tourSeen: state.tourSeen,
      aiNoticeSeen: state.aiNoticeSeen,
      backupReminderSeen: state.backupReminderSeen,
      importNoticeSeen: state.importNoticeSeen,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(toSave));
  } catch {
    // ignore storage errors (quota, sandboxing, etc.)
  }
}

let hydrated = false;

export function hydrateShellState(): void {
  if (hydrated || typeof window === "undefined") return;
  hydrated = true;
  const loaded = loadPrefs();
  state.theme = loaded.theme;
  state.density = loaded.density;
  state.mono = loaded.mono;
  state.fontScale = loaded.fontScale;
  state.chatOpenOnLoad = loaded.chatOpenOnLoad;
  state.welcomeSeen = loaded.welcomeSeen;
  state.tourSeen = loaded.tourSeen;
  state.aiNoticeSeen = loaded.aiNoticeSeen;
  state.backupReminderSeen = loaded.backupReminderSeen;
  state.importNoticeSeen = loaded.importNoticeSeen;
  // Initialize the live panel state from the persisted load-time default.
  state.chatOpen = loaded.chatOpenOnLoad;
  // Show the Welcome & Privacy card first on a fresh install; it offers the
  // 4-step tour right inside so users aren't hit by stacked popups.
  state.welcomeOpen = !loaded.welcomeSeen;
  state.tourOpen = false;
  applyRootTheme(state.theme);
}

export function shellState(): ShellState {
  return state;
}

export function setShellPref<K extends keyof Prefs>(key: K, value: Prefs[K]): void {
  const next = key === "fontScale" ? (clampFontScale(value) as Prefs[K]) : value;
  (state[key] as Prefs[K]) = next;
  if (key === "theme") applyRootTheme(next as "dark" | "light");
  persistPrefs();
}

export function openWelcome(): void {
  state.modal = null;
  state.tourOpen = false;
  state.welcomeOpen = true;
}

export function closeWelcome(opts: { startTourAfter?: boolean } = {}): void {
  state.welcomeOpen = false;
  state.welcomeSeen = true;
  if (opts.startTourAfter) {
    persistPrefs();
    startTour();
  } else {
    state.tourSeen = true;
    persistPrefs();
  }
}

export function startTour(): void {
  state.modal = null;
  state.welcomeOpen = false;
  state.tourOpen = true;
}

export function closeTour(markSeen = true): void {
  state.tourOpen = false;
  if (markSeen) {
    state.tourSeen = true;
    persistPrefs();
  }
}

let pendingAiDownloadAction: (() => void) | null = null;

/** Gate the first local-AI download behind a one-time explanation popup
 *  (~4.4 GB download, runs offline on your PC — not online). Subsequent clicks
 *  run immediately. */
export function confirmAiDownload(onConfirm: () => void): void {
  if (state.aiNoticeSeen) {
    onConfirm();
    return;
  }
  pendingAiDownloadAction = onConfirm;
  state.modal = "ai-download-confirm";
}

export function resolveAiDownloadConfirm(proceed: boolean): void {
  const action = pendingAiDownloadAction;
  pendingAiDownloadAction = null;
  if (state.modal === "ai-download-confirm") state.modal = null;
  if (proceed) {
    state.aiNoticeSeen = true;
    persistPrefs();
    action?.();
  }
}

export function triggerBackupReminderIfEligible(): void {
  if (state.backupReminderSeen || state.welcomeOpen || state.tourOpen || state.modal !== null) return;
  state.modal = "first-backup";
}

export function dismissBackupReminder(): void {
  state.backupReminderSeen = true;
  if (state.modal === "first-backup") state.modal = null;
  persistPrefs();
}

export function dismissImportNotice(): void {
  state.importNoticeSeen = true;
  persistPrefs();
}

export function resetShellPrefs(): void {
  state.theme = DEFAULTS.theme;
  state.density = DEFAULTS.density;
  state.mono = DEFAULTS.mono;
  state.fontScale = DEFAULTS.fontScale;
  state.chatOpenOnLoad = DEFAULTS.chatOpenOnLoad;
  state.chatOpen = DEFAULTS.chatOpenOnLoad;
  state.welcomeSeen = DEFAULTS.welcomeSeen;
  state.tourSeen = DEFAULTS.tourSeen;
  state.aiNoticeSeen = DEFAULTS.aiNoticeSeen;
  state.backupReminderSeen = DEFAULTS.backupReminderSeen;
  state.importNoticeSeen = DEFAULTS.importNoticeSeen;
  state.welcomeOpen = false;
  state.tourOpen = false;
  applyRootTheme(state.theme);
  persistPrefs();
}

export function setModal(id: string | null): void {
  state.modal = id;
}

/** Open the Assistant panel and queue a specific prompt/command (such as
 *  `/parse statements/uploads/foo.pdf`) for ChatPanel to run immediately. */
export function openChatWithPrompt(prompt: string): void {
  state.queuedChatPrompt = prompt;
  if (!state.chatOpen) {
    setShellPref("chatOpen", true);
  }
}

export function consumeQueuedChatPrompt(): string | null {
  const next = state.queuedChatPrompt;
  state.queuedChatPrompt = null;
  return next;
}

// ---------------------------------------------------------------------------
// Resource invalidation bus
// ---------------------------------------------------------------------------
//
// When an LLM tool call mutates server state (add_expense, add_savings, etc.)
// the chat response carries `affectedResources: string[]`. ChatPanel routes
// those names through `invalidateResources` and each page subscribes via
// `onInvalidate` to re-run only the matching per-resource refresher — no
// full-page reload, no stale tables.
//
// Resource names are stable strings the server and clients agree on:
//   "incomes", "expenses", "savings", "takeHome", "workspaces", "retirement",
//   "statements", "customPage"
//
// Plain Set of listeners — no library, no lifecycle magic. Pages must call
// the disposer returned from `onInvalidate` on teardown (Svelte 5: return it
// from a `$effect`).

export type ResourceName =
  | "incomes"
  | "expenses"
  | "savings"
  | "takeHome"
  | "workspaces"
  | "retirement"
  | "statements"
  /** The assistant-authored /custom page definition itself (not the data it
   *  queries) — fired by set_custom_page so /custom reloads the document. */
  | "customPage";

type InvalidateListener = (resource: ResourceName) => void;

const invalidateListeners = new Set<InvalidateListener>();

export function invalidateResources(resources: readonly string[]): void {
  for (const r of resources) {
    // Defensive cast: server may send unknown names if the contract drifts.
    // Listeners filter their own resource set, so unknown names are no-ops.
    for (const l of invalidateListeners) l(r as ResourceName);
  }
}

export function onInvalidate(listener: InvalidateListener): () => void {
  invalidateListeners.add(listener);
  return () => {
    invalidateListeners.delete(listener);
  };
}
