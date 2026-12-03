import {
  cleanCommandSummary,
  esc,
  renderSafeMarkdown,
  splitUnifiedDiffByFile,
} from "./formatters.mjs";
import { createHostBridge } from "./host-bridge.mjs";
import { icon } from "./icons.mjs";
import {
  acceptSnapshot,
  beginThreadSwitch,
  clusterThreadsByProject,
  commitThreadRedirect,
  createMonitorUiState,
  getActionTarget,
  isSectionExpanded,
  toggleSectionExpanded,
} from "./snapshot-state.mjs";

const state = createMonitorUiState();
const host = createHostBridge();
const hostContextPayloads = new Map();
const copyPayloads = new Map();

function shortCwd(cwd) {
  if (!cwd) return "";
  const parts = String(cwd).replace(/\/+$/, "").split("/");
  return parts.slice(-2).join("/");
}

function fmtRelTime(tsSec) {
  if (!tsSec) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - Number(tsSec));
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

function fmtDuration(sec) {
  if (!sec || sec < 0) return "0s";
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

function isRunningStatus(status) {
  return status === "inProgress" || status === "active";
}

let toastClearTimer = null;
function setToast(text, kind = "") {
  state.toast = { text, kind };
  const el = document.getElementById("toast-bar");
  if (!el) return;
  el.className = `toast ${kind}`;
  el.textContent = text;
  if (toastClearTimer) clearTimeout(toastClearTimer);
  if (text && kind !== "err") {
    toastClearTimer = setTimeout(() => {
      if (state.toast?.text === text && el.textContent === text) {
        el.textContent = "";
      }
    }, 4500);
  }
}

function closeMoreMenu(shouldRender = false) {
  if (!state.moreMenuOpen) return;
  state.moreMenuOpen = false;
  if (shouldRender) {
    const menu = document.getElementById("more-actions-menu");
    if (menu) menu.classList.add("hidden");
  }
}

function registerHostContextPayload(id, label, text) {
  hostContextPayloads.set(id, { label, text });
  return id;
}

function registerCopyPayload(id, text) {
  copyPayloads.set(id, String(text || ""));
  return id;
}

async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function canUpdateHostContext() {
  return Boolean(state.hostCapabilities?.updateModelContext);
}

function canSendHostMessage() {
  return Boolean(state.hostCapabilities?.message);
}

async function attachContextToHost(label, text) {
  if (!canUpdateHostContext()) {
    setToast("当前视图不支持挂载上下文", "warn");
    return;
  }
  try {
    await host.updateModelContext(text);
    setToast(`已挂载「${label}」到对话上下文`, "ok");
  } catch (err) {
    setToast(`挂载失败: ${err?.message || err}`, "err");
  }
}

async function sendToHostConversation(text) {
  if (!canSendHostMessage()) {
    setToast("当前视图不支持直接发送到主对话", "warn");
    return;
  }
  try {
    await host.sendMessage(text);
    setToast("已通知架构师接管审查", "ok");
  } catch (err) {
    setToast(`发送失败: ${err?.message || err}`, "err");
  }
}

async function openFileInHost(filePath) {
  if (!filePath) return;
  try {
    const res = await host.openFile(filePath);
    if (res?.ok) {
      setToast(`已打开 ${shortCwd(filePath)}`, "ok");
    } else if (res?.unsupported) {
      setToast("当前视图不支持直接打开文件", "");
    } else {
      setToast(`无法打开文件: ${filePath}`, "err");
    }
  } catch {
    setToast("当前视图不支持直接打开文件", "");
  }
}

function buildStaticShell() {
  const root = document.getElementById("app");
  root.innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <div class="topbar-left">
          <button id="btn-history-toggle" type="button" class="btn-icon btn-sidebar-toggle" title="历史会话">
            ${icon("sidebar", 15)}
            <span id="sidebar-alert-pip" class="sidebar-alert-pip hidden"></span>
          </button>
          <button id="btn-session-title" type="button" class="session-title-btn" title="Codex Live · 点击展开历史会话">
            <span id="daemon-dot" class="dot dot-idle"></span>
            <span id="session-title-text" class="session-title-text">Codex Live</span>
          </button>
        </div>
        <div class="topbar-right">
          <button id="btn-new-session" type="button" class="btn-new-compact" title="新建受监工 Codex 会话">
            ${icon("plus", 14)}<span>新建</span>
          </button>
          <div id="topbar-actions-slot" class="topbar-actions-slot"></div>
        </div>
      </header>

      <section id="new-session-drawer" class="new-session-sheet hidden" aria-label="新建 Codex 会话">
        <div class="ns-head">
          <span>新建 Codex 会话</span>
          <button id="ns-close" type="button" class="btn-icon" title="关闭">${icon("x", 14)}</button>
        </div>
        <div class="ns-field">
          <label for="ns-cwd">工作目录</label>
          <input id="ns-cwd" type="text" list="ns-cwd-list" placeholder="/path/to/repo" autocomplete="off" />
          <datalist id="ns-cwd-list"></datalist>
        </div>
        <div class="ns-field">
          <label for="ns-prompt">首条任务指令（可选，⌘↵ 创建）</label>
          <textarea id="ns-prompt" placeholder="描述你想让 Codex 完成的任务，留空则创建待命会话…"></textarea>
        </div>
        <details class="ns-advanced">
          <summary>${icon("chevron", 11)}<span>高级选项（名称、Worktree、审图闸门、验货门禁）</span></summary>
          <div class="ns-adv-body">
            <div class="ns-field">
              <label for="ns-name">会话名称（可选）</label>
              <input id="ns-name" type="text" placeholder="如：重构鉴权中间件" autocomplete="off" />
            </div>
            <div class="ns-grid-2">
              <div class="ns-field">
                <label for="ns-mode">监工模式</label>
                <select id="ns-mode">
                  <option value="balanced" selected>balanced（均衡）</option>
                  <option value="strict">strict（严格）</option>
                  <option value="autonomous">autonomous（自主）</option>
                </select>
              </div>
              <div class="ns-field">
                <label for="ns-sandbox">沙盒权限</label>
                <select id="ns-sandbox">
                  <option value="workspace-write" selected>workspace-write</option>
                  <option value="read-only">read-only</option>
                  <option value="danger-full-access">danger-full-access</option>
                </select>
              </div>
            </div>
            <div class="ns-field">
              <label for="ns-verify">交卷验货命令（逗号分隔）</label>
              <input id="ns-verify" type="text" placeholder="如：npm test, npm run lint" autocomplete="off" />
            </div>
            <div class="ns-checks">
              <label class="ns-check"><input id="ns-worktree" type="checkbox" /><span>独立 Worktree</span></label>
              <label class="ns-check"><input id="ns-plan-gate" type="checkbox" /><span>动工前审图</span></label>
              <label class="ns-check"><input id="ns-structured" type="checkbox" /><span>强类型交付</span></label>
              <label class="ns-check"><input id="ns-autocompact" type="checkbox" /><span>高压自动压缩</span></label>
            </div>
          </div>
        </details>
        <div class="ns-footer">
          <button id="ns-cancel" type="button" class="btn-ghost">取消</button>
          <button id="ns-submit" type="button" class="btn-primary">创建并启动</button>
        </div>
      </section>

      <div class="workspace">
        <div id="sidebar-backdrop" class="sidebar-backdrop"></div>
        <aside id="history-sidebar" class="sidebar" aria-label="历史会话">
          <div class="sidebar-top">
            <div class="sidebar-head-row">
              <span class="sidebar-heading">${icon("history", 13)}<span>历史会话</span></span>
              <span id="sidebar-count" class="sidebar-count">0</span>
            </div>
            <div class="sidebar-search-wrap">
              <span class="sidebar-search-icon">${icon("search", 12)}</span>
              <input id="sidebar-search" class="sidebar-search" type="search" placeholder="搜索会话或项目…" autocomplete="off" />
            </div>
            <div id="sidebar-filter-seg" class="filter-seg" role="tablist" aria-label="筛选会话">
              <button type="button" class="filter-seg-btn active" data-filter="all">全部</button>
              <button type="button" class="filter-seg-btn" data-filter="running">运行</button>
              <button type="button" class="filter-seg-btn" data-filter="supervised">监工</button>
              <button type="button" class="filter-seg-btn" data-filter="desktop">Desktop</button>
            </div>
          </div>
          <div id="thread-list" class="thread-list"></div>
        </aside>

        <main class="detail-pane">
          <div class="subbar">
            <nav class="tabs-left" id="tabs-bar">
              <button type="button" class="tab-btn active" data-tab="live">对话</button>
              <button type="button" class="tab-btn" data-tab="workbench">Diff &amp; 终端</button>
              <button type="button" class="tab-btn hidden" data-tab="diff">Diff</button>
              <button type="button" class="tab-btn hidden" data-tab="commands">终端</button>
              <button type="button" class="tab-btn" data-tab="harness">治理</button>
            </nav>
            <div class="subbar-right">
              <div id="quiet-meta" class="quiet-meta"></div>
              <button id="btn-toggle-merge-tabs" type="button" class="btn-merge-icon" title="拆分或合并 Diff 与终端栏">${icon("columns", 13)}</button>
            </div>
          </div>

          <div id="notice-stack" class="notice-stack"></div>
          <div id="pending-slot"></div>

          <div class="tab-body-wrap">
            <section id="tab-body" class="tab-body"></section>
            <button id="btn-scroll-bottom" type="button" class="scroll-bottom-btn hidden" title="滚回底部">${icon("arrowDown", 12)}<span>回到底部</span></button>
          </div>

          <footer class="composer-wrap">
            <div class="composer-island">
              <div id="attach-bar" class="attach-bar hidden">
                <input id="attach-mentions" class="attach-input" type="text" placeholder="@文件引用（逗号分隔，如 src/auth.ts）" autocomplete="off" />
                <input id="attach-images" class="attach-input" type="text" placeholder="本地截图路径（逗号分隔）" autocomplete="off" />
              </div>
              <textarea id="steer-input" class="composer-input" rows="1" placeholder="给 Codex 发指令或纠偏… ⌘↵ 发送"></textarea>
              <div class="composer-foot">
                <div class="composer-foot-left">
                  <button id="btn-toggle-attach" type="button" class="btn-icon" title="附带 @文件引用 或 本地截图">${icon("paperclip", 13)}</button>
                  <div id="toast-bar" class="toast"></div>
                </div>
                <div class="composer-foot-right">
                  <button id="btn-steer-queue" type="button" class="btn-ghost btn-xs hidden" title="等当前命令跑完后再读取">排队</button>
                  <button id="btn-steer-interrupt" type="button" class="btn-primary btn-send-pill" title="发送指令">${icon("arrowUp", 13)}<span>发送</span></button>
                </div>
              </div>
            </div>
          </footer>
        </main>
      </div>
    </div>
  `;

  const drawerEl = document.getElementById("new-session-drawer");
  const nsCwdEl = document.getElementById("ns-cwd");
  const nsNameEl = document.getElementById("ns-name");
  const nsModeEl = document.getElementById("ns-mode");
  const nsSandboxEl = document.getElementById("ns-sandbox");
  const nsPromptEl = document.getElementById("ns-prompt");
  const nsVerifyEl = document.getElementById("ns-verify");
  const nsWorktreeEl = document.getElementById("ns-worktree");
  const nsPlanGateEl = document.getElementById("ns-plan-gate");
  const nsStructuredEl = document.getElementById("ns-structured");
  const nsAutoCompactEl = document.getElementById("ns-autocompact");
  const attachBarEl = document.getElementById("attach-bar");
  const attachMentionsEl = document.getElementById("attach-mentions");
  const attachImagesEl = document.getElementById("attach-images");
  const sidebarSearchEl = document.getElementById("sidebar-search");
  const filterSegEl = document.getElementById("sidebar-filter-seg");
  const sidebarEl = document.getElementById("history-sidebar");
  const backdropEl = document.getElementById("sidebar-backdrop");
  const tabBodyEl = document.getElementById("tab-body");
  const scrollBottomBtn = document.getElementById("btn-scroll-bottom");
  const input = document.getElementById("steer-input");

  const isNarrowViewport = () => window.innerWidth < 840;

  const syncSidebarVisibility = () => {
    sidebarEl.classList.toggle("drawer-open", Boolean(state.sidebarDrawerOpen));
    backdropEl.classList.toggle("visible", Boolean(state.sidebarDrawerOpen));
    sidebarEl.classList.toggle(
      "collapsed-desktop",
      Boolean(state.sidebarCollapsedDesktop),
    );
  };

  const toggleHistorySidebar = () => {
    if (isNarrowViewport()) {
      state.sidebarDrawerOpen = !state.sidebarDrawerOpen;
    } else {
      state.sidebarCollapsedDesktop = !state.sidebarCollapsedDesktop;
    }
    syncSidebarVisibility();
    if (state.sidebarDrawerOpen) sidebarSearchEl.focus();
  };

  const closeHistoryDrawer = () => {
    if (!state.sidebarDrawerOpen) return;
    state.sidebarDrawerOpen = false;
    syncSidebarVisibility();
  };

  document.getElementById("btn-history-toggle").addEventListener("click", toggleHistorySidebar);
  document.getElementById("btn-session-title").addEventListener("click", toggleHistorySidebar);
  backdropEl.addEventListener("click", closeHistoryDrawer);

  sidebarSearchEl.addEventListener("input", () => {
    state.sidebarQuery = sidebarSearchEl.value || "";
    if (state.snapshot) renderThreadLists(state.snapshot);
  });

  filterSegEl.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-filter]");
    if (!btn) return;
    state.sidebarFilter = btn.dataset.filter || "all";
    for (const b of filterSegEl.querySelectorAll(".filter-seg-btn")) {
      b.classList.toggle("active", b.dataset.filter === state.sidebarFilter);
    }
    if (state.snapshot) renderThreadLists(state.snapshot);
  });

  const updateScrollBottomBtn = () => {
    const dist = tabBodyEl.scrollHeight - tabBodyEl.scrollTop - tabBodyEl.clientHeight;
    const show =
      state.activeTab === "live" &&
      tabBodyEl.scrollHeight > tabBodyEl.clientHeight + 160 &&
      dist > 120;
    scrollBottomBtn.classList.toggle("hidden", !show);
  };
  tabBodyEl.addEventListener("scroll", updateScrollBottomBtn, { passive: true });
  scrollBottomBtn.addEventListener("click", () => {
    tabBodyEl.scrollTo({ top: tabBodyEl.scrollHeight, behavior: "smooth" });
  });

  document.addEventListener("click", (ev) => {
    if (state.moreMenuOpen && !ev.target.closest(".more-menu-wrap")) {
      closeMoreMenu(true);
    }
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (state.moreMenuOpen) closeMoreMenu(true);
      if (state.sidebarDrawerOpen) closeHistoryDrawer();
      if (!drawerEl.classList.contains("hidden")) closeNewSessionDrawer(false);
    }
  });

  const parseCsvList = (val) =>
    String(val || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  document.getElementById("btn-toggle-attach").addEventListener("click", () => {
    attachBarEl.classList.toggle("hidden");
    if (!attachBarEl.classList.contains("hidden")) {
      attachMentionsEl.focus();
    }
  });

  const closeNewSessionDrawer = (clearFields = false) => {
    drawerEl.classList.add("hidden");
    if (clearFields) {
      nsNameEl.value = "";
      nsPromptEl.value = "";
      nsVerifyEl.value = "";
      nsWorktreeEl.checked = false;
      nsPlanGateEl.checked = false;
      nsStructuredEl.checked = false;
      nsAutoCompactEl.checked = false;
    }
  };

  const openNewSessionDrawer = () => {
    closeMoreMenu(true);
    closeHistoryDrawer();
    const defaultCwd =
      state.snapshot?.selected?.worktree?.repoRoot ||
      state.snapshot?.selected?.cwd ||
      state.snapshot?.workspaceDefaults?.defaultCwd ||
      "";
    if (!nsCwdEl.value.trim() && defaultCwd) {
      nsCwdEl.value = defaultCwd;
    }
    drawerEl.classList.remove("hidden");
    if (nsCwdEl.value.trim()) nsPromptEl.focus();
    else nsCwdEl.focus();
  };

  document.getElementById("btn-new-session").addEventListener("click", () => {
    if (drawerEl.classList.contains("hidden")) openNewSessionDrawer();
    else closeNewSessionDrawer(false);
  });
  document.getElementById("ns-close").addEventListener("click", () => closeNewSessionDrawer(false));
  document.getElementById("ns-cancel").addEventListener("click", () => closeNewSessionDrawer(false));

  const submitNewSession = async () => {
    const cwd =
      nsCwdEl.value.trim() ||
      state.snapshot?.selected?.worktree?.repoRoot ||
      state.snapshot?.selected?.cwd ||
      state.snapshot?.workspaceDefaults?.defaultCwd ||
      "";
    const prompt = nsPromptEl.value.trim();
    const worktree = Boolean(nsWorktreeEl.checked);
    await runUiAction(
      {
        action: "create_session",
        cwd: cwd || undefined,
        name: nsNameEl.value.trim() || undefined,
        mode: nsModeEl.value || "balanced",
        sandbox: nsSandboxEl.value || "workspace-write",
        worktree,
        requirePlanApproval: Boolean(nsPlanGateEl.checked),
        verifyCommands: parseCsvList(nsVerifyEl.value).length ? parseCsvList(nsVerifyEl.value) : undefined,
        structuredDelivery: Boolean(nsStructuredEl.checked),
        autoCompact: Boolean(nsAutoCompactEl.checked),
        prompt: prompt || undefined,
        mentions: parseCsvList(attachMentionsEl.value).length ? parseCsvList(attachMentionsEl.value) : undefined,
        images: parseCsvList(attachImagesEl.value).length ? parseCsvList(attachImagesEl.value) : undefined,
      },
      () => {
        closeNewSessionDrawer(true);
        state.activeTab = "live";
        state.lastTabRenderKey = "";
        setToast(worktree ? "已在独立 Worktree 创建会话" : "已创建会话", "ok");
      },
      { redirectToReturnedThread: true },
    );
  };

  document.getElementById("ns-submit").addEventListener("click", submitNewSession);
  drawerEl.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
      ev.preventDefault();
      submitNewSession();
    }
  });

  const switchToThread = (nextId) => {
    closeMoreMenu(false);
    closeHistoryDrawer();
    if (!beginThreadSwitch(state, nextId)) return;
    state.lastTabRenderKey = "";
    setToast("切换会话中…", "");
    renderAll();
    pollOnce(true, { force: true });
  };

  document.getElementById("tabs-bar").addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-tab]");
    if (!btn) return;
    state.activeTab = btn.dataset.tab;
    state.lastTabRenderKey = "";
    renderAll();
    if (
      (state.activeTab === "diff" || state.activeTab === "workbench") &&
      state.snapshot?.selected &&
      !state.snapshot.selected.diff &&
      state.snapshot.selected.diffHash
    ) {
      pollOnce(false, { force: true });
    }
  });

  document.getElementById("btn-toggle-merge-tabs").addEventListener("click", () => {
    state.mergeDiffAndCommands = !state.mergeDiffAndCommands;
    if (state.mergeDiffAndCommands) {
      if (state.activeTab === "diff") {
        state.activeTab = "workbench";
        state.workbenchFilter = "diff";
      } else if (state.activeTab === "commands") {
        state.activeTab = "workbench";
        state.workbenchFilter = "commands";
      }
    } else if (state.activeTab === "workbench") {
      state.activeTab = state.workbenchFilter === "commands" ? "commands" : "diff";
    }
    state.lastTabRenderKey = "";
    renderAll();
  });

  const autoResizeInput = () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(132, Math.max(26, input.scrollHeight))}px`;
  };

  const forkThread = async (threadId, message = "") => {
    await runUiAction(
      { action: "fork", threadId, message: message || undefined },
      () => {
        if (message) {
          input.value = "";
          autoResizeInput();
        }
        state.activeTab = "live";
        state.lastTabRenderKey = "";
        setToast(message ? "已 Fork 并发送指令" : "已 Fork 并接管实时流", "ok");
      },
      { redirectToReturnedThread: true },
    );
  };

  const sendSteer = async (strategy) => {
    const message = input.value.trim();
    const target = getActionTarget(state);
    if (!target.ready) {
      setToast(state.switching ? "切换中…" : "请先选择会话", "err");
      return;
    }
    if (!message) {
      setToast("请输入指令内容", "err");
      return;
    }
    if (state.snapshot?.selected?.writerLocked) {
      await forkThread(target.threadId, message);
      return;
    }
    const mentions = parseCsvList(attachMentionsEl.value);
    const images = parseCsvList(attachImagesEl.value);
    await runUiAction(
      {
        action: "steer",
        threadId: target.threadId,
        turnId: target.turnId || undefined,
        message,
        mentions: mentions.length ? mentions : undefined,
        images: images.length ? images : undefined,
        strategy,
      },
      () => {
        input.value = "";
        autoResizeInput();
        attachMentionsEl.value = "";
        attachImagesEl.value = "";
        setToast(strategy === "queue" ? "已加入队列" : "已发送", "ok");
      },
    );
  };

  input.addEventListener("input", () => {
    autoResizeInput();
    updateForkButtonLabels();
  });
  input.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
      ev.preventDefault();
      sendSteer("interrupt");
    }
  });

  document.getElementById("btn-steer-interrupt").addEventListener("click", () => sendSteer("interrupt"));
  document.getElementById("btn-steer-queue").addEventListener("click", () => sendSteer("queue"));

  // Sidebar delegation
  document.getElementById("thread-list").addEventListener("click", (ev) => {
    const clusterHead = ev.target.closest("button[data-cluster-key]");
    if (clusterHead) {
      toggleSectionExpanded(
        state,
        clusterHead.dataset.clusterKey,
        clusterHead.dataset.clusterDefault === "true",
      );
      if (state.snapshot) renderThreadLists(state.snapshot);
      return;
    }
    const item = ev.target.closest("button[data-thread-id]");
    if (item) switchToThread(item.dataset.threadId);
  });

  // Unified handler for topbar actions & notice strips
  const handleActionClick = async (ev) => {
    const moreToggle = ev.target.closest("button[data-toggle-more]");
    if (moreToggle) {
      ev.stopPropagation();
      state.moreMenuOpen = !state.moreMenuOpen;
      const menu = document.getElementById("more-actions-menu");
      if (menu) menu.classList.toggle("hidden", !state.moreMenuOpen);
      return;
    }

    const uiCmd = ev.target.closest("button[data-ui-cmd]");
    if (uiCmd) {
      closeMoreMenu(true);
      const cmd = uiCmd.dataset.uiCmd;
      if (cmd === "refresh") {
        state.lastTabRenderKey = "";
        pollOnce(true, { force: true });
      } else if (cmd === "toggle_live") {
        state.livePolling = !state.livePolling;
        if (state.livePolling) {
          setToast("已恢复实时同步", "ok");
          schedulePoll(50);
        } else {
          if (state.pollTimer) {
            clearTimeout(state.pollTimer);
            state.pollTimer = null;
          }
          setToast("已暂停自动刷新", "warn");
        }
        renderAll();
      }
      return;
    }

    const hostMsgBtn = ev.target.closest("button[data-host-send]");
    if (hostMsgBtn) {
      closeMoreMenu(true);
      await sendToHostConversation(hostMsgBtn.dataset.hostSend);
      return;
    }

    const btn = ev.target.closest("button[data-action]");
    if (!btn || btn.disabled) return;
    closeMoreMenu(true);
    const target = getActionTarget(state);
    const threadId = btn.dataset.threadId || target.threadId;
    const turnId = btn.dataset.turnId || target.turnId || undefined;
    if (!target.ready || !threadId || threadId !== target.threadId) return;

    const action = btn.dataset.action;
    if (action === "interrupt") {
      await runUiAction({ action: "interrupt", threadId, turnId }, () =>
        setToast("已停止当前回合", "ok"),
      );
    } else if (action === "attach") {
      await runUiAction({ action: "attach", threadId }, () =>
        setToast("已接管实时流", "ok"),
      );
    } else if (action === "detach") {
      await runUiAction({ action: "detach", threadId }, () =>
        setToast("已解除监工", "ok"),
      );
    } else if (action === "fork") {
      await forkThread(threadId, input.value.trim());
    } else if (action === "compact") {
      await runUiAction({ action: "compact", threadId, reanchor: true }, () =>
        setToast("已压缩上下文", "ok"),
      );
    } else if (action === "review") {
      await runUiAction(
        { action: "review", threadId, target: "uncommittedChanges", engine: "structured" },
        () => {
          state.activeTab = "live";
          state.lastTabRenderKey = "";
          setToast("已启动独立盲审", "ok");
        },
        { redirectToReturnedThread: true },
      );
    } else if (action === "revert") {
      const restoreFiles = btn.dataset.restoreFiles === "true";
      await runUiAction({ action: "revert", threadId, turnId, restoreFiles }, (res) => {
        state.lastTabRenderKey = "";
        setToast(res?.result?.filesRestored?.restored ? "已回滚对话与工作区" : "已回滚本轮对话", "ok");
      });
    } else if (action === "handoff") {
      await runUiAction(
        { action: "handoff", threadId, restoreFiles: true },
        () => {
          state.activeTab = "live";
          state.lastTabRenderKey = "";
          setToast("已切换到干净新线程接力", "ok");
        },
        { redirectToReturnedThread: true },
      );
    } else if (action === "worktree_merge") {
      await runUiAction({ action: "worktree_merge", threadId, cleanup: true }, () =>
        setToast("Worktree 已合并回主分支", "ok"),
      );
    } else if (action === "worktree_remove") {
      await runUiAction({ action: "worktree_remove", threadId }, () =>
        setToast("已清理 Worktree", "ok"),
      );
    }
  };

  document.getElementById("topbar-actions-slot").addEventListener("click", handleActionClick);
  document.getElementById("notice-stack").addEventListener("click", handleActionClick);

  document.getElementById("pending-slot").addEventListener("input", (ev) => {
    const inp = ev.target.closest("input[data-reply-req]");
    if (inp) state.replyDrafts.set(inp.dataset.replyReq, inp.value);
  });

  document.getElementById("pending-slot").addEventListener("click", async (ev) => {
    const hostSendBtn = ev.target.closest("button[data-host-send]");
    if (hostSendBtn) {
      await sendToHostConversation(hostSendBtn.dataset.hostSend);
      return;
    }
    const btn = ev.target.closest("button[data-respond-req]");
    if (!btn || btn.disabled) return;
    const target = getActionTarget(state);
    const threadId = btn.dataset.threadId || target.threadId;
    if (!target.ready || !threadId || threadId !== target.threadId) return;

    const requestId = btn.dataset.respondReq;
    const decision = btn.dataset.decision || undefined;
    const kind = btn.dataset.kind;
    const draft = (state.replyDrafts.get(requestId) || "").trim();

    if (kind === "plan_approval") {
      await runUiAction(
        { action: "respond", threadId, requestId, decision: decision || "accept", reply: draft || undefined },
        () => {
          state.replyDrafts.delete(requestId);
          setToast(decision === "decline" ? "已退回方案修改" : "已批复方案，继续执行", "ok");
        },
      );
      return;
    }
    if (kind === "ask_supervisor" || kind === "user_input") {
      if (!draft) {
        setToast("请先输入回复", "err");
        return;
      }
      await runUiAction({ action: "respond", threadId, requestId, reply: draft }, () => {
        state.replyDrafts.delete(requestId);
        setToast("已回复 Codex", "ok");
      });
      return;
    }
    await runUiAction(
      { action: "respond", threadId, requestId, decision, steerAfter: draft || undefined },
      () => {
        state.replyDrafts.delete(requestId);
        setToast(`已提交: ${decision}`, "ok");
      },
    );
  });

  tabBodyEl.addEventListener("click", async (ev) => {
    const inlineStop = ev.target.closest("button[data-action='interrupt']");
    if (inlineStop) {
      await handleActionClick(ev);
      return;
    }
    const wbFilterBtn = ev.target.closest("button[data-wb-filter]");
    if (wbFilterBtn) {
      state.workbenchFilter = wbFilterBtn.dataset.wbFilter || "all";
      state.lastTabRenderKey = "";
      renderAll();
      return;
    }
    const copyBtn = ev.target.closest("button[data-copy-id]");
    if (copyBtn) {
      ev.stopPropagation();
      const text = copyPayloads.get(copyBtn.dataset.copyId);
      if (text !== undefined) {
        copyTextToClipboard(text).then((ok) =>
          setToast(ok ? "已复制" : "复制失败", ok ? "ok" : "err"),
        );
      }
      return;
    }
    const ctxBtn = ev.target.closest("button[data-ctx-id]");
    if (ctxBtn) {
      ev.stopPropagation();
      const entry = hostContextPayloads.get(ctxBtn.dataset.ctxId);
      if (entry) await attachContextToHost(entry.label, entry.text);
      return;
    }
    const hostSendBtn = ev.target.closest("button[data-host-send]");
    if (hostSendBtn) {
      ev.stopPropagation();
      await sendToHostConversation(hostSendBtn.dataset.hostSend);
      return;
    }
    const reviewRejectBtn = ev.target.closest("button[data-action='review_reject']");
    if (reviewRejectBtn && !reviewRejectBtn.disabled) {
      ev.stopPropagation();
      const target = getActionTarget(state);
      const threadId = reviewRejectBtn.dataset.threadId || target.threadId;
      if (!target.ready || !threadId) return;
      await runUiAction({ action: "review_reject", threadId }, () =>
        setToast("已打回原线程修复", "ok"),
      );
      return;
    }
    const fileBtn = ev.target.closest("button[data-open-file]");
    if (fileBtn) {
      ev.stopPropagation();
      await openFileInHost(fileBtn.dataset.openFile);
      return;
    }
    const bulkBtn = ev.target.closest("button[data-bulk-acc]");
    if (bulkBtn) {
      const expand = bulkBtn.dataset.bulkExpand === "true";
      const keys = (bulkBtn.dataset.bulkKeys || "").split(",").filter(Boolean);
      for (const k of keys) state.collapseOverrides.set(k, expand);
      state.lastTabRenderKey = "";
      renderAll();
      return;
    }
    const accBtn = ev.target.closest("button[data-acc-key]");
    if (accBtn) {
      toggleSectionExpanded(
        state,
        accBtn.dataset.accKey,
        accBtn.dataset.accDefault === "true",
      );
      state.lastTabRenderKey = "";
      renderAll();
      return;
    }
    const harnessBtn = ev.target.closest("button[data-harness-action]");
    if (harnessBtn && !harnessBtn.disabled) {
      ev.stopPropagation();
      const target = getActionTarget(state);
      if (!target.ready) return;
      const act = harnessBtn.dataset.harnessAction;
      const lessonId = harnessBtn.dataset.lessonId;
      const cwd =
        state.snapshot?.selected?.worktree?.repoRoot ||
        state.snapshot?.selected?.cwd ||
        null;
      const threadId = target.threadId;
      if (act === "toggle") {
        const enabled = harnessBtn.dataset.nextEnabled === "true";
        await runUiAction(
          { action: "harness_toggle", lessonId, enabled, cwd, threadId },
          () => setToast(enabled ? "已启用规则" : "已停用规则", "ok"),
        );
      } else if (act === "delete") {
        await runUiAction(
          { action: "harness_delete", lessonId, cwd, threadId },
          () => setToast("已删除规则", "ok"),
        );
      } else if (act === "sync_agents") {
        await runUiAction(
          { action: "harness_sync_agents", cwd, threadId },
          (res) => setToast(`已同步 ${res?.result?.syncedCount ?? 0} 条规则到 AGENTS.md`, "ok"),
        );
      }
    }
  });
}

