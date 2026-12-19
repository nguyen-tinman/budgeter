<script lang="ts">
  import Icon from "./Icon.svelte";
  import { onMount, tick } from "svelte";
  import type { Workspace } from "$lib/api.js";

  interface Props {
    workspaces: Workspace[];
    activeId: number | null;
    onpick: (id: number) => void;
    oncreaterequest: () => void;
    /** Optional. When provided, scenarios show a delete button. */
    ondelete?: (id: number) => Promise<void> | void;
    /** Optional. When provided, every workspace gets a rename pencil. The
     *  handler should refresh the workspaces list before resolving. */
    onrename?: (id: number, newName: string) => Promise<void>;
    /** Optional. When provided, every workspace gets a copy button that
     *  prompts for a destination name. The handler should refresh the
     *  workspaces list before resolving. */
    onclone?: (id: number, newName: string) => Promise<void>;
  }
  const { workspaces, activeId, onpick, oncreaterequest, ondelete, onrename, onclone }: Props = $props();

  let open = $state(false);
  let wrapEl: HTMLDivElement | null = $state(null);

  // Row id currently being renamed or cloned inline, plus its draft + error.
  let renamingId = $state<number | null>(null);
  let cloningId = $state<number | null>(null);
  let renameDraft = $state("");
  let renameError = $state<string | null>(null);
  let renameBusy = $state(false);
  let renameInputEl: HTMLInputElement | null = $state(null);

  const active = $derived(workspaces.find((w) => w.id === activeId));

  onMount(() => {
    function handler(e: MouseEvent) {
      if (wrapEl && !wrapEl.contains(e.target as Node)) {
        open = false;
        renamingId = null;
        cloningId = null;
        renameError = null;
      }
    }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  });

  async function startRename(w: Workspace): Promise<void> {
    cloningId = null;
    renamingId = w.id;
    renameDraft = w.name;
    renameError = null;
    await tick();
    renameInputEl?.select();
  }

  async function startClone(w: Workspace): Promise<void> {
    renamingId = null;
    cloningId = w.id;
    renameDraft = `Copy of ${w.name}`;
    renameError = null;
    await tick();
    renameInputEl?.select();
  }

  async function commitRename(w: Workspace): Promise<void> {
    if (!onrename) return;
    const next = renameDraft.trim();
    if (next.length === 0) { renameError = "Name cannot be empty"; return; }
    if (next === w.name) { renamingId = null; return; }
    renameBusy = true;
    renameError = null;
    try {
      await onrename(w.id, next);
      renamingId = null;
    } catch (e) {
      renameError = (e as Error).message ?? String(e);
    } finally {
      renameBusy = false;
    }
  }

  async function commitClone(w: Workspace): Promise<void> {
    if (!onclone) return;
    const next = renameDraft.trim();
    if (next.length === 0) { renameError = "Name cannot be empty"; return; }
    renameBusy = true;
    renameError = null;
    try {
      await onclone(w.id, next);
      cloningId = null;
      open = false;
    } catch (e) {
      renameError = (e as Error).message ?? String(e);
    } finally {
      renameBusy = false;
    }
  }

  function cancelEdit(): void {
    renamingId = null;
    cloningId = null;
    renameError = null;
  }
</script>

