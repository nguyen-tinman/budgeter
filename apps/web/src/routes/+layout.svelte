<script lang="ts">
  import "$lib/styles/editorial.css";
  import { page } from "$app/stores";
  import { onMount } from "svelte";
  import { api } from "$lib/api.js";
  import { refreshWorkspaces, setActiveWorkspace, workspaceState } from "$lib/workspace.svelte.js";
  import {
    hydrateShellState,
    shellState,
    setShellPref,
    setModal,
    closeTour,
    closeWelcome,
    resolveAiDownloadConfirm,
    dismissBackupReminder,
  } from "$lib/appShellState.svelte.js";
  import { assistantMode, refreshAssistantSetup } from "$lib/assistantSetup.svelte.js";

  import Icon from "$lib/components/Icon.svelte";
  import WorkspacePicker from "$lib/components/WorkspacePicker.svelte";
  import ChatPanel from "$lib/components/ChatPanel.svelte";
  import CommandPalette from "$lib/components/CommandPalette.svelte";
  import HelpPopover from "$lib/components/HelpPopover.svelte";
  import NewScenarioModal from "$lib/components/NewScenarioModal.svelte";
  import FieldGuideModal from "$lib/components/FieldGuideModal.svelte";
  import WelcomeModal from "$lib/components/WelcomeModal.svelte";
  import AiDownloadModal from "$lib/components/AiDownloadModal.svelte";
  import BackupReminderModal from "$lib/components/BackupReminderModal.svelte";
  import IntroTour from "$lib/components/IntroTour.svelte";

  let { children } = $props();

  const ws = workspaceState();
  const shell = shellState();

  type NavIcon = "dashboard" | "wallet" | "upload" | "planning" | "trends" | "sparkles" | "shield" | "settings";
  interface NavItem {
    href: string;
    label: string;
    desc: string;
    icon: NavIcon;
    kicker: string;
    group: "Home" | "Analyze" | "System";
  }
  const NAV: NavItem[] = [
    { href: "/",         label: "Dashboard", desc: "Overview & cash",   icon: "dashboard", kicker: "I",    group: "Home"    },
    { href: "/budget",   label: "Budget",    desc: "Income & bills",    icon: "wallet",    kicker: "II",   group: "Home"    },
    { href: "/library",  label: "Import",    desc: "Bank statements",   icon: "upload",    kicker: "III",  group: "Home"    },
    { href: "/planning", label: "Planning",  desc: "What-if & retire",  icon: "planning",  kicker: "IV",   group: "Analyze" },
    { href: "/trends",   label: "Trends",    desc: "Spend over time",   icon: "trends",    kicker: "V",    group: "Analyze" },
    { href: "/custom",   label: "Custom",    desc: "AI-built view",     icon: "sparkles",  kicker: "VI",   group: "Analyze" },
    { href: "/setup",    label: "Setup",     desc: "AI & self-check",   icon: "shield",    kicker: "VII",  group: "System"  },
    { href: "/options",  label: "Options",   desc: "Theme & text size", icon: "settings",  kicker: "VIII", group: "System"  },
  ];
  const NAV_GROUPS: Array<{ name: NavItem["group"]; items: NavItem[] }> = [
    { name: "Home",    items: NAV.filter((n) => n.group === "Home") },
    { name: "Analyze", items: NAV.filter((n) => n.group === "Analyze") },
    { name: "System",  items: NAV.filter((n) => n.group === "System") },
  ];

  /** Onboarding badge: the local model has never been downloaded, so the Setup
   *  tab (and the assistant toggle) carry a dot pointing the user at it. */
  const needsAssistantSetup = $derived(assistantMode() === "not_set_up");

  const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform);
  const cmdShortcutLabel = isMac ? "⌘K" : "Ctrl+K";

  onMount(() => {
    hydrateShellState();
    void refreshWorkspaces();
    void refreshAssistantSetup();

    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setModal("cmd");
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "a") {
        e.preventDefault();
        setShellPref("chatOpen", !shell.chatOpen);
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  async function createScenarioFromModal(name: string): Promise<void> {
    await api.createScenario(name);
    await refreshWorkspaces();
  }

  async function handleDeleteScenario(id: number): Promise<void> {
    if (!confirm("Delete this scenario? Its data will be removed.")) return;
    await api.deleteWorkspace(id);
    await refreshWorkspaces();
  }

  async function handleRenameWorkspace(id: number, name: string): Promise<void> {
    await api.renameWorkspace(id, name);
    await refreshWorkspaces();
  }

  async function handleCloneWorkspace(id: number, name: string): Promise<void> {
    const r = await api.cloneWorkspace(id, name);
    await refreshWorkspaces();
    // Switch the active workspace to the newly-cloned one so the user lands
    // on the scenario they just created instead of staring at the source.
    setActiveWorkspace(r.id);
  }


</script>

<div
  class="bk-root bk-ed"
  data-direction="editorial"
  data-theme={shell.theme}
  data-density={shell.density}
  data-mono={shell.mono}
  data-testid="app-shell"
  style:--font-scale={shell.fontScale}
  style:--font-size-base="{13 * shell.fontScale}px"
  style:height="100vh"
  style:width="100vw"
  style:position="relative"
  style:overflow-x="auto"
  style:overflow-y="hidden"
>
  <a href="#bk-main" class="bk-skip">Skip to main content</a>

  <div class="bk-shell" data-chat={shell.chatOpen} style="height: 100vh">
    <nav class="bk-nav bk-ribbon" aria-label="Primary" data-testid="topnav">
      <div class="bk-nav-top">
        <div class="bk-brand">
          <span class="bk-brand-mark" aria-hidden="true">B</span>
          <span>BudgetKit</span>
        </div>

        <div class="bk-nav-actions">
          <a
            class="bk-iconbtn"
            href="/options"
            aria-label="Preferences"
            title="Options"
            data-testid="nav-options-icon"
            aria-current={$page.url.pathname === "/options" ? "page" : undefined}
          ><Icon name="settings" size={16} /></a>
          <span class="bk-nav-sep" aria-hidden="true"></span>
          <button
            class="bk-iconbtn"
            aria-label="Open command palette"
            title={`Command palette  ${cmdShortcutLabel}`}
            data-testid="cmd-open"
            onclick={() => setModal("cmd")}
          ><Icon name="search" size={16} /></button>

          {#if ws.loading}
            <span class="bk-text-3" style="font-size: calc(12px * var(--font-scale, 1))">loading…</span>
          {:else if ws.error}
            <span class="bk-text-3" style="color: var(--negative); font-size: calc(12px * var(--font-scale, 1))" data-testid="ws-error">{ws.error}</span>
            <button
              type="button"
              class="bk-btn bk-btn-sm"
              data-testid="ws-retry"
              onclick={() => void refreshWorkspaces()}
            >Retry</button>
          {:else}
            <WorkspacePicker
              workspaces={ws.list}
              activeId={ws.activeId}
              onpick={setActiveWorkspace}
              oncreaterequest={() => setModal("new-scenario")}
              ondelete={handleDeleteScenario}
              onrename={handleRenameWorkspace}
              onclone={handleCloneWorkspace}
            />
          {/if}

          {#if !shell.chatOpen}
            <button
              class="bk-iconbtn"
              style="position: relative"
              aria-label="Open assistant"
              title={needsAssistantSetup ? "Assistant — not set up yet" : "Assistant"}
              data-testid="chat-toggle"
              onclick={() => setShellPref("chatOpen", true)}
            >
              <Icon name="chat" size={16} />
              {#if needsAssistantSetup}
                <span class="bk-nav-dot" data-float="true" data-testid="chat-toggle-badge"></span>
              {/if}
            </button>
          {/if}
        </div>
      </div>

      <div class="bk-ribbon-strip">
        {#each NAV_GROUPS as group, gi (group.name)}
          {#if gi > 0}
            <span class="bk-ribbon-divider" aria-hidden="true"></span>
          {/if}
          <div class="bk-ribbon-group" role="group" aria-label={group.name}>
            <div class="bk-ribbon-items">
              {#each group.items as item (item.href)}
                <a
                  href={item.href}
                  class="bk-nav-tab bk-ribbon-btn"
                  data-testid={`nav-${item.label.toLowerCase()}`}
                  aria-current={$page.url.pathname === item.href ? "page" : undefined}
                >
                  <span class="bk-ribbon-icon" aria-hidden="true">
                    <Icon name={item.icon} size={22} />
                  </span>
                  <span class="bk-ribbon-label">{item.label}</span>
                  <span class="bk-ribbon-desc">{item.desc}</span>
                  {#if needsAssistantSetup && item.href === "/setup"}
                    <span
                      class="bk-nav-dot"
                      data-float="true"
                      data-testid="nav-setup-badge"
                      title="The local assistant model isn't set up yet"
                    ></span>
                  {/if}
                </a>
              {/each}
            </div>
            <div class="bk-ribbon-group-label" aria-hidden="true">{group.name}</div>
          </div>
        {/each}
      </div>
    </nav>

    <div class="bk-body">
      <main
        id="bk-main"
        class="bk-main"
        data-testid="main"
        tabindex="-1"
      >
        <div class="bk-main-inner">
          {@render children()}
        </div>
      </main>

      {#if shell.chatOpen}
        <ChatPanel onclose={() => setShellPref("chatOpen", false)} />
      {/if}
    </div>
  </div>

  {#if shell.modal === "cmd"}
    <CommandPalette
      onclose={() => setModal(null)}
      onmodal={(m) => setModal(m)}
      onchattoggle={() => setShellPref("chatOpen", !shell.chatOpen)}
      chatOpen={shell.chatOpen}
    />
  {/if}
  {#if shell.modal === "new-scenario"}
    <NewScenarioModal
      onclose={() => setModal(null)}
      oncreate={createScenarioFromModal}
    />
  {/if}
  {#if shell.modal?.startsWith("help-")}
    <HelpPopover
      topic={shell.modal.slice(5)}
      onclose={() => setModal(null)}
    />
  {/if}
  {#if shell.modal?.startsWith("guide-")}
    <FieldGuideModal
      guideId={shell.modal.slice(6)}
      onclose={() => setModal(null)}
    />
  {/if}
  {#if shell.modal === "ai-download-confirm"}
    <AiDownloadModal onresolve={resolveAiDownloadConfirm} />
  {/if}
  {#if shell.modal === "first-backup"}
    <BackupReminderModal ondismiss={dismissBackupReminder} />
  {/if}
  {#if shell.welcomeOpen}
    <WelcomeModal onclose={(startTourAfter) => closeWelcome({ startTourAfter })} />
  {/if}
  {#if shell.tourOpen}
    <IntroTour onclose={() => closeTour(true)} />
  {/if}
</div>

<style>
  :global(html, body) {
    margin: 0;
    height: 100%;
    background: #0c0b08;
  }
  :global(html[data-theme="light"], html[data-theme="light"] body) {
    background: #f5f0e3;
  }
  :global(#app) {
    height: 100%;
  }
</style>