async function runUiAction(args, onOk, opts = {}) {
  if (state.actionBusy) return;
  const actionEpoch = state.selectionEpoch;
  state.actionBusy = true;
  updateComposerState();
  setToast("执行中…", "");
  try {
    const res = await host.callTool("codex_ui_action", args);
    if (res?.isError) {
      setToast(res.content?.[0]?.text || "操作失败", "err");
      return;
    }
    const actionResult = res?.structuredContent?.actionResult;
    const snap = res?.structuredContent?.snapshot;
    if (actionResult && actionResult.ok === false) {
      if (snap) {
        applySnapshot(snap, { epoch: actionEpoch, requestedThreadId: args.threadId });
      }
      setToast(
        actionResult.error || "操作未能完成",
        actionResult.code === "WRITER_LOCKED" ? "warn" : "err",
      );
      return;
    }
    if (opts.redirectToReturnedThread && actionResult?.threadId) {
      const redirected = commitThreadRedirect(state, actionResult.threadId, snap, {
        epoch: actionEpoch,
      });
      if (redirected.accepted) renderAll();
    } else if (snap) {
      applySnapshot(snap, { epoch: actionEpoch, requestedThreadId: args.threadId });
    }
    if (onOk) onOk(actionResult);
  } catch (err) {
    setToast(err?.message || String(err), "err");
  } finally {
    state.actionBusy = false;
    updateComposerState();
    schedulePoll(300);
  }
}