<div bind:this={wrapEl} style="position: relative">
  <button
    type="button"
    class="bk-ws-button"
    aria-haspopup="menu"
    aria-expanded={open}
    data-testid="ws-picker"
    onclick={() => (open = !open)}
  >
    <span class="bk-ws-dot" aria-hidden="true"></span>
    <span style="font-weight: 600">{active?.name ?? "—"}</span>
    <span class="bk-ws-kind">{active?.kind === "current" ? "Live" : "Scenario"}</span>
    <Icon name="chevron" size={14} />
  </button>
  {#if open}
    <div role="menu" class="bk-ws-pop">
      <div class="bk-eyebrow" style="padding: 6px 8px">Workspaces</div>
      {#each workspaces as w (w.id)}
        <div class="bk-ws-pop-row" data-testid={`ws-pop-row-${w.id}`}>
          {#if (renamingId === w.id && onrename) || (cloningId === w.id && onclone)}
            <input
              bind:this={renameInputEl}
              bind:value={renameDraft}
              class="bk-input"
              style="flex: 1; min-width: 0; padding: 6px 8px"
              data-testid={cloningId === w.id ? `ws-clone-input-${w.id}` : `ws-rename-input-${w.id}`}
              disabled={renameBusy}
              aria-label={cloningId === w.id ? `New scenario name cloned from ${w.name}` : `New name for ${w.name}`}
              onkeydown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void (cloningId === w.id ? commitClone(w) : commitRename(w));
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  cancelEdit();
                }
              }}
            />
            <button
              type="button"
              class="bk-iconbtn"
              aria-label={cloningId === w.id ? "Create clone" : "Save rename"}
              title={cloningId === w.id ? "Clone" : "Save"}
              data-testid={cloningId === w.id ? `ws-clone-save-${w.id}` : `ws-rename-save-${w.id}`}
              disabled={renameBusy}
              onclick={() => void (cloningId === w.id ? commitClone(w) : commitRename(w))}
            >
              <Icon name="check" size={14} />
            </button>
            <button
              type="button"
              class="bk-iconbtn"
              aria-label="Cancel"
              title="Cancel"
              disabled={renameBusy}
              onclick={cancelEdit}
            >
              <Icon name="close" size={14} />
            </button>
          {:else}
            <button
              type="button"
              role="menuitem"
              aria-current={w.id === activeId}
              data-testid={`ws-tab-${w.id}`}
              onclick={() => { onpick(w.id); open = false; }}
            >
              <span
                class="bk-ws-dot"
                style:background={w.kind === "current" ? "var(--accent)" : "var(--info)"}
              ></span>
              <span style="flex: 1">{w.name}</span>
              <span class="bk-ws-kind">{w.kind}</span>
            </button>
            {#if onrename}
              <button
                type="button"
                class="bk-iconbtn"
                aria-label={`Rename ${w.name}`}
                title="Rename"
                data-testid={`ws-rename-${w.id}`}
                onclick={() => void startRename(w)}
              >
                <Icon name="edit" size={14} />
              </button>
            {/if}
            {#if onclone}
              <button
                type="button"
                class="bk-iconbtn"
                aria-label={`Clone ${w.name}`}
                title="Clone to new scenario"
                data-testid={`ws-clone-${w.id}`}
                onclick={() => void startClone(w)}
              >
                <Icon name="copy" size={14} />
              </button>
            {/if}
            {#if w.kind !== "current" && ondelete}
              <button
                type="button"
                class="bk-iconbtn"
                aria-label={`Delete ${w.name}`}
                title="Delete scenario"
                onclick={async () => {
                  // Close the picker BEFORE awaiting the delete. Otherwise a
                  // slow delete leaves the menu open with the deleted row still
                  // visible, and a second click on the same row stacks another
                  // delete request mid-flight. await ensures we propagate any
                  // upstream error correctly (the parent handler logs it).
                  open = false;
                  await ondelete(w.id);
                }}
              >
                <Icon name="trash" size={14} />
              </button>
            {/if}
          {/if}
        </div>
        {#if (renamingId === w.id || cloningId === w.id) && renameError}
          <div
            role="alert"
            class="bk-text-3"
            style="color: var(--negative); font-size: calc(11px * var(--font-scale, 1)); padding: 0 8px 6px"
            data-testid={`ws-rename-error-${w.id}`}
          >
            {renameError}
          </div>
        {/if}
      {/each}
      <div style="border-top: 1px solid var(--border); margin: 6px 4px"></div>
      <button
        type="button"
        class="bk-btn bk-btn-sm"
        style="width: 100%; justify-content: center; margin-top: 4px"
        onclick={() => { oncreaterequest(); open = false; }}
      >
        <Icon name="plus" size={12} /> New scenario
      </button>
    </div>
  {/if}
</div>
