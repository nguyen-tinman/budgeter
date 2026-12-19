<script lang="ts">
  import Overlay from "./Overlay.svelte";
  import Icon from "./Icon.svelte";

  interface Props {
    onresolve: (proceed: boolean) => void;
  }
  const { onresolve }: Props = $props();
</script>

<Overlay onclose={() => onresolve(false)} align="center">
  <div
    class="bk-modal"
    data-testid="ai-download-modal"
    style="width: min(510px, 95vw)"
  >
    <div class="bk-modal-hd">
      <div style="display: flex; align-items: center; gap: 10px; min-width: 0">
        <span class="bk-welcome-icon" data-tone="accent" aria-hidden="true">
          <Icon name="cpu" size={18} />
        </span>
        <div>
          <h2 class="bk-h2" style="margin: 0">Before you download the local AI</h2>
          <p class="bk-text-3" style="margin: 2px 0 0; font-size: calc(12px * var(--font-scale, 1))">
            One-time setup · runs offline on your computer
          </p>
        </div>
      </div>
      <button
        type="button"
        class="bk-iconbtn"
        style="margin-left: auto"
        aria-label="Close local AI notice"
        onclick={() => onresolve(false)}
      >
        <Icon name="close" size={14} />
      </button>
    </div>

    <div class="bk-modal-body" style="display: flex; flex-direction: column; gap: 12px">
      <div class="bk-welcome-list">
        <div class="bk-welcome-item">
          <span class="bk-welcome-icon" data-tone="positive" aria-hidden="true">
            <Icon name="shield" size={17} />
          </span>
          <div>
            <strong>Runs on your PC — not an online cloud AI</strong>
            <p>
              Unlike ChatGPT or online assistants, this model runs right on your own computer. No account, no subscription, and your budget data never leaves your PC.
            </p>
          </div>
        </div>

        <div class="bk-welcome-item">
          <span class="bk-welcome-icon" data-tone="accent" aria-hidden="true">
            <Icon name="download" size={17} />
          </span>
          <div>
            <strong>One-time ~4.4 GB download</strong>
            <p>
              BudgetKit will download the AI engine (<code class="bk-mono">llama.cpp</code>) and the K2 Horizon model once into your local <code class="bk-mono">models\</code> folder. After that it works completely offline.
            </p>
          </div>
        </div>

        <div class="bk-welcome-item">
          <span class="bk-welcome-icon" data-tone="warn" aria-hidden="true">
            <Icon name="info" size={17} />
          </span>
          <div>
            <strong>Speed depends on your PC (and AI is optional)</strong>
            <p>
              PCs with a dedicated NVIDIA/AMD graphics card reply in a few seconds. Standard CPU-only laptops can take 15–30 seconds per answer. You can still use every other BudgetKit feature without it.
            </p>
          </div>
        </div>
      </div>
    </div>

    <div class="bk-modal-ft" style="flex-wrap: wrap; gap: 8px">
      <button
        type="button"
        class="bk-btn bk-btn-ghost"
        data-testid="ai-download-cancel"
        onclick={() => onresolve(false)}
      >
        Not now
      </button>
      <button
        type="button"
        class="bk-btn bk-btn-primary"
        data-testid="ai-download-confirm"
        onclick={() => onresolve(true)}
      >
        <Icon name="download" size={13} /> Download &amp; set up (~4.4 GB)
      </button>
    </div>
  </div>
</Overlay>