function applySnapshot(snapshot, meta = {}) {
  const outcome = acceptSnapshot(state, snapshot, meta);
  if (!outcome.accepted) return false;
  renderAll();
  return true;
}

function updateForkButtonLabels() {
  const input = document.getElementById("steer-input");
  const hasDraft = Boolean(input && input.value.trim());
  const label = hasDraft ? "Fork 并发送" : "Fork 接管";
  for (const el of document.querySelectorAll("[data-fork-text]")) {
    el.textContent = label;
  }
}

function updateComposerState() {
  const target = getActionTarget(state);
  const btnInt = document.getElementById("btn-steer-interrupt");
  const btnQ = document.getElementById("btn-steer-queue");
  const btnNs = document.getElementById("ns-submit");
  const sel = state.snapshot?.selected;
  const isLocked = Boolean(sel?.writerLocked);
  const running = isRunningStatus(sel?.turnStatus);

  if (btnInt) {
    btnInt.disabled = !target.ready;
    if (isLocked) {
      btnInt.innerHTML = `${icon("fork", 12)}<span>Fork 发送</span>`;
      btnInt.title = "基于完整上下文在共享守护进程 Fork 并发送";
    } else if (running) {
      btnInt.innerHTML = `${icon("bolt", 12)}<span>打断发送</span>`;
      btnInt.title = "立即打断当前命令并发送（⌘↵）";
    } else {
      btnInt.innerHTML = `${icon("arrowUp", 13)}<span>发送</span>`;
      btnInt.title = "发送指令（⌘↵）";
    }
  }
  if (btnQ) {
    btnQ.disabled = !target.ready || isLocked;
    btnQ.classList.toggle("hidden", !running || isLocked);
  }
  if (btnNs) btnNs.disabled = state.actionBusy;
}

