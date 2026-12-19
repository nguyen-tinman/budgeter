<script lang="ts">
  import Overlay from "./Overlay.svelte";
  import Icon from "./Icon.svelte";

  interface Props {
    onclose: (startTourAfter: boolean) => void;
  }
  const { onclose }: Props = $props();
</script>

<Overlay onclose={() => onclose(false)} align="center">
  <div
    class="bk-modal"
    data-testid="welcome-modal"
    style="width: min(520px, 95vw)"
  >
    <div class="bk-modal-hd">
      <div style="display: flex; align-items: center; gap: 10px; min-width: 0">
        <span class="bk-brand-mark" aria-hidden="true">B</span>
        <div>
          <h2 class="bk-h2" style="margin: 0">Welcome to BudgetKit</h2>
          <p class="bk-text-3" style="margin: 2px 0 0; font-size: calc(12px * var(--font-scale, 1))">
            Private, offline personal finance on your computer
          </p>
        </div>
      </div>
      <button
        type="button"
        class="bk-iconbtn"
        style="margin-left: auto"
        aria-label="Close welcome dialog"
        onclick={() => onclose(false)}
      >
        <Icon name="close" size={14} />
      </button>
    </div>

    <div class="bk-modal-body" style="display: flex; flex-direction: column; gap: 12px">
      <div class="bk-welcome-list">
        <div class="bk-welcome-item">
          <span class="bk-welcome-icon" data-tone="positive" aria-hidden="true">
            <Icon name="shield" size={18} />
          </span>
          <div>
            <strong>100% local &amp; private — no cloud, no account</strong>
            <p>
              Even though BudgetKit opens in your browser, it is running on your own PC. Your numbers and bank statements stay in your local folder and are never uploaded.
            </p>
          </div>
        </div>

        <div class="bk-welcome-item">
          <span class="bk-welcome-icon" data-tone="accent" aria-hidden="true">
            <Icon name="cpu" size={18} />
          </span>
          <div>
            <strong>Optional offline AI (runs on your PC, not online)</strong>
            <p>
              Every budgeting, tax, and import feature works right away without AI. If you turn on the AI Assistant later, it downloads once (~4.4 GB) and runs locally on your computer with no subscription or internet needed.
            </p>
          </div>
        </div>

        <div class="bk-welcome-item">
          <span class="bk-welcome-icon" data-tone="warn" aria-hidden="true">
            <Icon name="sparkles" size={18} />
          </span>
          <div>
            <strong>Follow the red &amp; yellow guides</strong>
            <p>
              <span class="bk-tag-needed" style="margin-left: 0">Required</span> boxes show what to fill in first, and
              <span class="bk-tag-recommended" style="margin-left: 0">Recommended</span> boxes are helpful extras. Click any highlighted box for step-by-step help.
            </p>
          </div>
        </div>
      </div>
    </div>

    <div class="bk-modal-ft" style="flex-wrap: wrap; gap: 8px">
      <button
        type="button"
        class="bk-btn bk-btn-ghost"
        data-testid="welcome-skip"
        onclick={() => onclose(false)}
      >
        Skip &amp; start budgeting
      </button>
      <button
        type="button"
        class="bk-btn bk-btn-primary"
        data-testid="welcome-start-tour"
        onclick={() => onclose(true)}
      >
        Take quick 4-step tour <Icon name="arrow-r" size={13} />
      </button>
    </div>
  </div>
</Overlay>
