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

function shortCwd(cwd) {
  if (!cwd) return "";
  const parts = String(cwd).replace(/\/+$/, "").split("/");
  return parts.slice(-2).join("/");
}

function fmtRelTime(tsSec) {
  if (!tsSec) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - Number(tsSec));
  if (diff < 60) return `${diff}s 前`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m 前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h 前`;
  return `${Math.floor(diff / 86400)}d 前`;
}

function fmtDuration(sec) {
  if (!sec || sec < 0) return "0s";
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

function isRunningStatus(status) {
  return status === "inProgress" || status === "active";
}

function setToast(text, kind = "") {
  state.toast = { text, kind };
  const el = document.getElementById("toast-bar");
  if (!el) return;
  el.className = `toast ${kind}`;
  el.textContent = text;
}

function closeMoreMenu(shouldRender = false) {
  if (!state.moreMenuOpen) return;
  state.moreMenuOpen = false;
  if (shouldRender) {
    const menu = document.getElementById("more-actions-menu");
    if (menu) menu.classList.add("hidden");
  }
}

function buildStaticShell() {
  const root = document.getElementById("app");
  root.innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <div class="topbar-left">
          <div class="brand">
            <span class="brand-mark">${icon("spark", 12)}</span>
            <span>Codex Live</span>
            <span id="daemon-dot" class="dot dot-idle"></span>
          </div>
          <button id="btn-history-toggle" class="btn-ghost" title="展开或收起历史会话侧栏">${icon("history", 12)}<span>历史会话</span></button>
          <button id="btn-new-session" class="btn-primary btn-new-session" title="在共享守护进程上创建全新受监工 Codex 会话（自带实时流、随时硬打断，绝不撞桌面端锁）">${icon("plus", 12)}<span>新建会话</span></button>
          <span id="daemon-pill" class="pill">连接中…</span>
          <span id="counts-pill" class="pill" style="display:none"></span>
        </div>
        <div class="topbar-right">
          <button id="btn-live-toggle" class="btn-ghost" title="暂停/恢复实时刷新"><span class="dot dot-live"></span><span>实时</span></button>
          <button id="btn-refresh" class="btn-ghost" title="立即刷新">${icon("refresh", 12)}<span>刷新</span></button>
        </div>
      </header>

      <section id="new-session-drawer" class="new-session-drawer hidden" aria-label="新建 Codex 会话">
        <div class="ns-header">
          <div class="ns-title">
            <span>新建受监工 Codex 会话</span>
            <span class="ns-sub">共享守护进程 · 自带实时流 / Watchdog / 随时硬打断 · 不撞桌面端锁</span>
          </div>
          <button id="ns-close" type="button" class="btn-ghost btn-icon btn-xs" title="关闭">${icon("x", 12)}</button>
        </div>
        <div class="ns-grid">
          <div class="ns-field">
            <label for="ns-cwd">工作目录 (cwd)</label>
            <input id="ns-cwd" type="text" list="ns-cwd-list" placeholder="项目绝对路径，如 /path/to/repo" autocomplete="off" />
            <datalist id="ns-cwd-list"></datalist>
          </div>
          <div class="ns-field">
            <label for="ns-name">会话名称（可选）</label>
            <input id="ns-name" type="text" placeholder="如：修复登录刷新逻辑" autocomplete="off" />
          </div>
        </div>
        <div class="ns-grid-compact">
          <div class="ns-field">
            <label for="ns-mode">监工模式</label>
            <select id="ns-mode">
              <option value="balanced" selected>balanced · 均衡监工（推荐）</option>
              <option value="strict">strict · 严格审批</option>
              <option value="autonomous">autonomous · 自主执行</option>
            </select>
          </div>
          <div class="ns-field">
            <label for="ns-sandbox">沙盒权限</label>
            <select id="ns-sandbox">
              <option value="workspace-write" selected>workspace-write · 工作区可写</option>
              <option value="read-only">read-only · 只读审查</option>
              <option value="danger-full-access">danger-full-access · 完全访问</option>
            </select>
          </div>
        </div>
        <div class="ns-field">
          <label for="ns-verify">交卷验收门禁命令（可选，逗号分隔，末次改代码后必跑通否则自动打回）</label>
          <input id="ns-verify" type="text" placeholder="如：npm test, npm run lint（留空不启用）" autocomplete="off" />
        </div>
        <div class="ns-field">
          <label for="ns-prompt">首条任务指令（可选）</label>
          <textarea id="ns-prompt" placeholder="可选：创建后立即派发给 Codex 的任务（留空则创建待命会话，Cmd/Ctrl+Enter 提交）"></textarea>
        </div>
        <div class="ns-checks">
          <label class="ns-check" title="在 .codex-supervisor/worktrees/ 下创建独立 Git 分支沙盒，避免并行任务互相踩踏">
            <input id="ns-worktree" type="checkbox" />
            ${icon("branch", 12)}<span>独立 Git Worktree 沙盒</span>
          </label>
          <label class="ns-check" title="启用 submit_plan 同步阻塞闸门：Codex 改第一行代码前必须提交施工图等待批复">
            <input id="ns-plan-gate" type="checkbox" />
            ${icon("blueprint", 12)}<span>动工前强制审图 (submit_plan)</span>
          </label>
          <label class="ns-check" title="强制最终回复输出标准 JSON 交付单（摘要、改动文件、接口变更、验证命令、风险）">
            <input id="ns-structured" type="checkbox" />
            ${icon("pkg", 12)}<span>强类型交付单</span>
          </label>
          <label class="ns-check" title="当上下文使用率 >= 85% 时在回合间隙自动原地压缩并重锚定计划与 Harness">
            <input id="ns-autocompact" type="checkbox" />
            ${icon("compress", 12)}<span>上下文高压自动压缩 (≥85%)</span>
          </label>
        </div>
        <div class="ns-footer">
          <span class="ns-hint">走 codex_session_start 通道，自动按上下文路由项目 Harness 规则</span>
          <div class="ns-actions">
            <button id="ns-cancel" type="button" class="btn-ghost">取消</button>
            <button id="ns-submit" type="button" class="btn-primary">创建并启动</button>
          </div>
        </div>
      </section>

      <div class="compact-picker">
        <button id="btn-compact-history" type="button" class="btn-ghost btn-xs" title="打开按项目聚类的历史会话列表">${icon("history", 12)}<span>历史会话</span></button>
        <select id="compact-thread-select" aria-label="选择 Codex 会话"></select>
        <select id="compact-filter-select" class="compact-filter-select" aria-label="筛选会话">
          <option value="all">全部</option>
          <option value="running">运行中</option>
          <option value="supervised">监工中</option>
          <option value="desktop">Desktop</option>
        </select>
      </div>

      <div class="workspace">
        <div id="sidebar-backdrop" class="sidebar-backdrop"></div>
        <aside id="history-sidebar" class="sidebar" aria-label="历史会话">
          <div class="sidebar-title-bar">
            <span class="sidebar-title-label">${icon("history", 12)}<span>历史会话</span></span>
            <button id="btn-sidebar-close" type="button" class="btn-ghost btn-icon btn-xs sidebar-close-btn" title="收起历史会话">${icon("x", 12)}</button>
          </div>
          <div class="sidebar-controls">
            <div class="sidebar-search-wrap">
              <span class="sidebar-search-icon">${icon("search", 12)}</span>
              <input id="sidebar-search" class="sidebar-search" type="search" placeholder="搜索会话、项目或路径…" autocomplete="off" />
            </div>
            <div id="sidebar-filter-seg" class="filter-seg" role="tablist" aria-label="按状态筛选会话">
              <button type="button" class="filter-seg-btn active" data-filter="all">全部</button>
              <button type="button" class="filter-seg-btn" data-filter="running">运行</button>
              <button type="button" class="filter-seg-btn" data-filter="supervised">监工</button>
              <button type="button" class="filter-seg-btn" data-filter="desktop">Desktop</button>
            </div>
            <div class="sidebar-count-row">
              <span>按项目聚类</span>
              <span id="sidebar-count">0 会话</span>
            </div>
          </div>
          <div id="thread-list" class="thread-list"></div>
        </aside>

        <main class="detail-pane">
          <div id="thread-header" class="thread-header"></div>
          <div id="lock-banner-slot"></div>
          <div id="util-banner-slot"></div>
          <div id="live-banner-slot"></div>
          <div id="pending-slot"></div>
          <nav class="tabs" id="tabs-bar">
            <div class="tabs-left">
              <button class="tab-btn active" data-tab="live">实时流</button>
              <button class="tab-btn" data-tab="workbench">Diff &amp; 终端</button>
              <button class="tab-btn hidden" data-tab="diff">代码 Diff</button>
              <button class="tab-btn hidden" data-tab="commands">终端命令</button>
              <button class="tab-btn" data-tab="harness">事件 &amp; Harness</button>
            </div>
            <div class="tabs-right">
              <button id="btn-toggle-merge-tabs" type="button" class="btn-ghost btn-xs" title="合并或拆分代码 Diff 与终端命令栏">${icon("columns", 11)}<span>拆分栏</span></button>
            </div>
          </nav>
          <div class="tab-body-wrap">
            <section id="tab-body" class="tab-body"></section>
            <button id="btn-scroll-bottom" type="button" class="scroll-bottom-btn hidden" title="滚回实时流底部">${icon("arrowDown", 11)}<span>回到底部</span></button>
          </div>
          <footer class="composer">
            <div id="attach-bar" class="attach-bar hidden">
              <input id="attach-mentions" class="attach-input" type="text" placeholder="@关键文件引用（逗号分隔，如 src/auth.ts, package.json）" autocomplete="off" />
              <input id="attach-images" class="attach-input" type="text" placeholder="本地截图路径（逗号分隔，如 /tmp/ui-bug.png）" autocomplete="off" />
            </div>
            <div class="composer-row">
              <textarea id="steer-input" placeholder="给当前 Codex 发指令或纠偏（1-3 句：错因 + 下一步）… Cmd/Ctrl+Enter 发送"></textarea>
              <div class="composer-actions">
                <button id="btn-steer-interrupt" class="btn-primary" title="立即打断正在跑的命令并发送">${icon("bolt", 12)}<span>打断并发送</span></button>
                <button id="btn-steer-queue" class="btn-ghost" title="等当前命令跑完后再读取">排队发送</button>
              </div>
            </div>
            <div class="composer-meta-row">
              <div id="toast-bar" class="toast"></div>
              <button id="btn-toggle-attach" type="button" class="btn-ghost btn-xs" title="附带 @文件引用 或 本地截图 (localImage + mention)">${icon("paperclip", 12)}<span>@文件 / 截图</span></button>
            </div>
          </footer>
        </main>
      </div>
    </div>
  `;

  // Wire static interactive controls ONCE so polling never destroys user input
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
  const btnNewSession = document.getElementById("btn-new-session");
  const attachBarEl = document.getElementById("attach-bar");
  const attachMentionsEl = document.getElementById("attach-mentions");
  const attachImagesEl = document.getElementById("attach-images");
  const sidebarSearchEl = document.getElementById("sidebar-search");
  const filterSegEl = document.getElementById("sidebar-filter-seg");
  const compactFilterEl = document.getElementById("compact-filter-select");

  const syncFilterControls = (nextFilter) => {
    state.sidebarFilter = nextFilter || "all";
    for (const btn of filterSegEl.querySelectorAll(".filter-seg-btn")) {
      btn.classList.toggle("active", btn.dataset.filter === state.sidebarFilter);
    }
    if (compactFilterEl.value !== state.sidebarFilter) {
      compactFilterEl.value = state.sidebarFilter;
    }
    if (state.snapshot) {
      renderThreadLists(state.snapshot);
    }
  };

  sidebarSearchEl.addEventListener("input", () => {
    state.sidebarQuery = sidebarSearchEl.value || "";
    if (state.snapshot) {
      renderThreadLists(state.snapshot);
    }
  });

  filterSegEl.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-filter]");
    if (!btn) return;
    syncFilterControls(btn.dataset.filter);
  });

  compactFilterEl.addEventListener("change", (ev) => {
    syncFilterControls(ev.target.value);
  });

  const sidebarEl = document.getElementById("history-sidebar");
  const backdropEl = document.getElementById("sidebar-backdrop");
  const tabBodyEl = document.getElementById("tab-body");
  const scrollBottomBtn = document.getElementById("btn-scroll-bottom");

  const isNarrowViewport = () => window.innerWidth < 740;

  const syncSidebarVisibility = () => {
    if (!sidebarEl || !backdropEl) return;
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
    if (state.sidebarDrawerOpen && sidebarSearchEl) {
      sidebarSearchEl.focus();
    }
  };

  const closeHistoryDrawer = () => {
    if (!state.sidebarDrawerOpen) return;
    state.sidebarDrawerOpen = false;
    syncSidebarVisibility();
  };

  document.getElementById("btn-history-toggle").addEventListener("click", toggleHistorySidebar);
  document.getElementById("btn-compact-history").addEventListener("click", () => {
    state.sidebarDrawerOpen = !state.sidebarDrawerOpen;
    syncSidebarVisibility();
    if (state.sidebarDrawerOpen && sidebarSearchEl) sidebarSearchEl.focus();
  });
  document.getElementById("btn-sidebar-close").addEventListener("click", closeHistoryDrawer);
  backdropEl.addEventListener("click", closeHistoryDrawer);

  const updateScrollBottomBtn = () => {
    if (!tabBodyEl || !scrollBottomBtn) return;
    const distFromBottom =
      tabBodyEl.scrollHeight - tabBodyEl.scrollTop - tabBodyEl.clientHeight;
    const show =
      state.activeTab === "live" &&
      tabBodyEl.scrollHeight > tabBodyEl.clientHeight + 160 &&
      distFromBottom > 120;
    scrollBottomBtn.classList.toggle("hidden", !show);
  };

  tabBodyEl.addEventListener("scroll", updateScrollBottomBtn, { passive: true });
  scrollBottomBtn.addEventListener("click", () => {
    tabBodyEl.scrollTo({ top: tabBodyEl.scrollHeight, behavior: "smooth" });
  });

  // Close more-actions popover or narrow history drawer on Escape
  document.addEventListener("click", (ev) => {
    if (!state.moreMenuOpen) return;
    if (!ev.target.closest(".more-menu-wrap")) {
      closeMoreMenu(true);
    }
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (state.moreMenuOpen) closeMoreMenu(true);
      if (state.sidebarDrawerOpen) closeHistoryDrawer();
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
    const defaultCwd =
      state.snapshot?.selected?.worktree?.repoRoot ||
      state.snapshot?.selected?.cwd ||
      state.snapshot?.workspaceDefaults?.defaultCwd ||
      "";
    if (!nsCwdEl.value.trim() && defaultCwd) {
      nsCwdEl.value = defaultCwd;
    }
    drawerEl.classList.remove("hidden");
    if (nsCwdEl.value.trim()) {
      nsPromptEl.focus();
    } else {
      nsCwdEl.focus();
    }
  };

  btnNewSession.addEventListener("click", () => {
    if (drawerEl.classList.contains("hidden")) {
      openNewSessionDrawer();
    } else {
      closeNewSessionDrawer(false);
    }
  });

  document.getElementById("ns-close").addEventListener("click", () => {
    closeNewSessionDrawer(false);
  });
  document.getElementById("ns-cancel").addEventListener("click", () => {
    closeNewSessionDrawer(false);
  });

  const submitNewSession = async () => {
    const cwd =
      nsCwdEl.value.trim() ||
      state.snapshot?.selected?.worktree?.repoRoot ||
      state.snapshot?.selected?.cwd ||
      state.snapshot?.workspaceDefaults?.defaultCwd ||
      "";
    const name = nsNameEl.value.trim();
    const mode = nsModeEl.value || "balanced";
    const sandbox = nsSandboxEl.value || "workspace-write";
    const prompt = nsPromptEl.value.trim();
    const verifyCommands = parseCsvList(nsVerifyEl.value);
    const worktree = Boolean(nsWorktreeEl.checked);
    const requirePlanApproval = Boolean(nsPlanGateEl.checked);
    const structuredDelivery = Boolean(nsStructuredEl.checked);
    const autoCompact = Boolean(nsAutoCompactEl.checked);
    const mentions = parseCsvList(attachMentionsEl.value);
    const images = parseCsvList(attachImagesEl.value);

    await runUiAction(
      {
        action: "create_session",
        cwd: cwd || undefined,
        name: name || undefined,
        mode,
        sandbox,
        worktree,
        requirePlanApproval,
        verifyCommands: verifyCommands.length ? verifyCommands : undefined,
        structuredDelivery,
        autoCompact,
        prompt: prompt || undefined,
        mentions: mentions.length ? mentions : undefined,
        images: images.length ? images : undefined,
      },
      () => {
        closeNewSessionDrawer(true);
        state.activeTab = "live";
        state.lastTabRenderKey = "";
        setToast(
          worktree
            ? "已在独立 Git Worktree 沙盒创建受监工会话"
            : prompt
              ? "已创建共享守护进程会话并开始执行任务"
              : "已创建共享守护进程会话（自带实时流与 Watchdog）",
          "ok",
        );
      },
      { redirectToReturnedThread: true },
    );
  };

  document.getElementById("ns-submit").addEventListener("click", submitNewSession);
  drawerEl.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      closeNewSessionDrawer(false);
    } else if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
      ev.preventDefault();
      submitNewSession();
    }
  });

  document.getElementById("btn-live-toggle").addEventListener("click", () => {
    state.livePolling = !state.livePolling;
    updateTopbarControls();
    if (state.livePolling) {
      schedulePoll(50);
    } else if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  });

  document.getElementById("btn-refresh").addEventListener("click", () => {
    state.lastTabRenderKey = "";
    pollOnce(true, { force: true });
  });

  const switchToThread = (nextId) => {
    closeMoreMenu(false);
    closeHistoryDrawer();
    if (!beginThreadSwitch(state, nextId)) return;
    state.lastTabRenderKey = "";
    setToast("正在切换会话…", "");
    renderAll();
    pollOnce(true, { force: true });
  };

  document
    .getElementById("compact-thread-select")
    .addEventListener("change", (ev) => {
      switchToThread(ev.target.value);
    });

  document.getElementById("tabs-bar").addEventListener("click", (ev) => {
    const mergeToggle = ev.target.closest("#btn-toggle-merge-tabs");
    if (mergeToggle) {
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
      return;
    }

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

  const input = document.getElementById("steer-input");

  const forkThread = async (threadId, message = "") => {
    await runUiAction(
      {
        action: "fork",
        threadId,
        message: message || undefined,
      },
      () => {
        if (message) input.value = "";
        state.activeTab = "live";
        state.lastTabRenderKey = "";
        setToast(
          message
            ? "已基于完整上下文 Fork 到共享守护进程并发送指令"
            : "已基于完整上下文 Fork 到共享守护进程并接管实时流",
          "ok",
        );
      },
      { redirectToReturnedThread: true },
    );
  };

  const sendSteer = async (strategy) => {
    const message = input.value.trim();
    const target = getActionTarget(state);
    if (!target.ready) {
      setToast(
        state.switching ? "会话切换中，请稍候…" : "请先选择一个 Codex 会话",
        "err",
      );
      return;
    }
    if (!message) {
      setToast("请输入要发给 Codex 的指令", "err");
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
        attachMentionsEl.value = "";
        attachImagesEl.value = "";
        setToast(
          strategy === "interrupt"
            ? "已打断当前回合并发送新指令"
            : "已排队发送给 Codex（当前命令结束后生效）",
          "ok",
        );
      },
    );
  };

  input.addEventListener("input", () => {
    updateForkBannerButtonLabel();
  });

  document
    .getElementById("btn-steer-interrupt")
    .addEventListener("click", () => sendSteer("interrupt"));
  document
    .getElementById("btn-steer-queue")
    .addEventListener("click", () => sendSteer("queue"));

  input.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
      ev.preventDefault();
      sendSteer("interrupt");
    }
  });

  // Event delegation for clustered sidebar
  document.getElementById("thread-list").addEventListener("click", (ev) => {
    const clusterHead = ev.target.closest("button[data-cluster-key]");
    if (clusterHead) {
      const key = clusterHead.dataset.clusterKey;
      const def = clusterHead.dataset.clusterDefault === "true";
      toggleSectionExpanded(state, key, def);
      if (state.snapshot) renderThreadLists(state.snapshot);
      return;
    }
    const item = ev.target.closest("button[data-thread-id]");
    if (!item) return;
    switchToThread(item.dataset.threadId);
  });

  document.getElementById("thread-header").addEventListener("click", async (ev) => {
    const moreToggle = ev.target.closest("button[data-toggle-more]");
    if (moreToggle) {
      ev.stopPropagation();
      state.moreMenuOpen = !state.moreMenuOpen;
      const menu = document.getElementById("more-actions-menu");
      if (menu) menu.classList.toggle("hidden", !state.moreMenuOpen);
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
        setToast("已发送硬打断 (turn/interrupt)", "ok"),
      );
    } else if (action === "attach") {
      await runUiAction({ action: "attach", threadId }, () =>
        setToast("已接管实时流并开启 Watchdog 监控", "ok"),
      );
    } else if (action === "detach") {
      await runUiAction({ action: "detach", threadId }, () =>
        setToast("已解除监工附着", "ok"),
      );
    } else if (action === "fork") {
      await forkThread(threadId, input.value.trim());
    } else if (action === "compact") {
      await runUiAction({ action: "compact", threadId, reanchor: true }, () =>
        setToast("已触发原地上下文压缩并重锚定计划与 Harness", "ok"),
      );
    } else if (action === "review") {
      await runUiAction(
        { action: "review", threadId, target: "uncommittedChanges", engine: "structured" },
        () => {
          state.activeTab = "live";
          state.lastTabRenderKey = "";
          setToast("已在独立只读线程发起盲审，正在实时流式输出", "ok");
        },
        { redirectToReturnedThread: true },
      );
    } else if (action === "revert") {
      const restoreFiles = btn.dataset.restoreFiles === "true";
      await runUiAction(
        { action: "revert", threadId, turnId, restoreFiles },
        (res) => {
          state.lastTabRenderKey = "";
          const restored = res?.result?.filesRestored?.restored;
          setToast(
            restored
              ? "已原子回滚本轮对话与本地工作区文件"
              : "已回滚本轮对话历史",
            "ok",
          );
        },
      );
    } else if (action === "handoff") {
      await runUiAction(
        { action: "handoff", threadId, restoreFiles: true },
        (res) => {
          state.activeTab = "live";
          state.lastTabRenderKey = "";
          const restored = res?.result?.filesRestored?.restored;
          setToast(
            restored
              ? "已原子回滚工作区并用干净上下文新线程接力重做"
              : "已用干净上下文新线程接力重做",
            "ok",
          );
        },
        { redirectToReturnedThread: true },
      );
    }
  });

  document.getElementById("util-banner-slot").addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-action]");
    if (!btn || btn.disabled) return;
    const target = getActionTarget(state);
    const threadId = btn.dataset.threadId || target.threadId;
    if (!target.ready || !threadId || threadId !== target.threadId) return;

    const action = btn.dataset.action;
    if (action === "compact") {
      await runUiAction({ action: "compact", threadId, reanchor: true }, () =>
        setToast("已原地压缩上下文并重锚定计划与 Harness", "ok"),
      );
    } else if (action === "handoff") {
      await runUiAction(
        { action: "handoff", threadId, restoreFiles: true },
        () => {
          state.activeTab = "live";
          state.lastTabRenderKey = "";
          setToast("已原子回滚并切换至干净上下文新线程接力", "ok");
        },
        { redirectToReturnedThread: true },
      );
    } else if (action === "worktree_merge") {
      await runUiAction(
        { action: "worktree_merge", threadId, cleanup: true },
        () => setToast("Worktree 分支已成功合并回主干并清理", "ok"),
      );
    } else if (action === "worktree_remove") {
      await runUiAction(
        { action: "worktree_remove", threadId },
        () => setToast("已清理 Worktree 沙盒与临时分支", "ok"),
      );
    }
  });

  document.getElementById("lock-banner-slot").addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-action]");
    if (!btn || btn.disabled) return;
    const target = getActionTarget(state);
    const threadId = btn.dataset.threadId || target.threadId;
    if (!target.ready || !threadId || threadId !== target.threadId) return;

    const action = btn.dataset.action;
    if (action === "fork") {
      await forkThread(threadId, input.value.trim());
    } else if (action === "attach") {
      await runUiAction({ action: "attach", threadId }, () =>
        setToast("已解除锁定并接管实时流", "ok"),
      );
    }
  });

  document.getElementById("live-banner-slot").addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-action='interrupt']");
    if (!btn || btn.disabled) return;
    const target = getActionTarget(state);
    const threadId = btn.dataset.threadId || target.threadId;
    const turnId = btn.dataset.turnId || target.turnId || undefined;
    if (!target.ready || !threadId || threadId !== target.threadId) return;
    await runUiAction({ action: "interrupt", threadId, turnId }, () =>
      setToast("已立即掐断当前运行命令", "ok"),
    );
  });

  document.getElementById("pending-slot").addEventListener("input", (ev) => {
    const inp = ev.target.closest("input[data-reply-req]");
    if (inp) {
      state.replyDrafts.set(inp.dataset.replyReq, inp.value);
    }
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
        {
          action: "respond",
          threadId,
          requestId,
          decision: decision || "accept",
          reply: draft || undefined,
        },
        () => {
          state.replyDrafts.delete(requestId);
          setToast(
            decision === "decline"
              ? "已退回施工图，要求 Codex 修改后重新提交"
              : "已批复施工图，Codex 开始动工",
            "ok",
          );
        },
      );
      return;
    }

    if (kind === "ask_supervisor" || kind === "user_input") {
      if (!draft) {
        setToast("请先输入回复内容", "err");
        return;
      }
      await runUiAction(
        { action: "respond", threadId, requestId, reply: draft },
        () => {
          state.replyDrafts.delete(requestId);
          setToast("已回复 Codex，继续执行中", "ok");
        },
      );
      return;
    }

    await runUiAction(
      {
        action: "respond",
        threadId,
        requestId,
        decision,
        steerAfter: draft || undefined,
      },
      () => {
        state.replyDrafts.delete(requestId);
        setToast(`已提交审批决定: ${decision}`, "ok");
      },
    );
  });

  document.getElementById("tab-body").addEventListener("click", async (ev) => {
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
        copyTextToClipboard(text).then((ok) => {
          setToast(ok ? "已复制完整内容到剪贴板" : "复制失败，请手动选中复制", ok ? "ok" : "err");
        });
      }
      return;
    }

    const ctxBtn = ev.target.closest("button[data-ctx-id]");
    if (ctxBtn) {
      ev.stopPropagation();
      const entry = hostContextPayloads.get(ctxBtn.dataset.ctxId);
      if (entry) {
        await attachContextToHost(entry.label, entry.text);
      }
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
      await runUiAction({ action: "review_reject", threadId }, () => {
        setToast("已将盲审问题一键打回原线程修复", "ok");
      });
      return;
    }

    const fileBtn = ev.target.closest("button[data-open-file]");
    if (fileBtn) {
      ev.stopPropagation();
      const fullPath = fileBtn.dataset.openFile;
      await openFileInHost(fullPath);
      return;
    }

    const bulkBtn = ev.target.closest("button[data-bulk-acc]");
    if (bulkBtn) {
      const expand = bulkBtn.dataset.bulkExpand === "true";
      const keys = (bulkBtn.dataset.bulkKeys || "").split(",").filter(Boolean);
      for (const k of keys) {
        state.collapseOverrides.set(k, expand);
      }
      state.lastTabRenderKey = "";
      renderAll();
      return;
    }

    const accBtn = ev.target.closest("button[data-acc-key]");
    if (accBtn) {
      const key = accBtn.dataset.accKey;
      const def = accBtn.dataset.accDefault === "true";
      toggleSectionExpanded(state, key, def);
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
          () => setToast(enabled ? "已启用 Harness 规则" : "已停用 Harness 规则", "ok"),
        );
      } else if (act === "delete") {
        await runUiAction(
          { action: "harness_delete", lessonId, cwd, threadId },
          () => setToast("已删除 Harness 规则", "ok"),
        );
      } else if (act === "sync_agents") {
        await runUiAction(
          { action: "harness_sync_agents", cwd, threadId },
          (res) => {
            const cnt = res?.result?.syncedCount ?? 0;
            setToast(`已同步 ${cnt} 条高置信度规则到仓库 AGENTS.md`, "ok");
          },
        );
      }
    }
  });
}