function renderAll() {
  const snap = state.snapshot;
  const daemonDot = document.getElementById("daemon-dot");
  const titleText = document.getElementById("session-title-text");
  const titleBtn = document.getElementById("btn-session-title");
  const alertPip = document.getElementById("sidebar-alert-pip");

  if (!snap) {
    daemonDot.className = "dot dot-idle";
    titleText.textContent = "Codex Live";
    return;
  }

  const sel = snap.selected;
  const selRunning = isRunningStatus(sel?.turnStatus);
  if (!snap.daemon?.connected) {
    daemonDot.className = "dot dot-danger";
  } else if (sel?.pendingRequests?.length > 0 || sel?.writerLocked) {
    daemonDot.className = "dot dot-warn";
  } else if (selRunning) {
    daemonDot.className = "dot dot-pulse";
  } else {
    daemonDot.className = "dot dot-live";
  }

  const daemonInfo = snap.daemon?.connected
    ? `${snap.daemon.activeTransport || "daemon"}${snap.daemon.daemonVersion ? ` v${snap.daemon.daemonVersion}` : ""}`
    : "Daemon 未连接";
  titleText.textContent = sel ? sel.name || sel.threadId.slice(0, 12) : "Codex Live";
  titleBtn.title = [
    sel?.name || sel?.threadId || "Codex Live",
    sel?.cwd || "",
    daemonInfo,
    state.livePolling ? "实时同步中" : "已暂停自动刷新",
  ]
    .filter(Boolean)
    .join(" · ");

  if (alertPip) {
    alertPip.classList.toggle("hidden", !(snap.counts?.pendingApprovals > 0));
  }

  renderRecentCwdOptions(snap);
  renderThreadLists(snap);
  renderSelectedThread(snap);
}

let lastCwdDatalistKey = "";
function renderRecentCwdOptions(snap) {
  const dl = document.getElementById("ns-cwd-list");
  if (!dl) return;
  const cwds = snap?.workspaceDefaults?.recentCwds || [];
  const key = cwds.join("\n");
  if (key === lastCwdDatalistKey) return;
  lastCwdDatalistKey = key;
  dl.innerHTML = cwds.map((dir) => `<option value="${esc(dir)}"></option>`).join("");
}

function renderThreadLists(snap) {
  const threads = snap.threads || [];
  const selectedId = state.selectedThreadId || snap.selectedThreadId;
  const groups = clusterThreadsByProject(threads, {
    filter: state.sidebarFilter,
    query: state.sidebarQuery,
  });
  const matchedTotal = groups.reduce((acc, g) => acc + g.threads.length, 0);

  const countEl = document.getElementById("sidebar-count");
  if (countEl) countEl.textContent = `${matchedTotal}`;

  const listEl = document.getElementById("thread-list");
  if (!listEl) return;

  if (threads.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state" style="padding:28px 12px">
        <div>暂无会话，点右上角「新建」开始</div>
      </div>
    `;
    return;
  }
  if (groups.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state" style="padding:28px 12px">
        <div>没有匹配的会话</div>
      </div>
    `;
    return;
  }

  const searching = Boolean(state.sidebarQuery.trim());
  listEl.innerHTML = groups
    .map((grp, idx) => {
      const clusterKey = `cluster:${grp.key}`;
      const hasSelected = grp.threads.some((t) => t.id === selectedId);
      const defaultOpen =
        searching || hasSelected || grp.runningCount > 0 || grp.pendingCount > 0 || idx < 3;
      const open = isSectionExpanded(state, clusterKey, defaultOpen);

      const statusPip =
        grp.pendingCount > 0
          ? `<span class="dot dot-warn"></span>`
          : grp.runningCount > 0
            ? `<span class="dot dot-pulse"></span>`
            : "";

      const itemsHtml = open
        ? `<div class="cluster-body">${grp.threads
            .map((t) => {
              const active = t.id === selectedId ? "active" : "";
              const forkCls = t._isForkChild ? "is-fork-child" : "";
              const running = isRunningStatus(t.status);
              const dotCls =
                t.pendingCount > 0 || t.writerLocked
                  ? "dot dot-warn"
                  : running
                    ? "dot dot-pulse"
                    : t.supervised
                      ? "dot dot-live"
                      : "dot dot-idle";
              const title = t.name || t.preview || t.id.slice(0, 12);
              const tip = [title, t.model || "", t.worktreeBranch ? `worktree:${t.worktreeBranch}` : ""]
                .filter(Boolean)
                .join(" · ");
              return `
                <button type="button" class="thread-item ${active} ${forkCls}" data-thread-id="${esc(t.id)}" title="${esc(tip)}">
                  <span class="thread-item-main">
                    ${t._isForkChild ? icon("corner", 11) : ""}
                    <span class="${dotCls}"></span>
                    <span class="thread-item-label">${esc(title)}</span>
                  </span>
                  <span class="thread-item-time">${esc(fmtRelTime(t.updatedAt))}</span>
                </button>
              `;
            })
            .join("")}</div>`
        : "";

      return `
        <div class="cluster-group ${open ? "open" : ""}">
          <button type="button" class="cluster-head" data-cluster-key="${esc(clusterKey)}" data-cluster-default="${defaultOpen}" title="${esc(grp.fullPath || grp.label)}">
            <span class="cluster-head-left">
              <span class="chev">${icon("chevron", 11)}</span>
              <span class="cluster-name">${esc(grp.label)}</span>
            </span>
            <span class="cluster-head-right">${statusPip}<span>${grp.threads.length}</span></span>
          </button>
          ${itemsHtml}
        </div>
      `;
    })
    .join("");
}

