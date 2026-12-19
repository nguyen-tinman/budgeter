<script lang="ts">
  import Overlay from "./Overlay.svelte";
  import Icon from "./Icon.svelte";
  import { api } from "$lib/api";

  interface Props {
    ondismiss: () => void;
  }
  const { ondismiss }: Props = $props();
</script>

<Overlay onclose={ondismiss} align="center">
  <div
    class="bk-modal"
    data-testid="backup-reminder-modal"
    style="width: min(470px, 95vw)"
  >
    <div class="bk-modal-hd">
      <div style="display: flex; align-items: center; gap: 10px; min-width: 0">
        <span class="bk-welcome-icon" data-tone="positive" aria-hidden="true">
          <Icon name="shield" size={18} />
        </span>
        <div>
          <h2 class="bk-h2" style="margin: 0">Quick reminder: no cloud sync</h2>
          <p class="bk-text-3" style="margin: 2px 0 0; font-size: calc(12px * var(--font-scale, 1))">
            One-time tip now that you have real data saved
          </p>
        </div>
      </div>
      <button
        type="button"
        class="bk-iconbtn"
        style="margin-left: auto"
        aria-label="Close backup reminder"
        onclick={ondismiss}
      >
        <Icon name="close" size={14} />
      </button>
    </div>

    <div class="bk-modal-body" style="display: flex; flex-direction: column; gap: 12px">
      <p class="bk-text" style="margin: 0; font-size: calc(13.5px * var(--font-scale, 1)); line-height: 1.55">
        Because BudgetKit is 100% private and local, nothing is synced to the cloud. Everything lives in one file (<code class="bk-mono">data\budgetkit.db</code>) inside your BudgetKit folder.
      </p>
      <p class="bk-text-3" style="margin: 0; font-size: calc(13px * var(--font-scale, 1)); line-height: 1.55">
        It is a good habit to download a copy every so often — or copy it to a USB drive / personal cloud folder — in case your computer ever fails. You can also download a backup anytime from <strong>Setup → Database backup &amp; restore</strong>.
      </p>
    </div>

    <div class="bk-modal-ft" style="flex-wrap: wrap; gap: 8px">
      <button
        type="button"
        class="bk-btn bk-btn-ghost"
        data-testid="backup-reminder-dismiss"
        onclick={ondismiss}
      >
        Got it, don't remind me
      </button>
      <a
        href={api.backup.downloadUrl}
        download
        class="bk-btn bk-btn-primary"
        data-testid="backup-reminder-download"
        onclick={ondismiss}
      >
        <Icon name="download" size={13} /> Download backup now (.db)
      </a>
    </div>
  </div>
</Overlay>