const hostContextPayloads = new Map();
const copyPayloads = new Map();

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
    setToast("当前视图不支持挂载上下文胶囊", "warn");
    return;
  }
  try {
    await host.updateModelContext(text);
    setToast(`已将「${label}」挂载到下一条对话消息的上下文`, "ok");
  } catch (err) {
    setToast(`挂载上下文失败: ${err?.message || err}`, "err");
  }
}

async function sendToHostConversation(text) {
  if (!canSendHostMessage()) {
    setToast("当前视图不支持直接向主对话发送消息", "warn");
    return;
  }
  try {
    await host.sendMessage(text);
    setToast("已唤醒 Antigravity 架构师接管审查", "ok");
  } catch (err) {
    setToast(`发送至主对话失败: ${err?.message || err}`, "err");
  }
}

async function openFileInHost(filePath) {
  if (!filePath) return;
  try {
    const res = await host.openFile(filePath);
    if (res?.ok) {
      setToast(`已打开 ${shortCwd(filePath)}`, "ok");
    } else if (res?.unsupported) {
      setToast("当前视图不支持在侧边栏直接打开文件", "");
    } else {
      setToast(`无法在侧边栏打开文件: ${filePath}`, "err");
    }
  } catch {
    setToast("当前视图不支持在侧边栏直接打开文件", "");
  }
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
      const msg = res.content?.[0]?.text || "操作失败";
      setToast(msg, "err");
      return;
    }

    const actionResult = res?.structuredContent?.actionResult;
    const snap = res?.structuredContent?.snapshot;

    if (actionResult && actionResult.ok === false) {
      if (snap) {
        applySnapshot(snap, {
          epoch: actionEpoch,
          requestedThreadId: args.threadId,
        });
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
      if (redirected.accepted) {
        renderAll();
      }
    } else if (snap) {
      applySnapshot(snap, {
        epoch: actionEpoch,
        requestedThreadId: args.threadId,
      });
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

function updateForkBannerButtonLabel() {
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
  const isLocked = Boolean(state.snapshot?.selected?.writerLocked);
  if (btnInt) {
    btnInt.disabled = !target.ready;
    btnInt.innerHTML = isLocked
      ? `${icon("fork", 12)}<span>Fork 并发送</span>`
      : `${icon("bolt", 12)}<span>打断并发送</span>`;
    btnInt.title = isLocked
      ? "基于当前会话完整上下文在共享守护进程中 Fork 新会话并立即发送"
      : "立即打断正在跑的命令并发送";
  }
  if (btnQ) {
    btnQ.disabled = !target.ready || isLocked;
    btnQ.style.display = isLocked ? "none" : "";
  }
  if (btnNs) {
    btnNs.disabled = state.actionBusy;
  }
}

function updateTopbarControls() {
  const btn = document.getElementById("btn-live-toggle");
  if (!btn) return;
  btn.innerHTML = state.livePolling
    ? `<span class="dot dot-live"></span><span>实时</span>`
    : `${icon("pause", 11)}<span>已暂停</span>`;
  btn.className = state.livePolling ? "btn-ghost" : "btn-warn";
}

function renderAll() {
  const snap = state.snapshot;
  updateTopbarControls();

  const daemonDot = document.getElementById("daemon-dot");
  const daemonPill = document.getElementById("daemon-pill");
  const countsPill = document.getElementById("counts-pill");

  if (!snap) {
    daemonDot.className = "dot dot-idle";
    daemonPill.textContent = "等待数据…";
    return;
  }

  if (snap.daemon?.connected) {
    const anyRunning = (snap.counts?.running || 0) > 0;
    daemonDot.className = anyRunning ? "dot dot-pulse" : "dot dot-live";
    const ver = snap.daemon.daemonVersion ? ` v${snap.daemon.daemonVersion}` : "";
    daemonPill.className = anyRunning ? "pill pill-running" : "pill pill-live";
    daemonPill.textContent = `${snap.daemon.activeTransport || "daemon"}${ver}`;
  } else {
    daemonDot.className = "dot dot-danger";
    daemonPill.className = "pill pill-danger";
    daemonPill.textContent = "Daemon 未连接";
  }

  const parts = [];
  if (snap.counts?.running) parts.push(`运行中 ${snap.counts.running}`);
  if (snap.counts?.pendingApprovals) {
    parts.push(`待审批 ${snap.counts.pendingApprovals}`);
  }
  if (parts.length > 0) {
    countsPill.style.display = "inline-flex";
    countsPill.className = snap.counts.pendingApprovals
      ? "pill pill-warn"
      : "pill pill-running";
    countsPill.textContent = parts.join(" · ");
  } else {
    countsPill.style.display = "none";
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
  if (countEl) {
    countEl.textContent =
      groups.length > 0
        ? `${groups.length} 项目 · ${matchedTotal} 会话`
        : `${matchedTotal} 会话`;
  }

  // Wide sidebar clustered by project
  const listEl = document.getElementById("thread-list");
  if (listEl) {
    if (threads.length === 0) {
      listEl.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">${icon("spark", 18)}</div>
          <div>暂无 Codex 会话，点左上角「新建会话」立即开始</div>
        </div>
      `;
    } else if (groups.length === 0) {
      listEl.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">${icon("search", 16)}</div>
          <div>没有匹配当前筛选条件的会话</div>
        </div>
      `;
    } else {
      const searching = Boolean(state.sidebarQuery.trim());
      listEl.innerHTML = groups
        .map((grp, idx) => {
          const clusterKey = `cluster:${grp.key}`;
          const hasSelected = grp.threads.some((t) => t.id === selectedId);
          const defaultOpen =
            searching ||
            hasSelected ||
            grp.runningCount > 0 ||
            grp.pendingCount > 0 ||
            idx < 3;
          const open = isSectionExpanded(state, clusterKey, defaultOpen);

          const groupStatusDot =
            grp.pendingCount > 0
              ? `<span class="dot dot-warn" title="待审批 ${grp.pendingCount}"></span>`
              : grp.runningCount > 0
                ? `<span class="dot dot-pulse" title="运行中 ${grp.runningCount}"></span>`
                : "";

          const itemsHtml = open
            ? `
              <div class="cluster-body">
                ${grp.threads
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
                    const tags = [];
                    if (t.pendingCount > 0) {
                      tags.push(`<span class="mini-tag warn">审批 ${t.pendingCount}</span>`);
                    } else if (running) {
                      tags.push(`<span class="mini-tag run">运行中</span>`);
                    }
                    if (t.writerLocked) {
                      tags.push(`<span class="mini-tag warn">已锁定</span>`);
                    } else if (t.supervised) {
                      tags.push(`<span class="mini-tag live">监工</span>`);
                    } else if (t.desktopOwned) {
                      tags.push(`<span class="mini-tag">Desktop</span>`);
                    }
                    if (t.worktreeBranch) {
                      tags.push(
                        `<span class="mini-tag" title="Worktree 分支 ${esc(t.worktreeBranch)}">${esc(t.worktreeBranch)}</span>`,
                      );
                    }
                    return `
                      <button type="button" class="thread-item ${active} ${forkCls}" data-thread-id="${esc(t.id)}">
                        <div class="thread-item-title">
                          ${t._isForkChild ? `<span class="fork-glyph">${icon("corner", 11)}</span>` : ""}
                          <span class="${dotCls}"></span>
                          <span class="label">${esc(title)}</span>
                        </div>
                        <div class="thread-item-meta">
                          <span class="thread-item-tags">${tags.join('<span class="meta-sep">·</span>') || esc(t.model || "")}</span>
                          <span>${esc(fmtRelTime(t.updatedAt))}</span>
                        </div>
                      </button>
                    `;
                  })
                  .join("")}
              </div>
            `
            : "";

          return `
            <div class="cluster-group ${open ? "open" : ""}">
              <button type="button" class="cluster-head" data-cluster-key="${esc(clusterKey)}" data-cluster-default="${defaultOpen}" title="${esc(grp.fullPath || grp.label)}">
                <span class="cluster-head-left">
                  <span class="chev">${icon("chevron", 11)}</span>
                  ${icon("folder", 12)}
                  <span class="cluster-name">${esc(grp.label)}</span>
                </span>
                <span class="cluster-head-right">
                  ${groupStatusDot}
                  <span class="cluster-count">${grp.threads.length}</span>
                </span>
              </button>
              ${itemsHtml}
            </div>
          `;
        })
        .join("");
    }
  }

  // Narrow side-pane clustered dropdown (<optgroup> by project)
  const selectEl = document.getElementById("compact-thread-select");
  if (selectEl) {
    if (groups.length === 0) {
      selectEl.innerHTML = `<option value="">暂无匹配会话</option>`;
    } else {
      selectEl.innerHTML = groups
        .map((grp) => {
          const opts = grp.threads
            .map((t) => {
              const running = isRunningStatus(t.status);
              const statusTag = t.writerLocked
                ? "[锁定] "
                : t.pendingCount > 0
                  ? `[审批${t.pendingCount}] `
                  : running
                    ? "[运行中] "
                    : t.supervised
                      ? "[监工] "
                      : "";
              const forkPrefix = t._isForkChild ? "↳ " : "";
              const label = `${forkPrefix}${statusTag}${t.name || t.preview || t.id.slice(0, 10)}`;
              return `<option value="${esc(t.id)}" ${t.id === selectedId ? "selected" : ""}>${esc(label)}</option>`;
            })
            .join("");
          return `<optgroup label="${esc(`${grp.label} (${grp.threads.length})`)}">${opts}</optgroup>`;
        })
        .join("");
    }
  }
}

function renderSelectedThread(snap) {
  const sel = snap.selected;
  const headerEl = document.getElementById("thread-header");
  const lockSlot = document.getElementById("lock-banner-slot");
  const utilSlot = document.getElementById("util-banner-slot");
  const liveSlot = document.getElementById("live-banner-slot");
  const pendingSlot = document.getElementById("pending-slot");
  const tabBody = document.getElementById("tab-body");

  // Update tabs with clean numeric badge pills & merged/split Diff+Commands mode
  const fCount = sel?.diffStats?.files?.length || 0;
  const cCount = sel?.commands?.length || 0;
  const lCount = snap.harness?.lessons?.length || 0;
  const wbTotal = fCount + cCount;

  const mergeBtn = document.getElementById("btn-toggle-merge-tabs");
  if (mergeBtn) {
    mergeBtn.innerHTML = state.mergeDiffAndCommands
      ? `${icon("columns", 11)}<span>拆分栏</span>`
      : `${icon("layers", 11)}<span>合并 Diff/终端</span>`;
    mergeBtn.title = state.mergeDiffAndCommands
      ? "将 Diff & 终端 拆分为两个独立标签页"
      : "将代码 Diff 与终端命令压缩合并到一个标签栏";
  }

  const tabBtns = document.querySelectorAll("#tabs-bar .tab-btn");
  for (const btn of tabBtns) {
    const k = btn.dataset.tab;
    if (k === "workbench") {
      btn.classList.toggle("hidden", !state.mergeDiffAndCommands);
      btn.innerHTML =
        wbTotal > 0
          ? `Diff &amp; 终端 <span class="tab-badge">${wbTotal}</span>`
          : "Diff &amp; 终端";
    } else if (k === "diff") {
      btn.classList.toggle("hidden", state.mergeDiffAndCommands);
      btn.innerHTML =
        fCount > 0 ? `代码 Diff <span class="tab-badge">${fCount}</span>` : "代码 Diff";
    } else if (k === "commands") {
      btn.classList.toggle("hidden", state.mergeDiffAndCommands);
      btn.innerHTML =
        cCount > 0 ? `终端命令 <span class="tab-badge">${cCount}</span>` : "终端命令";
    } else if (k === "harness") {
      btn.innerHTML =
        lCount > 0
          ? `事件 &amp; Harness <span class="tab-badge">${lCount}</span>`
          : "事件 &amp; Harness";
    }
    btn.classList.toggle("active", k === state.activeTab);
  }

  // Update History toggle badge on topbar
  const histBtn = document.getElementById("btn-history-toggle");
  if (histBtn) {
    const totalThreads = (snap.threads || []).length;
    histBtn.innerHTML =
      totalThreads > 0
        ? `${icon("history", 12)}<span>历史会话</span><span class="tab-badge">${totalThreads}</span>`
        : `${icon("history", 12)}<span>历史会话</span>`;
  }

  if (!sel) {
    updateComposerState();
    headerEl.innerHTML = `<div class="thread-title">未选择会话</div>`;
    lockSlot.innerHTML = "";
    utilSlot.innerHTML = "";
    liveSlot.innerHTML = "";
    pendingSlot.innerHTML = "";
    state.lastTabRenderKey = "";
    tabBody.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">${icon("terminal", 18)}</div>
        <div>点左上角「新建会话」在共享守护进程启动新任务，或在左侧选择任一项目会话，实时观察思考流、终端命令和代码 Diff。</div>
      </div>
    `;
    return;
  }

  const running = isRunningStatus(sel.turnStatus);
  const statusPillCls =
    sel.pendingRequests?.length > 0
      ? "pill pill-warn"
      : running
        ? "pill pill-running"
        : sel.turnStatus === "failed"
          ? "pill pill-danger"
          : "pill";

  const statusText =
    sel.pendingRequests?.length > 0
      ? `暂停待处理 (${sel.pendingRequests.length})`
      : running
        ? `运行中 · ${fmtDuration(sel.elapsedSec)}`
        : sel.turnStatus || "idle";

  const ctxPct = sel.contextUsage?.fillPercent;
  const diffAdded = sel.diffStats?.addedLines || 0;
  const diffRemoved = sel.diffStats?.removedLines || 0;
  const actionsReady = getActionTarget(state).ready;
  const disabledAttr = actionsReady ? "" : "disabled";
  const idleActionDisabled = !actionsReady || running ? "disabled" : "";
  const boundAttrs = `data-thread-id="${esc(sel.threadId)}" data-turn-id="${esc(sel.turnId || "")}"`;
  const hasComposerDraft = Boolean(
    document.getElementById("steer-input")?.value?.trim(),
  );
  const forkBtnText = hasComposerDraft ? "Fork 并发送" : "Fork 接管";
  updateComposerState();

  // Decluttered primary actions + sleek `···` secondary actions popover
  let actionsHtml = "";
  if (sel.canAttach) {
    if (sel.writerLocked) {
      actionsHtml = `
        <button class="btn-primary" data-action="fork" ${boundAttrs} ${disabledAttr} title="基于当前会话完整上下文在共享守护进程中分叉接管">
          ${icon("fork", 12)}<span data-fork-text="1">${esc(forkBtnText)}</span>
        </button>
      `;
    } else if (sel.desktopOwned) {
      actionsHtml = `
        <button class="btn-primary" data-action="fork" ${boundAttrs} ${disabledAttr} title="基于完整历史分叉到共享守护进程，避免桌面端写锁冲突">
          ${icon("fork", 12)}<span data-fork-text="1">${esc(forkBtnText)}</span>
        </button>
        <button class="btn-ghost" data-action="attach" ${boundAttrs} ${disabledAttr} title="直接尝试接管原会话实时流（若桌面端未锁定）">接管实时流</button>
      `;
    } else {
      actionsHtml = `
        <button class="btn-primary" data-action="attach" ${boundAttrs} ${disabledAttr} title="订阅该会话的实时增量流并启用 Watchdog">
          ${icon("play", 11)}<span>接管实时流</span>
        </button>
      `;
    }
  } else {
    const primaryBtn =
      running && !sel.writerLocked
        ? `<button class="btn-danger" data-action="interrupt" ${boundAttrs} ${disabledAttr} title="立即掐断正在跑的命令与回合">${icon("stop", 12)}<span>硬打断</span></button>`
        : ctxPct != null && ctxPct >= 85
          ? `<button class="btn-warn" data-action="compact" ${boundAttrs} ${disabledAttr} title="原地压缩上下文并重锚定计划与 Harness">${icon("compress", 12)}<span>原地压缩</span></button>`
          : "";

    const reviewAsk = `请审查 Codex 会话 ${sel.threadId}（${sel.name || "unnamed"}，状态 ${sel.turnStatus}，目录 ${sel.cwd || ""}），给出下一步决策或接管处理。`;
    const menuItems = [
      `
        <button type="button" class="menu-item" data-action="review" ${boundAttrs} ${idleActionDisabled}>
          <span class="menu-item-title">${icon("review", 13)}<span>独立盲审</span></span>
          <span class="menu-item-sub">只读线程无偏见检查 Bug 与漏测边界</span>
        </button>
      `,
      sel.turnId
        ? `
          <button type="button" class="menu-item" data-action="revert" data-restore-files="${sel.canRevertFiles ? "true" : "false"}" ${boundAttrs} ${idleActionDisabled}>
            <span class="menu-item-title">${icon("undo", 13)}<span>${sel.canRevertFiles ? "原子回滚本轮" : "回滚本轮对话"}</span></span>
            <span class="menu-item-sub">${sel.canRevertFiles ? "同步恢复本轮前磁盘快照与对话历史" : "回滚本轮对话历史"}</span>
          </button>
        `
        : "",
      `
        <button type="button" class="menu-item" data-action="handoff" ${boundAttrs} ${idleActionDisabled}>
          <span class="menu-item-title">${icon("handoff", 13)}<span>干净换人接力</span></span>
          <span class="menu-item-sub">原子回滚并用干净新线程带避坑指南重做</span>
        </button>
      `,
      `
        <button type="button" class="menu-item ${ctxPct != null && ctxPct >= 75 ? "warn" : ""}" data-action="compact" ${boundAttrs} ${idleActionDisabled}>
          <span class="menu-item-title">${icon("compress", 13)}<span>原地压缩上下文</span></span>
          <span class="menu-item-sub">压缩历史并重锚定计划与 Harness 规则</span>
        </button>
      `,
      canSendHostMessage()
        ? `
          <button type="button" class="menu-item" data-host-send="${esc(reviewAsk)}">
            <span class="menu-item-title">${icon("spark", 13)}<span>交由架构师接管</span></span>
            <span class="menu-item-sub">唤醒 Antigravity 主对话审查与拍板</span>
          </button>
        `
        : "",
      `<div class="menu-divider"></div>`,
      `
        <button type="button" class="menu-item danger" data-action="detach" ${boundAttrs} ${disabledAttr}>
          <span class="menu-item-title">${icon("x", 13)}<span>解除监工</span></span>
          <span class="menu-item-sub">取消实时流订阅，保留后台会话</span>
        </button>
      `,
    ]
      .filter(Boolean)
      .join("");

    actionsHtml = `
      ${primaryBtn}
      <div class="more-menu-wrap">
        <button id="btn-more-menu" type="button" class="btn-ghost btn-icon" data-toggle-more="1" title="更多操作" aria-haspopup="menu" aria-expanded="${state.moreMenuOpen ? "true" : "false"}">${icon("dots", 14)}</button>
        <div id="more-actions-menu" class="more-menu ${state.moreMenuOpen ? "" : "hidden"}" role="menu">
          ${menuItems}
        </div>
      </div>
    `;
  }

  // Calm inline metadata line instead of noisy pill wall
  const metaItems = [];
  if (sel.model) {
    metaItems.push(`<span class="meta-item mono">${esc(sel.model)}</span>`);
  }
  if (sel.cwd) {
    metaItems.push(
      `<span class="meta-item mono" title="${esc(sel.cwd)}">${esc(shortCwd(sel.cwd))}</span>`,
    );
  }
  if (diffAdded || diffRemoved) {
    metaItems.push(
      `<span class="meta-item mono"><span style="color:var(--success)">+${diffAdded}</span> / <span style="color:var(--danger)">-${diffRemoved}</span></span>`,
    );
  }
  if (ctxPct != null) {
    metaItems.push(
      ctxPct >= 85
        ? `<span class="pill pill-danger">Ctx ${ctxPct}%</span>`
        : `<span class="meta-item mono">Ctx ${ctxPct}%</span>`,
    );
  }

  const activeGatePills = [];
  if (sel.writerLocked) {
    activeGatePills.push(
      `<span class="pill pill-warn">${icon("lock", 11)}<span>桌面端锁定</span></span>`,
    );
  } else if (sel.desktopOwned) {
    activeGatePills.push(
      `<span class="pill">${icon("monitor", 11)}<span>Codex Desktop</span></span>`,
    );
  }
  if (sel.worktree && !sel.worktree.cleanedUp) {
    activeGatePills.push(
      `<span class="pill pill-running" title="${esc(sel.worktree.worktreePath)}">${icon("branch", 11)}<span>${esc(sel.worktree.branch)}</span></span>`,
    );
  }
  if (sel.requirePlanApproval) {
    activeGatePills.push(
      `<span class="pill">${icon("blueprint", 11)}<span>审图闸门</span></span>`,
    );
  }
  if (sel.completionGate?.enabled) {
    const cg = sel.completionGate;
    const cgCls = cg.passed
      ? "pill-live"
      : cg.retriesExhausted
        ? "pill-danger"
        : "pill-warn";
    const cgIcon = cg.passed ? "check" : cg.retriesExhausted ? "alert" : "clock";
    const cgLabel = cg.passed
      ? "验货通过"
      : cg.retriesExhausted
        ? "验货未过"
        : `验货门禁 (${cg.verifyCommands.length})`;
    activeGatePills.push(
      `<span class="pill ${cgCls}" title="${esc(cg.verifyCommands.join(" ; "))}">${icon(cgIcon, 11)}<span>${esc(cgLabel)}</span></span>`,
    );
  }
  if (sel.structuredDelivery) {
    activeGatePills.push(
      `<span class="pill">${icon("pkg", 11)}<span>强类型交付</span></span>`,
    );
  }
  if (sel.forkedFromId) {
    activeGatePills.push(
      `<span class="pill pill-subtle" title="分叉自 ${esc(sel.forkedFromId)}">${icon("fork", 11)}<span>Fork</span></span>`,
    );
  }
  if (sel.compactionCount > 0) {
    activeGatePills.push(
      `<span class="pill pill-subtle">${icon("compress", 11)}<span>已压缩 ${sel.compactionCount} 次</span></span>`,
    );
  }

  headerEl.innerHTML = `
    <div class="thread-header-row">
      <div class="thread-title" title="${esc(sel.name || sel.threadId)}">${esc(sel.name || sel.threadId)}</div>
      <div class="thread-actions">
        ${state.switching ? `<span class="pill pill-warn">切换中…</span>` : ""}
        ${actionsHtml}
      </div>
    </div>
    <div class="thread-meta-line">
      <span class="${statusPillCls}">${esc(statusText)}</span>
      ${
        sel.source === "supervised"
          ? `<span class="pill pill-live">监工 · ${esc(sel.mode || "balanced")}</span>`
          : `<span class="pill pill-subtle">旁观</span>`
      }
      ${activeGatePills.join("")}
      ${metaItems.length ? `<span class="meta-sep">·</span>${metaItems.join('<span class="meta-sep">·</span>')}` : ""}
    </div>
  `;

  // Desktop writer-lock / fork banner
  if (sel.writerLocked) {
    lockSlot.innerHTML = `
      <div class="lock-banner">
        <div class="lock-banner-copy">
          <div class="lock-banner-title">${icon("lock", 13)}<span>该会话正被 Codex Desktop 占用写锁</span></div>
          <div class="lock-banner-desc">无法直接向原会话写入或打断。点右侧即可基于完整上下文在共享守护进程中分叉接管（带实时流与 Watchdog）。</div>
        </div>
        <div class="lock-banner-actions">
          <button id="btn-lock-fork" class="btn-primary" data-action="fork" ${boundAttrs} ${disabledAttr}>${icon("fork", 12)}<span data-fork-text="1">${esc(forkBtnText)}</span></button>
          <button class="btn-ghost" data-action="attach" ${boundAttrs} ${disabledAttr} title="若已在桌面端关闭该会话，可重试直接接管">重试接管</button>
        </div>
      </div>
    `;
  } else if (sel.desktopOwned) {
    lockSlot.innerHTML = `
      <div class="lock-banner info">
        <div class="lock-banner-copy">
          <div class="lock-banner-title">${icon("monitor", 13)}<span>来自 Codex Desktop 的会话</span></div>
          <div class="lock-banner-desc">若桌面端当前打开了该会话，直接写入会触发写锁冲突；推荐点「Fork 接管」基于完整上下文在共享守护进程继续。</div>
        </div>
        <div class="lock-banner-actions">
          <button id="btn-lock-fork" class="btn-primary" data-action="fork" ${boundAttrs} ${disabledAttr}>${icon("fork", 12)}<span data-fork-text="1">${esc(forkBtnText)}</span></button>
        </div>
      </div>
    `;
  } else {
    lockSlot.innerHTML = "";
  }

  // Worktree / Context-Pressure / Handoff utility banners
  const utilBanners = [];
  if (sel.worktree && !sel.worktree.cleanedUp) {
    utilBanners.push(`
      <div class="util-banner">
        <div class="util-banner-text">
          ${icon("branch", 13)}
          <span><b>Worktree 隔离沙盒</b> · 分支 <code>${esc(sel.worktree.branch)}</code></span>
        </div>
        <div class="util-banner-actions">
          <button class="btn-success btn-xs" data-action="worktree_merge" ${boundAttrs} ${disabledAttr} title="提交改动并合并回主分支，随后清理 Worktree">${icon("merge", 12)}<span>合并回主干</span></button>
          <button class="btn-ghost btn-xs" data-action="worktree_remove" ${boundAttrs} ${disabledAttr} title="放弃并移除该隔离 Worktree">${icon("trash", 12)}<span>清理</span></button>
        </div>
      </div>
    `);
  }
  if (ctxPct != null && ctxPct >= 85 && sel.source === "supervised") {
    utilBanners.push(`
      <div class="util-banner warn">
        <div class="util-banner-text">
          ${icon("alert", 13)}
          <span><b>上下文高压 (${ctxPct}%)</b> · 可原地压缩并重锚定当前计划、allowedPaths 与 Harness 规则</span>
        </div>
        <div class="util-banner-actions">
          <button class="btn-warn btn-xs" data-action="compact" ${boundAttrs} ${disabledAttr}>${icon("compress", 12)}<span>立即原地压缩</span></button>
        </div>
      </div>
    `);
  }
  if (sel.suggestHandoff && sel.source === "supervised" && !running) {
    utilBanners.push(`
      <div class="util-banner warn">
        <div class="util-banner-text">
          ${icon("handoff", 13)}
          <span><b>检测到多次纠偏/异常 (${sel.failureSignalCount})</b> · 避免上下文污染降智，建议一键原子回滚并开干净新线程带避坑指南接力</span>
        </div>
        <div class="util-banner-actions">
          <button class="btn-primary btn-xs" data-action="handoff" ${boundAttrs} ${disabledAttr}>${icon("handoff", 12)}<span>干净换人接力</span></button>
        </div>
      </div>
    `);
  }
  utilSlot.innerHTML = utilBanners.join("");

  // Live banner when actively running
  if (running) {
    const activeDesc = sel.activeItem
      ? sel.activeItem.type === "commandExecution"
        ? `exec: ${sel.activeItem.command || "running…"}`
        : `${sel.activeItem.type}`
      : "模型思考 / 生成中…";
    const itemSec =
      sel.activeItem?.elapsedSec != null ? ` (${fmtDuration(sel.activeItem.elapsedSec)})` : "";
    liveSlot.innerHTML = `
      <div class="live-banner">
        <div class="live-banner-text">
          <span class="dot dot-pulse"></span>
          <span class="live-banner-cmd">${esc(activeDesc + itemSec)}</span>
        </div>
        <button class="btn-danger btn-xs" data-action="interrupt" ${boundAttrs} ${disabledAttr}>${icon("stop", 11)}<span>掐断</span></button>
      </div>
    `;
  } else {
    liveSlot.innerHTML = "";
  }

  // Pending approvals / plan blueprint / ask_supervisor cards (preserve focus while typing!)
  const pending = sel.pendingRequests || [];
  const pendingKey = `${sel.threadId}:${actionsReady ? "1" : "0"}:${pending.map((r) => r.requestId).join(",")}`;
  const userTypingPending =
    document.activeElement && pendingSlot.contains(document.activeElement);

  if (pending.length === 0) {
    state.lastPendingKey = "";
    pendingSlot.innerHTML = "";
  } else if (!userTypingPending || pendingKey !== state.lastPendingKey) {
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
                  planArgs.summary ? `方案概要：${planArgs.summary}` : "",
                  Array.isArray(planArgs.filesToModify) && planArgs.filesToModify.length
                    ? `拟改动文件：${planArgs.filesToModify.join(", ")}`
                    : "",
                  Array.isArray(planArgs.steps) && planArgs.steps.length
                    ? `施工步骤：\n${planArgs.steps.map((s, idx) => `  ${idx + 1}. ${s}`).join("\n")}`
                    : "",
                  Array.isArray(planArgs.risks) && planArgs.risks.length
                    ? `风险点：\n${planArgs.risks.map((r) => `  - ${r}`).join("\n")}`
                    : "",
                  Array.isArray(planArgs.verification) && planArgs.verification.length
                    ? `验证命令：${planArgs.verification.join(" ; ")}`
                    : "",
                ]
                  .filter(Boolean)
                  .join("\n")
              : isAsk
                ? JSON.stringify(req.details?.arguments || req.details?.questions || {}, null, 2)
                : req.details?.command ||
                  (req.details?.paths || []).join("\n") ||
                  JSON.stringify(req.details || {}, null, 2);
            const reasons = (req.riskReasons || []).length
              ? `<div style="font-size:11px;color:var(--danger)">拦截原因：${esc(req.riskReasons.join(", "))}</div>`
              : "";
            const escalatePrompt = `Codex 会话 ${sel.threadId} 正在等待处理（${req.requestId}: ${req.summary}）。请查看并帮我拍板回复。`;
            const titleHtml = isPlanGate
              ? `${icon("blueprint", 13)}<span>施工图同步阻塞审批（0 文件改动） · ${esc(req.summary)}</span>`
              : isAsk
                ? `${icon("chat", 13)}<span>Codex 主动求助 · ${esc(req.summary)}</span>`
                : `${icon("shield", 13)}<span>审批拦截 · ${esc(req.summary)}</span>`;
            return `
              <div class="pending-card ${isAsk || isPlanGate ? "ask" : ""}">
                <div class="pending-title">
                  <span class="pending-title-main">${titleHtml}</span>
                  <span class="pill">${esc(req.requestId)}</span>
                </div>
                ${reasons}
                <div class="pending-code">${esc(body)}</div>
                <div class="pending-controls">
                  <input class="pending-input" data-reply-req="${esc(req.requestId)}" value="${esc(draft)}" placeholder="${isPlanGate ? "可选：修改意见（如：第 2 步复用现有 helper）…" : isAsk ? "输入给 Codex 的答复…" : "可选：附带一句话纠偏说明 (steerAfter)…"}">
                  ${
                    isPlanGate
                      ? `
                        <button class="btn-success" ${boundAttrs} ${disabledAttr} data-respond-req="${esc(req.requestId)}" data-kind="plan_approval" data-decision="accept">${icon("check", 12)}<span>批复动工</span></button>
                        <button class="btn-danger" ${boundAttrs} ${disabledAttr} data-respond-req="${esc(req.requestId)}" data-kind="plan_approval" data-decision="decline">${icon("undo", 12)}<span>退回重拟</span></button>
                      `
                      : isAsk
                        ? `<button class="btn-primary" ${boundAttrs} ${disabledAttr} data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}">${icon("send", 12)}<span>回复 Codex</span></button>`
                        : `
                          <button class="btn-success" ${boundAttrs} ${disabledAttr} data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}" data-decision="accept">放行</button>
                          <button class="btn-ghost" ${boundAttrs} ${disabledAttr} data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}" data-decision="acceptForSession" title="本会话内同类操作自动放行">本会话放行</button>
                          <button class="btn-danger" ${boundAttrs} ${disabledAttr} data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}" data-decision="decline">拒绝</button>
                          <button class="btn-ghost" ${boundAttrs} ${disabledAttr} data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}" data-decision="cancel">打断回合</button>
                        `
                  }
                  ${
                    canSendHostMessage()
                      ? `<button class="btn-ghost btn-xs" data-host-send="${esc(escalatePrompt)}" title="让 Antigravity 架构师接管拍板">${icon("spark", 12)}<span>架构师接管</span></button>`
                      : ""
                  }
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    `;
  }

  // Incremental & copy-safe rendering for #tab-body
  const selObj = window.getSelection?.();
  const hasSelectionInTab = Boolean(
    selObj &&
      !selObj.isCollapsed &&
      selObj.rangeCount > 0 &&
      tabBody.contains(selObj.anchorNode),
  );
  const tabRenderKey = computeTabRenderKey(sel, snap.harness);
  if (hasSelectionInTab || tabRenderKey === state.lastTabRenderKey) {
    return;
  }
  state.lastTabRenderKey = tabRenderKey;
  hostContextPayloads.clear();
  copyPayloads.clear();

  const prevScrollTop = tabBody.scrollTop;
  const nearBottom =
    tabBody.scrollHeight - tabBody.scrollTop - tabBody.clientHeight < 60;

  if (state.activeTab === "live") {
    tabBody.innerHTML = renderLiveTab(sel);
  } else if (state.activeTab === "workbench") {
    tabBody.innerHTML = renderWorkbenchTab(sel);
  } else if (state.activeTab === "diff") {
    tabBody.innerHTML = renderDiffTab(sel);
  } else if (state.activeTab === "commands") {
    tabBody.innerHTML = renderCommandsTab(sel);
  } else {
    tabBody.innerHTML = renderHarnessTab(sel, snap.harness);
  }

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

function renderCommandAccordionRow(c, keyPrefix, idx) {
  const key = `${keyPrefix}:${c.itemId || idx}`;
  const isRunning = c.status === "inProgress";
  const isFailed = !isRunning && c.exitCode !== null && c.exitCode !== 0;
  const defaultOpen = isRunning || isFailed;
  const open = isSectionExpanded(state, key, defaultOpen);

  const summary = cleanCommandSummary(c.command);
  const raw = String(c.command || "").trim();
  const showRawSeparately = raw && raw !== summary;
  const badge = isRunning
    ? `<span class="pill pill-running">运行中</span>`
    : c.exitCode === 0
      ? `<span class="pill pill-live">exit 0${c.durationMs != null ? ` · ${(c.durationMs / 1000).toFixed(1)}s` : ""}</span>`
      : `<span class="pill pill-danger">exit ${esc(c.exitCode ?? "?")}</span>`;

  const cmdCtxBtn =
    open && canUpdateHostContext()
      ? (() => {
          const ctxId = registerHostContextPayload(
            `cmd:${c.itemId || idx}`,
            `命令 ${summary.slice(0, 32)}`,
            `[Codex Command Output]\nThread: ${state.displayedThreadId}\nCommand: ${raw}\nStatus: ${c.status} (exit ${c.exitCode ?? "?"})\nOutput:\n${c.outputTail || "(empty)"}`,
          );
          return `<div class="inline-card-actions"><button type="button" class="btn-ghost btn-xs" data-ctx-id="${esc(ctxId)}">${icon("paperclip", 11)}<span>挂载输出到对话</span></button></div>`;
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
          ? `
            <div class="cmd-detail">
              ${showRawSeparately ? `<div class="cmd-raw">$ ${esc(raw)}</div>` : ""}
              ${c.outputTail ? `<pre class="cmd-out">${esc(c.outputTail)}</pre>` : `<div style="font-size:11px;color:var(--fg-3)">(无终端输出)</div>`}
              ${cmdCtxBtn}
            </div>
          `
          : ""
      }
    </div>
  `;
}

function renderBlindReviewCard(sel) {
  const rep = sel.lastReviewReport;
  if (!rep) return "";
  const tid = sel.threadId;
  const revKey = `review:${tid}:${rep.completedAt || 0}`;
  const revOpen = isSectionExpanded(state, revKey, true);
  const s = rep.structured;
  const verdict = s?.verdict || rep.status || "completed";
  const verdictCls =
    verdict === "approve"
      ? "pill pill-live"
      : verdict === "request_changes"
        ? "pill pill-danger"
        : "pill pill-warn";

  const ctxId = canUpdateHostContext()
    ? registerHostContextPayload(
        `review:${tid}`,
        "独立盲审报告",
        `[Codex Blind Review Report]\nSource Thread: ${tid}\nReviewer Thread: ${rep.reviewerThreadId}\nVerdict: ${verdict}\n${s ? JSON.stringify(s, null, 2) : rep.rawText || ""}`,
      )
    : null;
  const askArchText = `Codex 独立盲审线程 ${rep.reviewerThreadId} 已完成对 ${tid} 的审查（结论: ${verdict}）。请帮我拍板哪些问题需要打回修复。`;
  const hasIssues = Boolean(
    s &&
      ((s.blockingBugs?.length || 0) > 0 ||
        (s.missingEdgeCases?.length || 0) > 0 ||
        (s.scopeViolations?.length || 0) > 0),
  );
  const targetThreadForReject = rep.sourceThreadId || tid;

  const bodyHtml = s
    ? `
      ${s.summary ? `<div style="margin-bottom:6px;font-weight:550">${esc(s.summary)}</div>` : ""}
      ${
        s.blockingBugs?.length
          ? `<div class="review-section-title">${icon("alert", 11)}<span>阻塞 Bug (${s.blockingBugs.length})</span></div><ul class="review-list">${s.blockingBugs
              .map(
                (b) =>
                  `<li><code>${esc(b.file)}${b.line ? `:${b.line}` : ""}</code> — ${esc(b.issue)} <span style="color:var(--fg-2)">(建议：${esc(b.fix)})</span></li>`,
              )
              .join("")}</ul>`
          : ""
      }
      ${
        s.missingEdgeCases?.length
          ? `<div class="review-section-title">${icon("shield", 11)}<span>漏测边界 (${s.missingEdgeCases.length})</span></div><ul class="review-list">${s.missingEdgeCases
              .map((e) => `<li><b>${esc(e.area)}</b>: ${esc(e.detail)}</li>`)
              .join("")}</ul>`
          : ""
      }
      ${
        s.scopeViolations?.length
          ? `<div class="review-section-title">${icon("x", 11)}<span>越界修改 (${s.scopeViolations.length})</span></div><ul class="review-list">${s.scopeViolations
              .map((v) => `<li><code>${esc(v.file)}</code>: ${esc(v.reason)}</li>`)
              .join("")}</ul>`
          : ""
      }
    `
    : `<div class="md-body">${renderSafeMarkdown(rep.rawText || "")}</div>`;

  return `
    <div class="card ${revOpen ? "open" : ""}">
      <button type="button" class="acc-toggle" data-acc-key="${esc(revKey)}" data-acc-default="true">
        <span class="acc-left">
          <span class="chev">${icon("chevron", 11)}</span>
          ${icon("review", 13)}
          <span>独立盲审报告</span>
          ${!revOpen && s?.summary ? `<span class="acc-preview">${esc(s.summary)}</span>` : ""}
        </span>
        <span class="acc-right"><span class="${verdictCls}">${esc(verdict)}</span></span>
      </button>
      ${
        revOpen
          ? `
            <div class="card-body">
              ${bodyHtml}
              <div class="inline-card-actions">
                ${
                  hasIssues || verdict !== "approve"
                    ? `<button type="button" class="btn-primary btn-xs" data-action="review_reject" data-thread-id="${esc(targetThreadForReject)}">${icon("undo", 11)}<span>打回原线程修复</span></button>`
                    : ""
                }
                ${ctxId ? `<button type="button" class="btn-ghost btn-xs" data-ctx-id="${esc(ctxId)}">${icon("paperclip", 11)}<span>挂载报告到对话</span></button>` : ""}
                ${canSendHostMessage() ? `<button type="button" class="btn-ghost btn-xs" data-host-send="${esc(askArchText)}">${icon("spark", 11)}<span>架构师拍板</span></button>` : ""}
              </div>
            </div>
          `
          : ""
      }
    </div>
  `;
}

function renderStructuredDeliveryCard(sel) {
  const d = sel.lastStructuredDelivery;
  if (!d) return "";
  const tid = sel.threadId;
  const cwd = sel.cwd || "";
  const key = `delivery:${tid}`;
  const open = isSectionExpanded(state, key, true);
  const ctxId = canUpdateHostContext()
    ? registerHostContextPayload(
        `delivery:${tid}`,
        "结构化交付单",
        `[Codex Typed Delivery Contract]\nThread: ${tid}\n${JSON.stringify(d, null, 2)}`,
      )
    : null;

  return `
    <div class="card ${open ? "open" : ""}">
      <button type="button" class="acc-toggle" data-acc-key="${esc(key)}" data-acc-default="true">
        <span class="acc-left">
          <span class="chev">${icon("chevron", 11)}</span>
          ${icon("pkg", 13)}
          <span>结构化交付单 (Typed Delivery)</span>
          ${!open ? `<span class="acc-preview">${esc(d.summary)}</span>` : ""}
        </span>
        <span class="acc-right"><span class="pill pill-live">${(d.changedFiles || []).length} 文件</span></span>
      </button>
      ${
        open
          ? `
            <div class="card-body">
              <div style="font-weight:550;margin-bottom:6px">${esc(d.summary)}</div>
              ${
                d.changedFiles?.length
                  ? `
                    <div class="review-section-title">改动文件</div>
                    <div class="file-chips" style="margin-bottom:6px">
                      ${d.changedFiles
                        .map((f) => {
                          const abs = f.startsWith("/") ? f : cwd ? `${cwd.replace(/\/+$/, "")}/${f}` : f;
                          return `<button type="button" class="file-chip" data-open-file="${esc(abs)}">${esc(f)}</button>`;
                        })
                        .join("")}
                    </div>
                  `
                  : ""
              }
              ${
                d.publicApiChanges?.length
                  ? `<div class="review-section-title">接口/契约变更</div><ul class="review-list">${d.publicApiChanges.map((a) => `<li><code>${esc(a)}</code></li>`).join("")}</ul>`
                  : ""
              }
              ${
                d.verificationCommandsRun?.length
                  ? `<div class="review-section-title">验收命令结果</div><ul class="review-list">${d.verificationCommandsRun
                      .map(
                        (v) =>
                          `<li><span class="pill ${v.passed ? "pill-live" : "pill-danger"}">${v.passed ? "PASS" : "FAIL"}</span> <code>${esc(v.command)}</code>${v.notes ? ` — ${esc(v.notes)}` : ""}</li>`,
                      )
                      .join("")}</ul>`
                  : ""
              }
              ${
                d.risks?.length
                  ? `<div class="review-section-title">遗留风险 / 待确认</div><ul class="review-list">${d.risks.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>`
                  : ""
              }
              ${
                ctxId
                  ? `<div class="inline-card-actions"><button type="button" class="btn-ghost btn-xs" data-ctx-id="${esc(ctxId)}">${icon("paperclip", 11)}<span>挂载交付单到对话</span></button></div>`
                  : ""
              }
            </div>
          `
          : ""
      }
    </div>
  `;
}

function renderLiveTab(sel) {
  const blocks = [];
  const tid = sel.threadId;

  if (sel.turnError) {
    blocks.push(
      `<div class="anomaly-banner"><b>回合错误：</b>${esc(sel.turnError.message || JSON.stringify(sel.turnError))}</div>`,
    );
  }
  const anomalies = (sel.anomalies || []).slice(-3).reverse();
  for (let i = 0; i < anomalies.length; i += 1) {
    const a = anomalies[i];
    const msg = a.message || JSON.stringify(a);
    const ctxId = canUpdateHostContext()
      ? registerHostContextPayload(
          `anom:${tid}:${i}`,
          `Watchdog 告警 ${a.type}`,
          `[Codex Watchdog Anomaly]\nThread: ${tid}\nType: ${a.type}\nDetails: ${msg}`,
        )
      : null;
    const askText = `Codex 会话 ${tid} 触发了 Watchdog 告警 (${a.type})：${msg}。请帮我检查并给出下一步纠偏。`;
    blocks.push(`
      <div class="anomaly-banner">
        <div><b>Watchdog 告警 (${esc(a.type)})：</b>${esc(msg)}</div>
        ${
          ctxId || canSendHostMessage()
            ? `<div class="inline-card-actions">
                ${ctxId ? `<button type="button" class="btn-ghost btn-xs" data-ctx-id="${esc(ctxId)}">${icon("paperclip", 11)}<span>挂载到对话</span></button>` : ""}
                ${canSendHostMessage() ? `<button type="button" class="btn-ghost btn-xs" data-host-send="${esc(askText)}">${icon("spark", 11)}<span>让架构师接管</span></button>` : ""}
              </div>`
            : ""
        }
      </div>
    `);
  }

  if (sel.lastReviewReport) {
    blocks.push(renderBlindReviewCard(sel));
  }

  if (sel.lastStructuredDelivery) {
    blocks.push(renderStructuredDeliveryCard(sel));
  }

  if (sel.plan) {
    const planKey = `plan:${tid}`;
    const planDefault = isRunningStatus(sel.turnStatus) || sel.plan.completedSteps < sel.plan.totalSteps;
    const planOpen = isSectionExpanded(state, planKey, planDefault);
    const stepsHtml = (sel.plan.steps || [])
      .map((s) => {
        const stepGlyph =
          s.status === "completed"
            ? icon("check", 12)
            : s.status === "inProgress"
              ? `<span class="dot dot-pulse"></span>`
              : icon("circle", 10);
        return `<li class="plan-step ${esc(s.status)}"><span class="plan-dot">${stepGlyph}</span><span>${esc(s.step)}</span></li>`;
      })
      .join("");
    blocks.push(`
      <div class="card ${planOpen ? "open" : ""}">
        <button type="button" class="acc-toggle" data-acc-key="${esc(planKey)}" data-acc-default="${planDefault}">
          <span class="acc-left">
            <span class="chev">${icon("chevron", 11)}</span>
            ${icon("blueprint", 13)}
            <span>执行计划</span>
            ${!planOpen && sel.plan.explanation ? `<span class="acc-preview">${esc(sel.plan.explanation)}</span>` : ""}
          </span>
          <span class="acc-right">${sel.plan.totalSteps ? `${sel.plan.completedSteps}/${sel.plan.totalSteps}` : ""}</span>
        </button>
        ${
          planOpen
            ? `
              <div class="card-body">
                ${sel.plan.explanation ? `<div style="margin-bottom:6px;color:var(--fg-2)">${esc(sel.plan.explanation)}</div>` : ""}
                ${stepsHtml ? `<ul class="plan-list">${stepsHtml}</ul>` : ""}
              </div>
            `
            : ""
        }
      </div>
    `);
  }

  // Full scrollable chronological conversation stream (preserves ALL user prompts + FULL Codex replies!)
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
  const hasConversation = rawTranscript.length > 0 || Boolean(streamingText);

  if (hasConversation) {
    const cards = rawTranscript
      .filter((m) => m && String(m.text || "").trim())
      .map((m, idx) => {
        const isUser = m.role === "user";
        const isCommentary = !isUser && m.phase === "commentary";
        const copyId = registerCopyPayload(`msg:${tid}:${m.id || idx}`, m.text);
        const roleIcon = isUser ? icon("user", 12) : icon("chat", 12);
        const roleLabel = isUser
          ? "指令"
          : isCommentary
            ? "过程说明"
            : "Codex 回复";
        const timeStr = m.ts ? new Date(m.ts).toLocaleTimeString() : "";
        const cardCls = isUser
          ? "msg-card msg-user"
          : isCommentary
            ? "msg-card msg-commentary"
            : "msg-card msg-assistant";
        return `
          <article class="${cardCls}">
            <div class="msg-card-head">
              <span class="msg-card-role">${roleIcon}<span>${roleLabel}</span></span>
              <span class="msg-card-meta">
                ${timeStr ? `<span>${esc(timeStr)}</span>` : ""}
                <button type="button" class="btn-ghost btn-xs" data-copy-id="${esc(copyId)}" title="复制完整内容">${icon("copy", 11)}<span>复制</span></button>
              </span>
            </div>
            <div class="msg-card-body">
              <div class="md-body">${renderSafeMarkdown(m.text)}</div>
            </div>
          </article>
        `;
      });

    if (streamingText) {
      const copyId = registerCopyPayload(`msg:${tid}:streaming`, streamingText);
      cards.push(`
        <article class="msg-card msg-assistant msg-streaming">
          <div class="msg-card-head">
            <span class="msg-card-role"><span class="dot dot-pulse"></span><span>Codex 实时生成中…</span></span>
            <span class="msg-card-meta">
              <button type="button" class="btn-ghost btn-xs" data-copy-id="${esc(copyId)}" title="复制当前内容">${icon("copy", 11)}<span>复制</span></button>
            </span>
          </div>
          <div class="msg-card-body">
            <div class="md-body">${renderSafeMarkdown(streamingText)}</div>
          </div>
        </article>
      `);
    }

    blocks.push(`
      <div class="transcript-stream">
        <div class="transcript-header-row">
          <span>完整对话流（共 ${cards.length} 条，支持滚轮浏览全文）</span>
        </div>
        ${cards.join("")}
      </div>
    `);
  }

  const reasoning =
    sel.streamingReasoning ||
    sel.reasoningSummaries?.[sel.reasoningSummaries.length - 1]?.text ||
    "";
  if (reasoning) {
    const rKey = `reasoning:${tid}`;
    const rDefault = Boolean(sel.streamingReasoning);
    const rOpen = isSectionExpanded(state, rKey, rDefault);
    const rPreview = reasoning.replace(/\s+/g, " ").slice(0, 80);
    blocks.push(`
      <div class="card ${rOpen ? "open" : ""}">
        <button type="button" class="acc-toggle" data-acc-key="${esc(rKey)}" data-acc-default="${rDefault}">
          <span class="acc-left">
            <span class="chev">${icon("chevron", 11)}</span>
            <span>思考摘要</span>
            ${!rOpen ? `<span class="acc-preview">${esc(rPreview)}</span>` : ""}
          </span>
          <span class="acc-right">${sel.streamingReasoning ? "流式更新中…" : "点击展开"}</span>
        </button>
        ${
          rOpen
            ? `<div class="card-body"><div class="reasoning-text">${esc(reasoning)}</div></div>`
            : ""
        }
      </div>
    `);
  }

  const allCmds = sel.commands || [];
  const recentCmds = allCmds.slice(-6).reverse();
  if (recentCmds.length > 0) {
    const grpKey = `cmdgrp:${tid}`;
    const failCount = allCmds.filter((c) => c.exitCode !== null && c.exitCode !== 0).length;
    const runCount = allCmds.filter((c) => c.status === "inProgress").length;
    // Auto-open on Live tab only when commands are running or failing; otherwise stay compact so full reply stream leads
    const grpDefault = runCount > 0 || failCount > 0;
    const grpOpen = isSectionExpanded(state, grpKey, grpDefault);
    const summaryBadge = runCount
      ? `<span class="pill pill-running">运行中 ${runCount}</span>`
      : failCount
        ? `<span class="pill pill-danger">失败 ${failCount}</span>`
        : `<span class="pill pill-live">全部通过</span>`;

    blocks.push(`
      <div class="cmd-group ${grpOpen ? "open" : ""}">
        <button type="button" class="acc-toggle" data-acc-key="${esc(grpKey)}" data-acc-default="${grpDefault}">
          <span class="acc-left">
            <span class="chev">${icon("chevron", 11)}</span>
            ${icon("terminal", 13)}
            <span>最近终端命令 (${recentCmds.length}${allCmds.length > recentCmds.length ? ` / 共 ${allCmds.length}` : ""})</span>
          </span>
          <span class="acc-right">${summaryBadge}</span>
        </button>
        ${
          grpOpen
            ? `<div class="cmd-list-inner">${recentCmds.map((c, i) => renderCommandAccordionRow(c, `livecmd:${tid}`, i)).join("")}</div>`
            : ""
        }
      </div>
    `);
  }

  if (blocks.length === 0) {
    return `
      <div class="empty-state">
        <div class="empty-state-icon">${icon("chat", 18)}</div>
        <div>会话暂无活动输出，可在下方直接给 Codex 发指令。</div>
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

  const filterBar = `
    <div class="workbench-bar">
      <div class="workbench-seg" role="tablist" aria-label="压缩栏筛选">
        <button type="button" class="workbench-seg-btn ${filter === "all" ? "active" : ""}" data-wb-filter="all">全部 (${fCount + cCount})</button>
        <button type="button" class="workbench-seg-btn ${filter === "diff" ? "active" : ""}" data-wb-filter="diff">代码 Diff (${fCount})</button>
        <button type="button" class="workbench-seg-btn ${filter === "commands" ? "active" : ""}" data-wb-filter="commands">终端命令 (${cCount})</button>
      </div>
      <span style="font-size:11px;color:var(--fg-3)">代码变更与终端输出合并视图</span>
    </div>
  `;

  if (fCount === 0 && cCount === 0 && !sel.diff) {
    return `
      ${filterBar}
      <div class="empty-state">
        <div class="empty-state-icon">${icon("layers", 18)}</div>
        <div>当前会话尚无代码 Diff 或终端命令执行记录。</div>
      </div>
    `;
  }

  const parts = [filterBar];

  if (filter === "all" || filter === "diff") {
    const diffSecKey = `wbdiff:${tid}`;
    const diffDefault = filter === "diff" || fCount > 0 || Boolean(sel.diff);
    const diffOpen = isSectionExpanded(state, diffSecKey, diffDefault);
    const diffBadge =
      fCount > 0
        ? `<span class="pill pill-live">+${sel.diffStats?.addedLines || 0}</span><span class="pill pill-danger">-${sel.diffStats?.removedLines || 0}</span>`
        : `<span class="pill pill-subtle">0 文件</span>`;

    parts.push(`
      <div class="card ${diffOpen ? "open" : ""}">
        <button type="button" class="acc-toggle" data-acc-key="${esc(diffSecKey)}" data-acc-default="${diffDefault}">
          <span class="acc-left">
            <span class="chev">${icon("chevron", 11)}</span>
            ${icon("file", 13)}
            <span>代码 Diff (${fCount} 文件)</span>
          </span>
          <span class="acc-right">${diffBadge}</span>
        </button>
        ${
          diffOpen
            ? `<div class="card-body"><div class="workbench-section">${renderDiffTab(sel)}</div></div>`
            : ""
        }
      </div>
    `);
  }

  if (filter === "all" || filter === "commands") {
    const cmdSecKey = `wbcmd:${tid}`;
    const cmdDefault = filter === "commands" || cCount > 0;
    const cmdOpen = isSectionExpanded(state, cmdSecKey, cmdDefault);
    const cmds = sel.commands || [];
    const failCount = cmds.filter((c) => c.exitCode !== null && c.exitCode !== 0).length;
    const runCount = cmds.filter((c) => c.status === "inProgress").length;
    const cmdBadge =
      runCount > 0
        ? `<span class="pill pill-running">运行中 ${runCount}</span>`
        : failCount > 0
          ? `<span class="pill pill-danger">失败 ${failCount}</span>`
          : cCount > 0
            ? `<span class="pill pill-live">全部通过</span>`
            : `<span class="pill pill-subtle">0 命令</span>`;

    parts.push(`
      <div class="card ${cmdOpen ? "open" : ""}">
        <button type="button" class="acc-toggle" data-acc-key="${esc(cmdSecKey)}" data-acc-default="${cmdDefault}">
          <span class="acc-left">
            <span class="chev">${icon("chevron", 11)}</span>
            ${icon("terminal", 13)}
            <span>终端命令 (${cCount} 条)</span>
          </span>
          <span class="acc-right">${cmdBadge}</span>
        </button>
        ${
          cmdOpen
            ? `<div class="card-body"><div class="workbench-section">${renderCommandsTab(sel)}</div></div>`
            : ""
        }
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
      return `
        <div class="empty-state">
          <div class="empty-state-icon">${icon("file", 18)}</div>
          <div>当前回合尚无代码 Diff。</div>
        </div>
      `;
    }
    return `
      <div class="card open">
        <div class="card-header">
          <span>修改文件 (${files.length}) · 点击在 Antigravity 中打开</span>
          <span>+${sel.diffStats.addedLines || 0} / -${sel.diffStats.removedLines || 0}</span>
        </div>
        <div class="card-body">
          <div class="file-chips">
            ${files
              .map((f) => {
                const abs = f.startsWith("/") ? f : cwd ? `${cwd.replace(/\/+$/, "")}/${f}` : f;
                return `<button type="button" class="file-chip" data-open-file="${esc(abs)}" title="打开 ${esc(abs)}">${esc(f)}</button>`;
              })
              .join("")}
          </div>
        </div>
      </div>
    `;
  }

  const allKeys = sections.map((s, idx) => `diff:${tid}:${s.file}:${idx}`);
  const toolbar = `
    <div class="section-toolbar">
      <span>共 ${sections.length} 个文件 · <b style="color:var(--success)">+${sel.diffStats?.addedLines || 0}</b> / <b style="color:var(--danger)">-${sel.diffStats?.removedLines || 0}</b></span>
      <div class="section-toolbar-actions">
        <button type="button" class="btn-ghost btn-xs" data-bulk-acc="diff" data-bulk-expand="true" data-bulk-keys="${esc(allKeys.join(","))}">全部展开</button>
        <button type="button" class="btn-ghost btn-xs" data-bulk-acc="diff" data-bulk-expand="false" data-bulk-keys="${esc(allKeys.join(","))}">全部折叠</button>
      </div>
    </div>
  `;

  const fileCards = sections
    .map((sec, idx) => {
      const key = allKeys[idx];
      const defaultOpen = sections.length <= 2 || idx === 0;
      const open = isSectionExpanded(state, key, defaultOpen);
      const abs = sec.file.startsWith("/")
        ? sec.file
        : cwd
          ? `${cwd.replace(/\/+$/, "")}/${sec.file}`
          : sec.file;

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

      const diffCtxBtn = canUpdateHostContext()
        ? (() => {
            const ctxId = registerHostContextPayload(
              `diff:${tid}:${idx}`,
              `Diff ${sec.file}`,
              `[Codex Live Diff]\nThread: ${tid}\nFile: ${abs} (+${sec.added}/-${sec.removed})\n\`\`\`diff\n${sec.lines.join("\n").slice(0, 8000)}\n\`\`\``,
            );
            return `<button type="button" class="btn-ghost btn-xs" data-ctx-id="${esc(ctxId)}" title="挂载该文件 Diff 到下一条对话上下文">${icon("paperclip", 11)}<span>挂载</span></button>`;
          })()
        : "";

      return `
        <div class="diff-file-card ${open ? "open" : ""}">
          <div class="diff-file-head">
            <button type="button" class="acc-toggle" data-acc-key="${esc(key)}" data-acc-default="${defaultOpen}">
              <span class="acc-left">
                <span class="chev">${icon("chevron", 11)}</span>
                <span class="diff-file-name" title="${esc(sec.file)}">${esc(sec.file)}</span>
              </span>
              <span class="acc-right">
                <span class="pill pill-live">+${sec.added}</span>
                <span class="pill pill-danger">-${sec.removed}</span>
              </span>
            </button>
            ${diffCtxBtn}
            <button type="button" class="btn-ghost btn-xs" data-open-file="${esc(abs)}" title="在 Antigravity 中打开">打开</button>
          </div>
          ${open ? `<div class="diff-view">${linesHtml}</div>` : ""}
        </div>
      `;
    })
    .join("");

  return `${toolbar}${fileCards}`;
}

function renderCommandsTab(sel) {
  const tid = sel.threadId;
  const cmds = [...(sel.commands || [])].reverse();
  if (cmds.length === 0) {
    return `
      <div class="empty-state">
        <div class="empty-state-icon">${icon("terminal", 18)}</div>
        <div>暂无命令执行记录。</div>
      </div>
    `;
  }
  const allKeys = cmds.map((c, i) => `allcmd:${tid}:${c.itemId || i}`);
  const toolbar = `
    <div class="section-toolbar">
      <span>共 ${cmds.length} 条命令（点击任意行展开输出）</span>
      <div class="section-toolbar-actions">
        <button type="button" class="btn-ghost btn-xs" data-bulk-acc="cmd" data-bulk-expand="true" data-bulk-keys="${esc(allKeys.join(","))}">全部展开</button>
        <button type="button" class="btn-ghost btn-xs" data-bulk-acc="cmd" data-bulk-expand="false" data-bulk-keys="${esc(allKeys.join(","))}">全部折叠</button>
      </div>
    </div>
  `;
  return `
    ${toolbar}
    <div class="cmd-group">
      <div class="cmd-list-inner" style="border-top:none">
        ${cmds.map((c, i) => renderCommandAccordionRow(c, `allcmd:${tid}`, i)).join("")}
      </div>
    </div>
  `;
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

  const roiStrip = `
    <div class="roi-strip">
      <div class="roi-strip-copy">
        <span class="inline-icon">${icon("shield", 13)}<span>已累计为你拦截 <b>${roi.totalBlocked || 0}</b> 次历史同类错误</span></span>
        <span class="pill">${roi.enabledLessons || 0} 条生效规则</span>
        ${
          (roi.staleLessonIds?.length || 0) > 0
            ? `<span class="pill pill-warn">${roi.staleLessonIds.length} 条长期 0 触发，可归档</span>`
            : ""
        }
      </div>
      ${
        harness?.cwd
          ? `<button type="button" class="btn-ghost btn-xs" data-harness-action="sync_agents" title="将高置信度项目规则同步到仓库 AGENTS.md 受管区块">${icon("file", 11)}<span>同步到 AGENTS.md</span></button>`
          : ""
      }
    </div>
  `;

  const harnessCard = `
    <div class="card ${hOpen ? "open" : ""}">
      <button type="button" class="acc-toggle" data-acc-key="${esc(hKey)}" data-acc-default="true">
        <span class="acc-left">
          <span class="chev">${icon("chevron", 11)}</span>
          ${icon("shield", 13)}
          <span>自学习错题本 Harness 2.0 (${lessons.length})</span>
        </span>
        <span class="acc-right">语义路由 + 命令/路径/Diff 硬拦截</span>
      </button>
      ${
        hOpen
          ? `
            <div style="border-top:1px solid var(--line-2);background:var(--bg-1)">
              ${
                lessons.length === 0
                  ? `<div class="empty-state" style="padding:16px">当前项目与全局尚无记录规则。Codex 犯错并被纠偏后会自动沉淀到这里。</div>`
                  : lessons
                      .map((l) => {
                        const enabled = l.enabled !== false;
                        const guardPills = [];
                        if (l.guard?.blockCommandRegex) {
                          guardPills.push(`<span class="pill pill-warn">命令拦截</span>`);
                        }
                        if (l.guard?.forbidPaths?.length) {
                          guardPills.push(`<span class="pill pill-warn">路径拦截</span>`);
                        }
                        if (l.guard?.forbidDiffRegex) {
                          guardPills.push(`<span class="pill pill-danger">Diff硬拦截</span>`);
                        }
                        return `
                          <div class="lesson-row" style="opacity:${enabled ? 1 : 0.5}">
                            <div class="lesson-head">
                              <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap">
                                <span class="pill">${esc(l.scope)}</span>
                                <span class="pill">${esc(l.category)}</span>
                                <span class="pill ${l.severity === "high" ? "pill-danger" : ""}">${esc(l.severity)}</span>
                                ${guardPills.join("")}
                                ${(l.blockedCount || 0) > 0 ? `<span class="pill pill-live">${icon("shield", 10)}<span>拦截 ×${l.blockedCount}</span></span>` : ""}
                                ${l.occurrences > 1 ? `<span class="pill">出现 ×${l.occurrences}</span>` : ""}
                                ${l.isStale ? `<span class="pill pill-warn">长期未触发</span>` : ""}
                              </div>
                              <div style="display:flex;gap:4px">
                                <button type="button" class="btn-ghost btn-xs" data-harness-action="toggle" data-lesson-id="${esc(l.id)}" data-next-enabled="${!enabled}">${enabled ? "停用" : "启用"}</button>
                                <button type="button" class="btn-ghost btn-xs" data-harness-action="delete" data-lesson-id="${esc(l.id)}">删除</button>
                              </div>
                            </div>
                            <div style="font-weight:550">${esc(l.rule)}</div>
                            ${l.mistake ? `<div style="font-size:11px;color:var(--fg-3)">曾犯错误：${esc(l.mistake)}</div>` : ""}
                          </div>
                        `;
                      })
                      .join("")
              }
            </div>
          `
          : ""
      }
    </div>
  `;

  const eventsCard = `
    <div class="card ${eOpen ? "open" : ""}">
      <button type="button" class="acc-toggle" data-acc-key="${esc(eKey)}" data-acc-default="${events.length > 0 && events.length <= 10}">
        <span class="acc-left">
          <span class="chev">${icon("chevron", 11)}</span>
          ${icon("terminal", 13)}
          <span>Watchdog 实时事件流 (${events.length})</span>
        </span>
        <span class="acc-right">自动放行 ${sel.autoApprovedCount || 0} 次</span>
      </button>
      ${
        eOpen
          ? `
            <div style="border-top:1px solid var(--line-2);background:var(--bg-1)">
              ${
                events.length === 0
                  ? `<div class="empty-state" style="padding:16px">暂无本地 Watchdog 事件（接管实时流后记录）。</div>`
                  : events
                      .map(
                        (e) => `
                      <div class="event-row">
                        <span><b>${esc(e.type)}</b> ${esc(e.command || e.summary || e.message || e.status || "")}</span>
                        <span style="color:var(--fg-3);white-space:nowrap">${e.ts ? new Date(e.ts).toLocaleTimeString() : ""}</span>
                      </div>
                    `,
                      )
                      .join("")
              }
            </div>
          `
          : ""
      }
    </div>
  `;

  return `${roiStrip}${harnessCard}${eventsCard}`;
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
      if (applied && manual) {
        setToast(`已刷新 · ${new Date().toLocaleTimeString()}`, "");
      }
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
      const nextDelay = selRunning ? 750 : anyRunning ? 1200 : 2500;
      schedulePoll(nextDelay);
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

  // Register MCP App handlers BEFORE connect() so no initial notification is missed
  host.setHandlers({
    onToolInput: ({ arguments: args }) => {
      if (args?.threadId) {
        beginThreadSwitch(state, args.threadId);
      }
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
    root.innerHTML = `<div class="empty-state" style="color:var(--danger)">Codex Live 初始化失败：${esc(err?.message || err)}</div>`;
  }
});