function renderSelectedThread(snap) {
  const sel = snap.selected;
  const topbarActions = document.getElementById("topbar-actions-slot");
  const quietMeta = document.getElementById("quiet-meta");
  const noticeStack = document.getElementById("notice-stack");
  const pendingSlot = document.getElementById("pending-slot");
  const tabBody = document.getElementById("tab-body");

  const fCount = sel?.diffStats?.files?.length || 0;
  const cCount = sel?.commands?.length || 0;
  const lCount = snap.harness?.lessons?.length || 0;
  const wbTotal = fCount + cCount;

  const mergeBtn = document.getElementById("btn-toggle-merge-tabs");
  if (mergeBtn) {
    mergeBtn.innerHTML = state.mergeDiffAndCommands ? icon("columns", 13) : icon("layers", 13);
    mergeBtn.title = state.mergeDiffAndCommands
      ? "拆分「Diff」与「终端」为独立标签"
      : "合并「Diff」与「终端」为一个标签";
  }

  for (const btn of document.querySelectorAll("#tabs-bar .tab-btn")) {
    const k = btn.dataset.tab;
    if (k === "workbench") {
      btn.classList.toggle("hidden", !state.mergeDiffAndCommands);
      btn.innerHTML = wbTotal > 0 ? `Diff &amp; 终端 <span class="tab-count">${wbTotal}</span>` : "Diff &amp; 终端";
    } else if (k === "diff") {
      btn.classList.toggle("hidden", state.mergeDiffAndCommands);
      btn.innerHTML = fCount > 0 ? `Diff <span class="tab-count">${fCount}</span>` : "Diff";
    } else if (k === "commands") {
      btn.classList.toggle("hidden", state.mergeDiffAndCommands);
      btn.innerHTML = cCount > 0 ? `终端 <span class="tab-count">${cCount}</span>` : "终端";
    } else if (k === "harness") {
      btn.innerHTML = lCount > 0 ? `治理 <span class="tab-count">${lCount}</span>` : "治理";
    }
    btn.classList.toggle("active", k === state.activeTab);
  }

  if (!sel) {
    updateComposerState();
    topbarActions.innerHTML = renderMoreMenuPopover(null, true);
    quietMeta.innerHTML = "";
    noticeStack.innerHTML = "";
    pendingSlot.innerHTML = "";
    state.lastTabRenderKey = "";
    tabBody.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">${icon("spark", 18)}</div>
        <div>点击左上角打开历史会话，或点击右上角「新建」启动一个新的 Codex 会话。</div>
      </div>
    `;
    return;
  }

  const running = isRunningStatus(sel.turnStatus);
  const ctxPct = sel.contextUsage?.fillPercent;
  const diffAdded = sel.diffStats?.addedLines || 0;
  const diffRemoved = sel.diffStats?.removedLines || 0;
  const actionsReady = getActionTarget(state).ready;
  const disabledAttr = actionsReady ? "" : "disabled";
  const boundAttrs = `data-thread-id="${esc(sel.threadId)}" data-turn-id="${esc(sel.turnId || "")}"`;
  const hasDraft = Boolean(document.getElementById("steer-input")?.value?.trim());
  const forkBtnText = hasDraft ? "Fork 并发送" : "Fork 接管";
  updateComposerState();

  // Single contextual primary button in topbar (only when needed) + sleek `···` menu
  let primaryBtn = "";
  if (sel.canAttach) {
    if (sel.writerLocked || sel.desktopOwned) {
      primaryBtn = `<button type="button" class="btn-outline btn-xs" data-action="fork" ${boundAttrs} ${disabledAttr}>${icon("fork", 12)}<span data-fork-text="1">${esc(forkBtnText)}</span></button>`;
    } else {
      primaryBtn = `<button type="button" class="btn-outline btn-xs" data-action="attach" ${boundAttrs} ${disabledAttr}>${icon("play", 11)}<span>接管</span></button>`;
    }
  } else if (running && !sel.writerLocked) {
    primaryBtn = `<button type="button" class="btn-danger btn-xs" data-action="interrupt" ${boundAttrs} ${disabledAttr}>${icon("stop", 11)}<span>停止</span></button>`;
  }

  topbarActions.innerHTML = `${primaryBtn}${renderMoreMenuPopover(sel, actionsReady)}`;

  // Whisper-quiet single-line telemetry on subbar right
  const metaBits = [];
  if (sel.model) metaBits.push(`<span class="mono meta-hide-sm">${esc(sel.model)}</span>`);
  if (diffAdded || diffRemoved) {
    metaBits.push(
      `<span class="mono"><span class="diff-plus">+${diffAdded}</span> <span class="diff-minus">-${diffRemoved}</span></span>`,
    );
  }
  if (ctxPct != null) {
    metaBits.push(
      ctxPct >= 85
        ? `<span class="tag tag-danger mono">${ctxPct}%</span>`
        : `<span class="mono meta-hide-sm">${ctxPct}%</span>`,
    );
  }
  if (sel.completionGate?.enabled) {
    const cg = sel.completionGate;
    metaBits.push(
      `<span class="tag ${cg.passed ? "tag-live" : cg.retriesExhausted ? "tag-danger" : "tag-warn"}">${cg.passed ? "验货通过" : cg.retriesExhausted ? "验货未过" : "验货门禁"}</span>`,
    );
  }
  quietMeta.innerHTML = metaBits.join('<span class="sep meta-hide-sm">·</span>');

  // Slim one-line contextual notices (only rendered when truly actionable)
  const notices = [];
  if (sel.writerLocked) {
    notices.push(`
      <div class="whisper-strip warn">
        <div class="whisper-strip-copy">${icon("lock", 13)}<span>Desktop 占用写锁，建议 Fork 到共享守护进程继续</span></div>
        <div class="whisper-strip-actions">
          <button type="button" class="btn-primary btn-xs" data-action="fork" ${boundAttrs} ${disabledAttr}><span data-fork-text="1">${esc(forkBtnText)}</span></button>
          <button type="button" class="btn-ghost btn-xs" data-action="attach" ${boundAttrs} ${disabledAttr}>重试</button>
        </div>
      </div>
    `);
  }
  if (sel.worktree && !sel.worktree.cleanedUp) {
    notices.push(`
      <div class="whisper-strip info">
        <div class="whisper-strip-copy">${icon("branch", 13)}<span>Worktree <span class="mono">${esc(sel.worktree.branch)}</span></span></div>
        <div class="whisper-strip-actions">
          <button type="button" class="btn-success btn-xs" data-action="worktree_merge" ${boundAttrs} ${disabledAttr}>合并回主干</button>
          <button type="button" class="btn-ghost btn-xs" data-action="worktree_remove" ${boundAttrs} ${disabledAttr}>清理</button>
        </div>
      </div>
    `);
  }
  if (ctxPct != null && ctxPct >= 85 && sel.source === "supervised") {
    notices.push(`
      <div class="whisper-strip warn">
        <div class="whisper-strip-copy">${icon("compress", 13)}<span>上下文占用 ${ctxPct}%，建议原地压缩</span></div>
        <div class="whisper-strip-actions">
          <button type="button" class="btn-warn btn-xs" data-action="compact" ${boundAttrs} ${disabledAttr}>立即压缩</button>
        </div>
      </div>
    `);
  }
  if (sel.suggestHandoff && sel.source === "supervised" && !running) {
    notices.push(`
      <div class="whisper-strip warn">
        <div class="whisper-strip-copy">${icon("handoff", 13)}<span>已触发 ${sel.failureSignalCount} 次纠偏/异常，可一键干净换人接力</span></div>
        <div class="whisper-strip-actions">
          <button type="button" class="btn-primary btn-xs" data-action="handoff" ${boundAttrs} ${disabledAttr}>干净接力</button>
        </div>
      </div>
    `);
  }
  noticeStack.innerHTML = notices.join("");

  // Pending approvals / plan gate
  renderPendingZone(sel, pendingSlot, actionsReady, boundAttrs, disabledAttr);

  // Render active tab body only when data changes
  const nextKey = computeTabRenderKey(sel, snap.harness);
  if (nextKey === state.lastTabRenderKey) return;
  state.lastTabRenderKey = nextKey;

  const prevScrollTop = tabBody.scrollTop;
  const nearBottom = tabBody.scrollHeight - tabBody.scrollTop - tabBody.clientHeight < 64;

  hostContextPayloads.clear();
  copyPayloads.clear();

  let inner = "";
  if (state.activeTab === "live") {
    inner = renderLiveTab(sel, boundAttrs, disabledAttr);
  } else if (state.activeTab === "workbench") {
    inner = renderWorkbenchTab(sel);
  } else if (state.activeTab === "diff") {
    inner = renderDiffTab(sel);
  } else if (state.activeTab === "commands") {
    inner = renderCommandsTab(sel);
  } else {
    inner = renderHarnessTab(sel, snap.harness);
  }
  tabBody.innerHTML = `<div class="canvas-col">${inner}</div>`;

  if (nearBottom && isRunningStatus(sel.turnStatus) && state.activeTab === "live") {
    tabBody.scrollTop = tabBody.scrollHeight;
  } else {
    tabBody.scrollTop = prevScrollTop;
  }

  const scrollBtn = document.getElementById("btn-scroll-bottom");
  if (scrollBtn) {
    const dist = tabBody.scrollHeight - tabBody.scrollTop - tabBody.clientHeight;
    scrollBtn.classList.toggle(
      "hidden",
      !(state.activeTab === "live" && tabBody.scrollHeight > tabBody.clientHeight + 160 && dist > 120),
    );
  }
}

function renderMoreMenuPopover(sel, actionsReady) {
  const running = isRunningStatus(sel?.turnStatus);
  const idleDisabled = !sel || !actionsReady || running ? "disabled" : "";
  const disabledAttr = !sel || !actionsReady ? "disabled" : "";
  const boundAttrs = sel
    ? `data-thread-id="${esc(sel.threadId)}" data-turn-id="${esc(sel.turnId || "")}"`
    : "";
  const reviewAsk = sel
    ? `请审查 Codex 会话 ${sel.threadId}（${sel.name || "unnamed"}，状态 ${sel.turnStatus}，目录 ${sel.cwd || ""}），给出下一步决策或接管处理。`
    : "";

  const threadItems = sel && !sel.canAttach
    ? [
        `<button type="button" class="menu-item" data-action="review" ${boundAttrs} ${idleDisabled}>${icon("review", 13)}<span>独立盲审</span></button>`,
        sel.turnId
          ? `<button type="button" class="menu-item" data-action="revert" data-restore-files="${sel.canRevertFiles ? "true" : "false"}" ${boundAttrs} ${idleDisabled}>${icon("undo", 13)}<span>${sel.canRevertFiles ? "原子回滚本轮" : "回滚本轮对话"}</span></button>`
          : "",
        `<button type="button" class="menu-item" data-action="handoff" ${boundAttrs} ${idleDisabled}>${icon("handoff", 13)}<span>干净换人接力</span></button>`,
        `<button type="button" class="menu-item" data-action="compact" ${boundAttrs} ${idleDisabled}>${icon("compress", 13)}<span>原地压缩上下文</span></button>`,
        canSendHostMessage()
          ? `<button type="button" class="menu-item" data-host-send="${esc(reviewAsk)}">${icon("spark", 13)}<span>交由架构师接管</span></button>`
          : "",
        `<div class="menu-divider"></div>`,
        `<button type="button" class="menu-item danger" data-action="detach" ${boundAttrs} ${disabledAttr}>${icon("x", 13)}<span>解除监工</span></button>`,
      ]
    : sel && sel.canAttach && sel.desktopOwned && !sel.writerLocked
      ? [
          `<button type="button" class="menu-item" data-action="attach" ${boundAttrs} ${disabledAttr}>${icon("play", 13)}<span>直接接管实时流</span></button>`,
        ]
      : [];

  return `
    <div class="more-menu-wrap">
      <button id="btn-more-menu" type="button" class="btn-icon" data-toggle-more="1" title="更多操作" aria-haspopup="menu" aria-expanded="${state.moreMenuOpen ? "true" : "false"}">${icon("dots", 15)}</button>
      <div id="more-actions-menu" class="more-menu ${state.moreMenuOpen ? "" : "hidden"}" role="menu">
        <button type="button" class="menu-item" data-ui-cmd="refresh">${icon("refresh", 13)}<span>立即刷新</span></button>
        <button type="button" class="menu-item" data-ui-cmd="toggle_live">${state.livePolling ? icon("pause", 13) : icon("play", 13)}<span>${state.livePolling ? "暂停实时同步" : "恢复实时同步"}</span><span class="menu-hint">${state.livePolling ? "开" : "关"}</span></button>
        ${threadItems.length ? `<div class="menu-divider"></div>${threadItems.filter(Boolean).join("")}` : ""}
      </div>
    </div>
  `;
}

function renderPendingZone(sel, pendingSlot, actionsReady, boundAttrs, disabledAttr) {
  const pending = sel.pendingRequests || [];
  const pendingKey = `${sel.threadId}:${actionsReady ? "1" : "0"}:${pending.map((r) => r.requestId).join(",")}`;
  const userTypingPending = document.activeElement && pendingSlot.contains(document.activeElement);

  if (pending.length === 0) {
    state.lastPendingKey = "";
    pendingSlot.innerHTML = "";
    return;
  }
  if (userTypingPending && pendingKey === state.lastPendingKey) return;
  state.lastPendingKey = pendingKey;

  pendingSlot.innerHTML = `
    <div class="pending-zone">
      ${pending
        .map((req) => {
          const isPlanGate = req.kind === "plan_approval";
          const isAsk = req.kind === "ask_supervisor" || req.kind === "user_input";
          const draft = state.replyDrafts.get(req.requestId) || "";
          const planArgs = isPlanGate ? req.details?.arguments || {} : null;
          const body = isPlanGate
            ? [
                planArgs.summary ? `方案：${planArgs.summary}` : "",
                Array.isArray(planArgs.filesToModify) && planArgs.filesToModify.length
                  ? `文件：${planArgs.filesToModify.join(", ")}`
                  : "",
                Array.isArray(planArgs.steps) && planArgs.steps.length
                  ? `步骤：\n${planArgs.steps.map((s, i) => `  ${i + 1}. ${s}`).join("\n")}`
                  : "",
                Array.isArray(planArgs.risks) && planArgs.risks.length
                  ? `风险：${planArgs.risks.join("；")}`
                  : "",
              ]
                .filter(Boolean)
                .join("\n")
            : isAsk
              ? JSON.stringify(req.details?.arguments || req.details?.questions || {}, null, 2)
              : req.details?.command ||
                (req.details?.paths || []).join("\n") ||
                JSON.stringify(req.details || {}, null, 2);

          const titleIcon = isPlanGate ? icon("blueprint", 13) : isAsk ? icon("chat", 13) : icon("alert", 13);
          const askArchitectText = `Codex 会话 ${sel.threadId} 触发待处理请求（${req.kind}）：${req.summary}。请帮我决策或直接回复。`;

          return `
            <div class="pending-card">
              <div class="pending-head">
                <span class="pending-title">${titleIcon}<span>${esc(req.summary || req.kind)}</span></span>
                <span class="tag tag-warn">${esc(isPlanGate ? "待审图" : isAsk ? "待回复" : "待审批")}</span>
              </div>
              <pre class="pending-body">${esc(body)}</pre>
              <input class="pending-input" type="text" data-reply-req="${esc(req.requestId)}" value="${esc(draft)}" placeholder="${isPlanGate ? "可选批注或修改要求…" : isAsk ? "输入给 Codex 的回复…" : "可选：审批后附带纠偏说明…"}" />
              <div class="pending-actions">
                ${
                  isPlanGate
                    ? `
                      <button type="button" class="btn-success btn-xs" data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}" data-decision="accept" ${boundAttrs} ${disabledAttr}>批准动工</button>
                      <button type="button" class="btn-danger btn-xs" data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}" data-decision="decline" ${boundAttrs} ${disabledAttr}>退回修改</button>
                    `
                    : isAsk
                      ? `<button type="button" class="btn-primary btn-xs" data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}" ${boundAttrs} ${disabledAttr}>发送回复</button>`
                      : `
                        <button type="button" class="btn-success btn-xs" data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}" data-decision="accept" ${boundAttrs} ${disabledAttr}>放行</button>
                        <button type="button" class="btn-danger btn-xs" data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}" data-decision="decline" ${boundAttrs} ${disabledAttr}>拒绝</button>
                        <button type="button" class="btn-ghost btn-xs" data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}" data-decision="cancel" ${boundAttrs} ${disabledAttr}>取消回合</button>
                      `
                }
                ${canSendHostMessage() ? `<button type="button" class="btn-ghost btn-xs" data-host-send="${esc(askArchitectText)}">交由架构师</button>` : ""}
              </div>
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

function computeTabRenderKey(sel, harness) {
  const cmdsSig = (sel.commands || [])
    .slice(-10)
    .map((c) => `${c.itemId}:${c.status}:${c.exitCode}:${(c.outputTail || "").length}`)
    .join("|");
  const convMsgs = Array.isArray(sel.conversationMessages)
    ? sel.conversationMessages
    : sel.agentMessages || [];
  const convSig = `${convMsgs.length}:${convMsgs.reduce((acc, m) => acc + (m?.text?.length || 0), 0)}`;
  const harnessSig =
    state.activeTab === "harness"
      ? `${(harness?.lessons || []).map((l) => `${l.id}:${l.enabled}:${l.blockedCount || 0}`).join(",")}:${harness?.roi?.totalBlocked || 0}:${(sel.events || []).length}`
      : "";
  const collapseSig = [...state.collapseOverrides.entries()]
    .filter(([k]) => !k.startsWith("cluster:"))
    .map(([k, v]) => `${k}=${v ? 1 : 0}`)
    .join(",");
  return [
    state.activeTab,
    state.mergeDiffAndCommands ? 1 : 0,
    state.workbenchFilter,
    sel.threadId,
    sel.turnStatus,
    sel.activeItem?.itemId || "",
    sel.activeItem?.elapsedSec || 0,
    sel.seq || 0,
    sel.diffHash || "",
    (sel.diff || "").length,
    (sel.streamingAgentMessage || "").length,
    (sel.streamingReasoning || "").length,
    convSig,
    (sel.anomalies || []).length,
    sel.lastReviewReport?.completedAt || 0,
    sel.lastStructuredDelivery?.summary?.length || 0,
    sel.completionGate ? `${sel.completionGate.passed}:${sel.completionGate.retryCount}` : "",
    cmdsSig,
    harnessSig,
    collapseSig,
    canUpdateHostContext() ? 1 : 0,
    canSendHostMessage() ? 1 : 0,
  ].join("::");
}

function renderCommandRow(c, keyPrefix, idx) {
  const key = `${keyPrefix}:${c.itemId || idx}`;
  const isRunning = c.status === "inProgress";
  const isFailed = !isRunning && c.exitCode !== null && c.exitCode !== 0;
  const defaultOpen = isRunning || isFailed;
  const open = isSectionExpanded(state, key, defaultOpen);

  const summary = cleanCommandSummary(c.command);
  const raw = String(c.command || "").trim();
  const showRaw = raw && raw !== summary;
  const badge = isRunning
    ? `<span class="tag tag-run">运行中</span>`
    : c.exitCode === 0
      ? `<span class="mono" style="color:var(--fg-3)">${c.durationMs != null ? `${(c.durationMs / 1000).toFixed(1)}s` : "ok"}</span>`
      : `<span class="tag tag-danger mono">exit ${esc(c.exitCode ?? "?")}</span>`;

  const cmdCtxBtn =
    open && canUpdateHostContext()
      ? (() => {
          const ctxId = registerHostContextPayload(
            `cmd:${c.itemId || idx}`,
            `命令 ${summary.slice(0, 28)}`,
            `[Codex Command Output]\nThread: ${state.displayedThreadId}\nCommand: ${raw}\nStatus: ${c.status} (exit ${c.exitCode ?? "?"})\nOutput:\n${c.outputTail || "(empty)"}`,
          );
          return `<div class="inline-actions"><button type="button" class="btn-ghost btn-xs" data-ctx-id="${esc(ctxId)}">${icon("paperclip", 11)}<span>挂载输出</span></button></div>`;
        })()
      : "";

  return `
    <div class="cmd-row ${open ? "open" : ""}">
      <button type="button" class="acc-toggle" data-acc-key="${esc(key)}" data-acc-default="${defaultOpen}">
        <span class="acc-left">
          <span class="chev">${icon("chevron", 11)}</span>
          <span class="cmd-summary" title="${esc(raw)}">${esc(summary)}</span>
        </span>
        <span class="acc-right">${badge}</span>
      </button>
      ${
        open
          ? `<div class="cmd-detail">
              ${showRaw ? `<div class="cmd-raw">$ ${esc(raw)}</div>` : ""}
              ${c.outputTail ? `<pre class="cmd-out">${esc(c.outputTail)}</pre>` : `<div class="lesson-sub">(无输出)</div>`}
              ${cmdCtxBtn}
            </div>`
          : ""
      }
    </div>
  `;
}

function renderBlindReviewDisclosure(sel) {
  const rep = sel.lastReviewReport;
  if (!rep) return "";
  const tid = sel.threadId;
  const revKey = `review:${tid}:${rep.completedAt || 0}`;
  const revOpen = isSectionExpanded(state, revKey, true);
  const s = rep.structured;
  const verdict = s?.verdict || rep.status || "completed";
  const tagCls = verdict === "approve" ? "tag-live" : verdict === "request_changes" ? "tag-danger" : "tag-warn";
  const hasIssues = Boolean(
    s && ((s.blockingBugs?.length || 0) > 0 || (s.missingEdgeCases?.length || 0) > 0 || (s.scopeViolations?.length || 0) > 0),
  );
  const ctxId = canUpdateHostContext()
    ? registerHostContextPayload(
        `review:${tid}`,
        "盲审报告",
        `[Codex Blind Review Report]\nSource: ${tid}\nVerdict: ${verdict}\n${s ? JSON.stringify(s, null, 2) : rep.rawText || ""}`,
      )
    : null;
  const askArchText = `Codex 独立盲审已完成对 ${tid} 的审查（${verdict}），请帮我拍板哪些问题需要打回修复。`;
  const targetThread = rep.sourceThreadId || tid;

  const bodyHtml = s
    ? `
      ${s.summary ? `<div style="margin-bottom:6px;color:var(--fg-1)">${esc(s.summary)}</div>` : ""}
      ${s.blockingBugs?.length ? `<div class="review-section-title">阻塞 Bug (${s.blockingBugs.length})</div><ul class="review-list">${s.blockingBugs.map((b) => `<li><code>${esc(b.file)}${b.line ? `:${b.line}` : ""}</code> — ${esc(b.issue)}</li>`).join("")}</ul>` : ""}
      ${s.missingEdgeCases?.length ? `<div class="review-section-title">漏测边界 (${s.missingEdgeCases.length})</div><ul class="review-list">${s.missingEdgeCases.map((e) => `<li><b>${esc(e.area)}</b>: ${esc(e.detail)}</li>`).join("")}</ul>` : ""}
      ${s.scopeViolations?.length ? `<div class="review-section-title">越界修改 (${s.scopeViolations.length})</div><ul class="review-list">${s.scopeViolations.map((v) => `<li><code>${esc(v.file)}</code>: ${esc(v.reason)}</li>`).join("")}</ul>` : ""}
    `
    : `<div class="md-body">${renderSafeMarkdown(rep.rawText || "")}</div>`;

  return `
    <div class="disclosure ${revOpen ? "open" : ""}">
      <button type="button" class="disclosure-btn" data-acc-key="${esc(revKey)}" data-acc-default="true">
        <span class="acc-left">
          <span class="chev">${icon("chevron", 11)}</span>
          <span>独立盲审报告</span>
        </span>
        <span class="acc-right"><span class="tag ${tagCls}">${esc(verdict)}</span></span>
      </button>
      ${
        revOpen
          ? `<div class="disclosure-body">
              ${bodyHtml}
              <div class="inline-actions">
                ${hasIssues || verdict !== "approve" ? `<button type="button" class="btn-primary btn-xs" data-action="review_reject" data-thread-id="${esc(targetThread)}">打回修复</button>` : ""}
                ${ctxId ? `<button type="button" class="btn-ghost btn-xs" data-ctx-id="${esc(ctxId)}">挂载报告</button>` : ""}
                ${canSendHostMessage() ? `<button type="button" class="btn-ghost btn-xs" data-host-send="${esc(askArchText)}">架构师拍板</button>` : ""}
              </div>
            </div>`
          : ""
      }
    </div>
  `;
}

function renderStructuredDeliveryDisclosure(sel) {
  const d = sel.lastStructuredDelivery;
  if (!d) return "";
  const tid = sel.threadId;
  const cwd = sel.cwd || "";
  const key = `delivery:${tid}`;
  const open = isSectionExpanded(state, key, true);
  const ctxId = canUpdateHostContext()
    ? registerHostContextPayload(
        `delivery:${tid}`,
        "交付单",
        `[Codex Typed Delivery Contract]\nThread: ${tid}\n${JSON.stringify(d, null, 2)}`,
      )
    : null;

  return `
    <div class="disclosure ${open ? "open" : ""}">
      <button type="button" class="disclosure-btn" data-acc-key="${esc(key)}" data-acc-default="true">
        <span class="acc-left">
          <span class="chev">${icon("chevron", 11)}</span>
          <span>结构化交付单</span>
          ${!open ? `<span class="acc-preview">${esc(d.summary)}</span>` : ""}
        </span>
        <span class="acc-right"><span class="tag tag-live">${(d.changedFiles || []).length} 文件</span></span>
      </button>
      ${
        open
          ? `<div class="disclosure-body">
              <div style="margin-bottom:6px;color:var(--fg-1)">${esc(d.summary)}</div>
              ${
                d.changedFiles?.length
                  ? `<div class="file-chips" style="margin-bottom:6px">${d.changedFiles
                      .map((f) => {
                        const abs = f.startsWith("/") ? f : cwd ? `${cwd.replace(/\/+$/, "")}/${f}` : f;
                        return `<button type="button" class="file-chip" data-open-file="${esc(abs)}">${esc(f)}</button>`;
                      })
                      .join("")}</div>`
                  : ""
              }
              ${d.publicApiChanges?.length ? `<div class="review-section-title">接口变更</div><ul class="review-list">${d.publicApiChanges.map((a) => `<li><code>${esc(a)}</code></li>`).join("")}</ul>` : ""}
              ${d.verificationCommandsRun?.length ? `<div class="review-section-title">验收结果</div><ul class="review-list">${d.verificationCommandsRun.map((v) => `<li><span class="tag ${v.passed ? "tag-live" : "tag-danger"}">${v.passed ? "PASS" : "FAIL"}</span> <code>${esc(v.command)}</code></li>`).join("")}</ul>` : ""}
              ${d.risks?.length ? `<div class="review-section-title">风险</div><ul class="review-list">${d.risks.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}
              ${ctxId ? `<div class="inline-actions"><button type="button" class="btn-ghost btn-xs" data-ctx-id="${esc(ctxId)}">挂载交付单</button></div>` : ""}
            </div>`
          : ""
      }
    </div>
  `;
}

function renderLiveTab(sel, boundAttrs, disabledAttr) {
  const blocks = [];
  const tid = sel.threadId;
  const running = isRunningStatus(sel.turnStatus);

  if (sel.turnError) {
    blocks.push(
      `<div class="anomaly-strip"><div><b>回合错误：</b>${esc(sel.turnError.message || JSON.stringify(sel.turnError))}</div></div>`,
    );
  }
  const anomalies = (sel.anomalies || []).slice(-3).reverse();
  for (let i = 0; i < anomalies.length; i += 1) {
    const a = anomalies[i];
    const msg = a.message || JSON.stringify(a);
    const ctxId = canUpdateHostContext()
      ? registerHostContextPayload(
          `anom:${tid}:${i}`,
          `告警 ${a.type}`,
          `[Codex Watchdog Anomaly]\nThread: ${tid}\nType: ${a.type}\nDetails: ${msg}`,
        )
      : null;
    const askText = `Codex 会话 ${tid} 触发 Watchdog 告警 (${a.type})：${msg}。请协助检查。`;
    blocks.push(`
      <div class="anomaly-strip">
        <div><b>${esc(a.type)}</b> · ${esc(msg)}</div>
        ${
          ctxId || canSendHostMessage()
            ? `<div class="inline-actions">
                ${ctxId ? `<button type="button" class="btn-ghost btn-xs" data-ctx-id="${esc(ctxId)}">挂载告警</button>` : ""}
                ${canSendHostMessage() ? `<button type="button" class="btn-ghost btn-xs" data-host-send="${esc(askText)}">架构师接管</button>` : ""}
              </div>`
            : ""
        }
      </div>
    `);
  }

  if (sel.lastReviewReport) blocks.push(renderBlindReviewDisclosure(sel));
  if (sel.lastStructuredDelivery) blocks.push(renderStructuredDeliveryDisclosure(sel));

  if (sel.plan) {
    const planKey = `plan:${tid}`;
    const planDefault = running || sel.plan.completedSteps < sel.plan.totalSteps;
    const planOpen = isSectionExpanded(state, planKey, planDefault);
    const stepsHtml = (sel.plan.steps || [])
      .map((s) => {
        const glyph =
          s.status === "completed"
            ? icon("check", 12)
            : s.status === "inProgress"
              ? `<span class="dot dot-pulse"></span>`
              : icon("circle", 9);
        return `<li class="plan-step ${esc(s.status)}"><span class="plan-dot">${glyph}</span><span>${esc(s.step)}</span></li>`;
      })
      .join("");
    blocks.push(`
      <div class="disclosure ${planOpen ? "open" : ""}">
        <button type="button" class="disclosure-btn" data-acc-key="${esc(planKey)}" data-acc-default="${planDefault}">
          <span class="acc-left">
            <span class="chev">${icon("chevron", 11)}</span>
            <span>执行计划</span>
            ${!planOpen && sel.plan.explanation ? `<span class="acc-preview">${esc(sel.plan.explanation)}</span>` : ""}
          </span>
          <span class="acc-right mono">${sel.plan.totalSteps ? `${sel.plan.completedSteps}/${sel.plan.totalSteps}` : ""}</span>
        </button>
        ${
          planOpen
            ? `<div class="disclosure-body">
                ${sel.plan.explanation ? `<div style="margin-bottom:5px;color:var(--fg-2);font-size:12px">${esc(sel.plan.explanation)}</div>` : ""}
                ${stepsHtml ? `<ul class="plan-list">${stepsHtml}</ul>` : ""}
              </div>`
            : ""
        }
      </div>
    `);
  }

  // Editorial box-free full scrollable conversation transcript
  const rawTranscript =
    Array.isArray(sel.conversationMessages) && sel.conversationMessages.length > 0
      ? sel.conversationMessages
      : (sel.agentMessages || []).map((m, idx) => ({
          id: m.itemId || `am_${idx}`,
          role: "assistant",
          phase: m.phase || null,
          ts: m.ts || null,
          text: m.text || "",
        }));
  const streamingText = String(sel.streamingAgentMessage || "").trim();

  const turns = rawTranscript
    .filter((m) => m && String(m.text || "").trim())
    .map((m, idx) => {
      const isUser = m.role === "user";
      const isCommentary = !isUser && m.phase === "commentary";
      const copyId = registerCopyPayload(`msg:${tid}:${m.id || idx}`, m.text);
      const timeStr = m.ts
        ? new Date(m.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        : "";
      if (isUser) {
        return `
          <div class="turn-user">
            <div class="turn-user-bubble"><div class="md-body">${renderSafeMarkdown(m.text)}</div></div>
            <div class="turn-foot">
              ${timeStr ? `<span class="mono">${esc(timeStr)}</span>` : ""}
              <button type="button" class="turn-copy-btn" data-copy-id="${esc(copyId)}" title="复制">${icon("copy", 11)}</button>
            </div>
          </div>
        `;
      }
      return `
        <article class="turn-assistant ${isCommentary ? "turn-commentary" : ""}">
          <div class="md-body">${renderSafeMarkdown(m.text)}</div>
          <div class="turn-foot">
            ${timeStr ? `<span class="mono">${esc(timeStr)}</span>` : ""}
            <button type="button" class="turn-copy-btn" data-copy-id="${esc(copyId)}" title="复制完整回复">${icon("copy", 11)}<span>复制</span></button>
          </div>
        </article>
      `;
    });

  if (streamingText) {
    const copyId = registerCopyPayload(`msg:${tid}:streaming`, streamingText);
    turns.push(`
      <article class="turn-assistant">
        <div class="md-body">${renderSafeMarkdown(streamingText)}</div>
        <div class="turn-foot always">
          <span class="dot dot-pulse"></span>
          <span>生成中…</span>
          <button type="button" class="turn-copy-btn" data-copy-id="${esc(copyId)}" title="复制">${icon("copy", 11)}</button>
        </div>
      </article>
    `);
  }

  if (turns.length > 0) {
    blocks.push(`<div class="stream-list">${turns.join("")}</div>`);
  }

  // Subtle inline reasoning disclosure
  const reasoning =
    sel.streamingReasoning ||
    sel.reasoningSummaries?.[sel.reasoningSummaries.length - 1]?.text ||
    "";
  if (reasoning) {
    const rKey = `reasoning:${tid}`;
    const rDefault = Boolean(sel.streamingReasoning);
    const rOpen = isSectionExpanded(state, rKey, rDefault);
    const rPreview = reasoning.replace(/\s+/g, " ").slice(0, 72);
    blocks.push(`
      <div class="disclosure ${rOpen ? "open" : ""}">
        <button type="button" class="disclosure-btn" data-acc-key="${esc(rKey)}" data-acc-default="${rDefault}">
          <span class="acc-left">
            <span class="chev">${icon("chevron", 11)}</span>
            <span>思考过程</span>
            ${!rOpen ? `<span class="acc-preview">${esc(rPreview)}</span>` : ""}
          </span>
          <span class="acc-right">${sel.streamingReasoning ? "更新中" : ""}</span>
        </button>
        ${rOpen ? `<div class="disclosure-body"><div class="reasoning-text">${esc(reasoning)}</div></div>` : ""}
      </div>
    `);
  }

  // Quiet inline recent commands summary
  const allCmds = sel.commands || [];
  const recentCmds = allCmds.slice(-5).reverse();
  if (recentCmds.length > 0) {
    const grpKey = `cmdgrp:${tid}`;
    const failCount = allCmds.filter((c) => c.exitCode !== null && c.exitCode !== 0).length;
    const runCount = allCmds.filter((c) => c.status === "inProgress").length;
    const grpDefault = runCount > 0 || failCount > 0;
    const grpOpen = isSectionExpanded(state, grpKey, grpDefault);
    const badge = runCount
      ? `<span class="tag tag-run">运行 ${runCount}</span>`
      : failCount
        ? `<span class="tag tag-danger">失败 ${failCount}</span>`
        : `<span class="mono">${allCmds.length} 条通过</span>`;

    blocks.push(`
      <div class="disclosure ${grpOpen ? "open" : ""}">
        <button type="button" class="disclosure-btn" data-acc-key="${esc(grpKey)}" data-acc-default="${grpDefault}">
          <span class="acc-left">
            <span class="chev">${icon("chevron", 11)}</span>
            ${icon("terminal", 12)}
            <span>终端执行记录</span>
          </span>
          <span class="acc-right">${badge}</span>
        </button>
        ${
          grpOpen
            ? `<div class="disclosure-body"><div class="hairline-list">${recentCmds.map((c, i) => renderCommandRow(c, `livecmd:${tid}`, i)).join("")}</div></div>`
            : ""
        }
      </div>
    `);
  }

  // Whisper-quiet live activity indicator right at bottom of stream
  if (running) {
    const activeDesc = sel.activeItem
      ? sel.activeItem.type === "commandExecution"
        ? cleanCommandSummary(sel.activeItem.command || "running…")
        : sel.activeItem.type
      : "思考与生成中…";
    const sec = sel.activeItem?.elapsedSec != null ? ` · ${fmtDuration(sel.activeItem.elapsedSec)}` : "";
    blocks.push(`
      <div class="stream-live-row">
        <div class="stream-live-left">
          <span class="dot dot-pulse"></span>
          <span class="stream-live-cmd">${esc(activeDesc + sec)}</span>
        </div>
        ${!sel.writerLocked ? `<button type="button" class="btn-ghost btn-xs" data-action="interrupt" ${boundAttrs} ${disabledAttr}>停止</button>` : ""}
      </div>
    `);
  }

  if (blocks.length === 0) {
    return `
      <div class="empty-state">
        <div class="empty-state-icon">${icon("chat", 17)}</div>
        <div>暂无输出，在下方直接给 Codex 发送指令。</div>
      </div>
    `;
  }
  return blocks.join("");
}

function renderWorkbenchTab(sel) {
  const tid = sel.threadId;
  const fCount = sel.diffStats?.files?.length || 0;
  const cCount = (sel.commands || []).length;
  const filter = state.workbenchFilter || "all";

  const toolbar = `
    <div class="wb-toolbar">
      <div class="seg-pills" role="tablist" aria-label="Diff 与终端筛选">
        <button type="button" class="seg-pill-btn ${filter === "all" ? "active" : ""}" data-wb-filter="all">全部 <span class="tab-count">${fCount + cCount}</span></button>
        <button type="button" class="seg-pill-btn ${filter === "diff" ? "active" : ""}" data-wb-filter="diff">Diff <span class="tab-count">${fCount}</span></button>
        <button type="button" class="seg-pill-btn ${filter === "commands" ? "active" : ""}" data-wb-filter="commands">终端 <span class="tab-count">${cCount}</span></button>
      </div>
    </div>
  `;

  if (fCount === 0 && cCount === 0 && !sel.diff) {
    return `${toolbar}<div class="empty-state"><div class="empty-state-icon">${icon("layers", 17)}</div><div>尚无代码变更或终端输出。</div></div>`;
  }

  const parts = [toolbar];
  if (filter === "all" || filter === "diff") {
    const diffKey = `wbdiff:${tid}`;
    const diffDef = filter === "diff" || fCount > 0 || Boolean(sel.diff);
    const diffOpen = isSectionExpanded(state, diffKey, diffDef);
    parts.push(`
      <div class="disclosure ${diffOpen ? "open" : ""}">
        <button type="button" class="disclosure-btn" data-acc-key="${esc(diffKey)}" data-acc-default="${diffDef}">
          <span class="acc-left"><span class="chev">${icon("chevron", 11)}</span>${icon("file", 12)}<span>代码 Diff (${fCount})</span></span>
          <span class="acc-right mono">${fCount > 0 ? `<span class="diff-plus">+${sel.diffStats?.addedLines || 0}</span> <span class="diff-minus">-${sel.diffStats?.removedLines || 0}</span>` : "0"}</span>
        </button>
        ${diffOpen ? `<div style="margin-top:6px;display:flex;flex-direction:column;gap:8px">${renderDiffTab(sel)}</div>` : ""}
      </div>
    `);
  }

  if (filter === "all" || filter === "commands") {
    const cmdKey = `wbcmd:${tid}`;
    const cmdDef = filter === "commands" || cCount > 0;
    const cmdOpen = isSectionExpanded(state, cmdKey, cmdDef);
    parts.push(`
      <div class="disclosure ${cmdOpen ? "open" : ""}">
        <button type="button" class="disclosure-btn" data-acc-key="${esc(cmdKey)}" data-acc-default="${cmdDef}">
          <span class="acc-left"><span class="chev">${icon("chevron", 11)}</span>${icon("terminal", 12)}<span>终端命令 (${cCount})</span></span>
          <span class="acc-right mono">${cCount}</span>
        </button>
        ${cmdOpen ? `<div style="margin-top:6px;display:flex;flex-direction:column;gap:8px">${renderCommandsTab(sel)}</div>` : ""}
      </div>
    `);
  }
  return parts.join("");
}

function renderDiffTab(sel) {
  const tid = sel.threadId;
  const cwd = sel.cwd || "";
  const sections = splitUnifiedDiffByFile(sel.diff);
  const files = sel.diffStats?.files || [];

  if (sections.length === 0) {
    if (files.length === 0) {
      return `<div class="empty-state"><div class="empty-state-icon">${icon("file", 17)}</div><div>尚无代码 Diff。</div></div>`;
    }
    return `
      <div class="file-chips">
        ${files
          .map((f) => {
            const abs = f.startsWith("/") ? f : cwd ? `${cwd.replace(/\/+$/, "")}/${f}` : f;
            return `<button type="button" class="file-chip" data-open-file="${esc(abs)}">${esc(f)}</button>`;
          })
          .join("")}
      </div>
    `;
  }

  const allKeys = sections.map((s, idx) => `diff:${tid}:${s.file}:${idx}`);
  const head = `
    <div class="section-head">
      <span class="mono">${sections.length} 文件 · <span class="diff-plus">+${sel.diffStats?.addedLines || 0}</span> <span class="diff-minus">-${sel.diffStats?.removedLines || 0}</span></span>
      <div class="section-head-actions">
        <button type="button" class="btn-ghost btn-xs" data-bulk-acc="diff" data-bulk-expand="true" data-bulk-keys="${esc(allKeys.join(","))}">展开</button>
        <button type="button" class="btn-ghost btn-xs" data-bulk-acc="diff" data-bulk-expand="false" data-bulk-keys="${esc(allKeys.join(","))}">折叠</button>
      </div>
    </div>
  `;

  const rows = sections
    .map((sec, idx) => {
      const key = allKeys[idx];
      const def = sections.length <= 2 || idx === 0;
      const open = isSectionExpanded(state, key, def);
      const abs = sec.file.startsWith("/") ? sec.file : cwd ? `${cwd.replace(/\/+$/, "")}/${sec.file}` : sec.file;
      const linesHtml = open
        ? sec.lines
            .filter((l) => !l.startsWith("diff --git "))
            .map((line) => {
              let cls = "diff-line";
              if (line.startsWith("@@")) cls += " diff-hunk";
              else if (line.startsWith("+") && !line.startsWith("+++")) cls += " diff-add";
              else if (line.startsWith("-") && !line.startsWith("---")) cls += " diff-del";
              return `<div class="${cls}">${esc(line)}</div>`;
            })
            .join("")
        : "";

      const ctxBtn = canUpdateHostContext()
        ? (() => {
            const ctxId = registerHostContextPayload(
              `diff:${tid}:${idx}`,
              `Diff ${sec.file}`,
              `[Codex Live Diff]\nThread: ${tid}\nFile: ${abs}\n\`\`\`diff\n${sec.lines.join("\n").slice(0, 8000)}\n\`\`\``,
            );
            return `<button type="button" class="btn-ghost btn-xs" data-ctx-id="${esc(ctxId)}" title="挂载到对话">${icon("paperclip", 11)}</button>`;
          })()
        : "";

      return `
        <div class="diff-row ${open ? "open" : ""}">
          <div class="diff-row-head">
            <button type="button" class="acc-toggle" data-acc-key="${esc(key)}" data-acc-default="${def}">
              <span class="acc-left">
                <span class="chev">${icon("chevron", 11)}</span>
                <span class="diff-file-name" title="${esc(sec.file)}">${esc(sec.file)}</span>
              </span>
              <span class="acc-right mono">
                <span class="diff-plus">+${sec.added}</span>
                <span class="diff-minus">-${sec.removed}</span>
              </span>
            </button>
            ${ctxBtn}
            <button type="button" class="btn-ghost btn-xs" data-open-file="${esc(abs)}" title="打开文件">打开</button>
          </div>
          ${open ? `<div class="diff-view">${linesHtml}</div>` : ""}
        </div>
      `;
    })
    .join("");

  return `${head}<div class="hairline-list">${rows}</div>`;
}

function renderCommandsTab(sel) {
  const tid = sel.threadId;
  const cmds = [...(sel.commands || [])].reverse();
  if (cmds.length === 0) {
    return `<div class="empty-state"><div class="empty-state-icon">${icon("terminal", 17)}</div><div>暂无终端执行记录。</div></div>`;
  }
  const allKeys = cmds.map((c, i) => `allcmd:${tid}:${c.itemId || i}`);
  const head = `
    <div class="section-head">
      <span class="mono">${cmds.length} 条命令</span>
      <div class="section-head-actions">
        <button type="button" class="btn-ghost btn-xs" data-bulk-acc="cmd" data-bulk-expand="true" data-bulk-keys="${esc(allKeys.join(","))}">展开</button>
        <button type="button" class="btn-ghost btn-xs" data-bulk-acc="cmd" data-bulk-expand="false" data-bulk-keys="${esc(allKeys.join(","))}">折叠</button>
      </div>
    </div>
  `;
  return `${head}<div class="hairline-list">${cmds.map((c, i) => renderCommandRow(c, `allcmd:${tid}`, i)).join("")}</div>`;
}

function renderHarnessTab(sel, harness) {
  const tid = sel.threadId;
  const lessons = harness?.lessons || [];
  const roi = harness?.roi || {
    totalBlocked: 0,
    enabledLessons: lessons.filter((l) => l.enabled !== false).length,
    staleLessonIds: [],
  };
  const events = [...(sel.events || [])].reverse().slice(0, 30);

  const hKey = `harness:${tid}`;
  const hOpen = isSectionExpanded(state, hKey, true);
  const eKey = `events:${tid}`;
  const eOpen = isSectionExpanded(state, eKey, events.length > 0 && events.length <= 10);

  const roiBar = `
    <div class="roi-bar">
      <span class="inline-icon">${icon("shield", 13)}<span>已拦截 <b style="color:var(--fg-1)">${roi.totalBlocked || 0}</b> 次同类错误 · ${roi.enabledLessons || 0} 条规则生效</span></span>
      ${harness?.cwd ? `<button type="button" class="btn-outline btn-xs" data-harness-action="sync_agents">同步 AGENTS.md</button>` : ""}
    </div>
  `;

  const harnessSec = `
    <div class="disclosure ${hOpen ? "open" : ""}">
      <button type="button" class="disclosure-btn" data-acc-key="${esc(hKey)}" data-acc-default="true">
        <span class="acc-left"><span class="chev">${icon("chevron", 11)}</span><span>错题本规则 (${lessons.length})</span></span>
        <span class="acc-right">Harness</span>
      </button>
      ${
        hOpen
          ? `<div class="hairline-list" style="margin-top:6px">
              ${
                lessons.length === 0
                  ? `<div class="empty-state" style="padding:20px">暂无沉淀规则。</div>`
                  : lessons
                      .map((l) => {
                        const enabled = l.enabled !== false;
                        return `
                          <div class="lesson-row" style="opacity:${enabled ? 1 : 0.48}">
                            <div class="lesson-top">
                              <div class="lesson-tags">
                                <span class="tag">${esc(l.scope)}</span>
                                <span class="tag">${esc(l.category)}</span>
                                ${l.severity === "high" ? `<span class="tag tag-danger">high</span>` : ""}
                                ${(l.blockedCount || 0) > 0 ? `<span class="tag tag-live">拦截 ×${l.blockedCount}</span>` : ""}
                              </div>
                              <div>
                                <button type="button" class="btn-ghost btn-xs" data-harness-action="toggle" data-lesson-id="${esc(l.id)}" data-next-enabled="${!enabled}">${enabled ? "停用" : "启用"}</button>
                                <button type="button" class="btn-ghost btn-xs" data-harness-action="delete" data-lesson-id="${esc(l.id)}">删除</button>
                              </div>
                            </div>
                            <div class="lesson-rule">${esc(l.rule)}</div>
                            ${l.mistake ? `<div class="lesson-sub">曾犯：${esc(l.mistake)}</div>` : ""}
                          </div>
                        `;
                      })
                      .join("")
              }
            </div>`
          : ""
      }
    </div>
  `;

  const eventsSec = `
    <div class="disclosure ${eOpen ? "open" : ""}">
      <button type="button" class="disclosure-btn" data-acc-key="${esc(eKey)}" data-acc-default="${events.length > 0 && events.length <= 10}">
        <span class="acc-left"><span class="chev">${icon("chevron", 11)}</span><span>Watchdog 事件 (${events.length})</span></span>
        <span class="acc-right mono">自动放行 ${sel.autoApprovedCount || 0}</span>
      </button>
      ${
        eOpen
          ? `<div class="hairline-list" style="margin-top:6px">
              ${
                events.length === 0
                  ? `<div class="empty-state" style="padding:20px">暂无事件记录。</div>`
                  : events
                      .map(
                        (e) => `
                          <div class="event-row">
                            <span><b style="color:var(--fg-1)">${esc(e.type)}</b> ${esc(e.command || e.summary || e.message || e.status || "")}</span>
                            <span class="mono" style="color:var(--fg-3);white-space:nowrap">${e.ts ? new Date(e.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : ""}</span>
                          </div>
                        `,
                      )
                      .join("")
              }
            </div>`
          : ""
      }
    </div>
  `;

  return `${roiBar}${harnessSec}${eventsSec}`;
}

async function pollOnce(manual = false, { force = false } = {}) {
  if (!force && state.inFlightPolls > 0) return;
  if (state.inFlightPolls >= 3) return;

  const myEpoch = state.selectionEpoch;
  const requestedThreadId = state.selectedThreadId || undefined;
  const cachedHashForThread =
    !manual && requestedThreadId && state.cachedDiffThreadId === requestedThreadId
      ? state.cachedDiffHash || undefined
      : undefined;
  const lastSeq =
    requestedThreadId && state.displayedThreadId === requestedThreadId
      ? state.snapshot?.selected?.seq
      : undefined;

  state.inFlightPolls += 1;
  try {
    const res = await host.callTool("codex_ui_snapshot", {
      threadId: requestedThreadId,
      includeDiff:
        state.activeTab === "diff" ||
        state.activeTab === "workbench" ||
        state.activeTab === "live",
      lastDiffHash: cachedHashForThread,
      lastSeq,
      forceRefresh: manual,
    });
    if (res?.structuredContent) {
      const applied = applySnapshot(res.structuredContent, {
        epoch: myEpoch,
        requestedThreadId,
      });
      if (applied && manual) setToast("已刷新", "");
    }
  } catch (err) {
    if (manual && myEpoch === state.selectionEpoch) {
      setToast(`刷新失败: ${err?.message || err}`, "err");
    }
  } finally {
    state.inFlightPolls = Math.max(0, state.inFlightPolls - 1);
    if (state.livePolling && myEpoch === state.selectionEpoch) {
      const selRunning = isRunningStatus(state.snapshot?.selected?.turnStatus);
      const anyRunning = (state.snapshot?.counts?.running || 0) > 0;
      schedulePoll(selRunning ? 750 : anyRunning ? 1200 : 2500);
    }
  }
}

function schedulePoll(ms) {
  if (state.pollTimer) clearTimeout(state.pollTimer);
  if (!state.livePolling) return;
  state.pollTimer = setTimeout(() => {
    state.pollTimer = null;
    pollOnce(false);
  }, ms);
}

async function bootstrap() {
  buildStaticShell();

  host.setHandlers({
    onToolInput: ({ arguments: args }) => {
      if (args?.threadId) beginThreadSwitch(state, args.threadId);
    },
    onToolResult: (result) => {
      if (result?.structuredContent) {
        applySnapshot(result.structuredContent, {
          epoch: state.selectionEpoch,
          requestedThreadId: state.selectedThreadId || undefined,
        });
        schedulePoll(900);
      }
    },
  });

  const conn = await host.connect();
  state.hostCapabilities = conn?.capabilities || host.getHostCapabilities() || {};

  if (!state.snapshot) {
    await pollOnce(false);
  } else {
    schedulePoll(900);
  }
}

bootstrap().catch((err) => {
  const root = document.getElementById("app");
  if (root) {
    root.innerHTML = `<div class="empty-state" style="color:var(--danger)">初始化失败：${esc(err?.message || err)}</div>`;
  }
});
