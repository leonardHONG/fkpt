import {
  cleanCommandSummary,
  esc,
  formatDiffCommentsPrompt,
  renderDiffStatBlocks,
  renderGitHubDiffTable,
  renderSafeMarkdown,
  splitUnifiedDiffByFile,
} from "./formatters.mjs";
import { createHostBridge } from "./host-bridge.mjs";
import { portablePath, resolveFilePath } from "./paths.mjs";
import { icon } from "./icons.mjs";
import {
  acceptSnapshot,
  acknowledgeDiffComments,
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
const submitShortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘↵" : "Ctrl+Enter";
const hostContextPayloads = new Map();
const copyPayloads = new Map();

function shortCwd(cwd) {
  if (!cwd) return "";
  const parts = portablePath(cwd).replace(/\/+$/, "").split("/");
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
  el.className = `toast-float ${kind}`;
  el.textContent = text;
  if (toastClearTimer) clearTimeout(toastClearTimer);
  if (text && kind !== "err") {
    toastClearTimer = setTimeout(() => {
      if (state.toast?.text === text && el.textContent === text) {
        el.textContent = "";
      }
    }, 4000);
  }
}

const EFFORT_LABELS = {
  minimal: "极简",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最强",
  ultra: "超算",
  persistent: "深度",
};

function formatEffortLabel(effort) {
  const key = String(effort || "").trim();
  if (!key) return "思考 默认";
  const cn = EFFORT_LABELS[key];
  return cn ? `思考 ${cn}` : `思考 ${key}`;
}

function getEffectiveModelAndEffort(snap) {
  const catalog = snap?.modelCatalog || { defaultModel: null, defaultEffort: null, models: [] };
  const sel = snap?.selected;
  const models = Array.isArray(catalog.models) ? catalog.models : [];

  const chosenModel =
    state.draftModel ||
    sel?.model ||
    catalog.defaultModel ||
    models[0]?.id ||
    "";

  const modelEntry = models.find((m) => m.id === chosenModel) || models[0] || null;
  const supportedEfforts =
    modelEntry?.supportedEfforts?.length > 0
      ? modelEntry.supportedEfforts
      : ["low", "medium", "high", "xhigh", "max"];

  let chosenEffort =
    state.draftEffort ||
    sel?.effort ||
    catalog.defaultEffort ||
    modelEntry?.defaultEffort ||
    supportedEfforts[0] ||
    "";

  if (chosenEffort && !supportedEfforts.includes(chosenEffort)) {
    chosenEffort =
      modelEntry?.defaultEffort && supportedEfforts.includes(modelEntry.defaultEffort)
        ? modelEntry.defaultEffort
        : supportedEfforts[supportedEfforts.length - 1] || "";
  }

  return {
    models,
    modelEntry,
    model: chosenModel,
    effort: chosenEffort,
    supportedEfforts,
  };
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
    setToast(`已挂载「${label}」`, "ok");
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
    setToast("已通知架构师接管", "ok");
  } catch (err) {
    setToast(`发送失败: ${err?.message || err}`, "err");
  }
}

async function openFileInHost(filePath) {
  if (!filePath) return;
  try {
    const res = await host.openFile(filePath);
    if (res?.ok) setToast(`已打开 ${shortCwd(filePath)}`, "ok");
    else if (res?.unsupported) setToast("当前视图不支持直接打开文件", "");
    else setToast(`无法打开文件: ${filePath}`, "err");
  } catch (err) {
    setToast(err.message, "err");
  }
}

function buildStaticShell() {
  const root = document.getElementById("app");
  root.innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <div class="topbar-left">
          <button id="btn-history-toggle" type="button" class="btn-icon" title="历史会话">
            ${icon("sidebar", 15)}
            <span id="sidebar-alert-pip" class="icon-pip hidden"></span>
          </button>
          <button id="btn-session-title" type="button" class="session-title-btn" title="Codex Live · 点击展开历史会话">
            <span id="daemon-dot" class="dot dot-idle"></span>
            <span id="session-title-text" class="session-title-text">Codex Live</span>
          </button>
        </div>

        <nav class="topbar-nav" id="tabs-bar" aria-label="主视图切换">
          <button type="button" class="nav-seg-btn active" data-tab="live">对话</button>
          <button type="button" class="nav-seg-btn" data-tab="workbench">变更</button>
          <button type="button" class="nav-seg-btn" data-tab="harness">错题本</button>
        </nav>

        <div class="topbar-right">
          <div id="topbar-actions-slot" class="topbar-actions-slot"></div>
          <button id="btn-new-session" type="button" class="btn-icon" title="新建 Codex 会话">${icon("plus", 15)}</button>
          <div id="more-menu-slot" class="more-menu-wrap"></div>
        </div>
      </header>

      <section id="new-session-drawer" class="new-session-sheet hidden" aria-label="新建 Codex 会话">
        <div class="ns-head">
          <span>新建 Codex 会话</span>
          <button id="ns-close" type="button" class="btn-icon" title="关闭">${icon("x", 14)}</button>
        </div>
        <div class="ns-field">
          <label for="ns-cwd">工作目录</label>
          <input id="ns-cwd" type="text" list="ns-cwd-list" placeholder="例如 D:\\项目\\demo 或 /path/to/repo" autocomplete="off" />
          <datalist id="ns-cwd-list"></datalist>
        </div>
        <div class="ns-grid-2">
          <div class="ns-field">
            <label for="ns-model">模型</label>
            <select id="ns-model"></select>
          </div>
          <div class="ns-field">
            <label for="ns-effort">思考能力</label>
            <select id="ns-effort"></select>
          </div>
        </div>
        <div class="ns-field">
          <label for="ns-prompt">首条任务指令（可选，${submitShortcut} 创建）</label>
          <textarea id="ns-prompt" placeholder="描述你想让 Codex 完成的任务，留空则创建待命会话…"></textarea>
        </div>
        <details class="ns-advanced">
          <summary>${icon("chevron", 11)}<span>高级选项</span></summary>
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
            <div class="sidebar-search-wrap">
              <span class="sidebar-search-icon">${icon("search", 12)}</span>
              <input id="sidebar-search" class="sidebar-search" type="search" placeholder="搜索历史会话…" autocomplete="off" />
            </div>
            <button id="btn-filter-running" type="button" class="btn-filter-run" title="仅看运行中会话">运行中</button>
          </div>
          <div id="thread-list" class="thread-list"></div>
        </aside>

        <main class="detail-pane">
          <div id="notice-slot"></div>
          <div id="pending-slot"></div>

          <div class="tab-body-wrap">
            <section id="tab-body" class="tab-body"></section>
            <button id="btn-scroll-bottom" type="button" class="scroll-bottom-btn hidden" title="滚回底部">${icon("arrowDown", 12)}<span>回到底部</span></button>
          </div>

          <footer class="composer-wrap">
            <div id="toast-bar" class="toast-float"></div>
            <div id="quota-shell" class="quota-shell"></div>
            <div class="composer-island">
              <div id="attach-bar" class="attach-bar hidden">
                <input id="attach-mentions" class="attach-input" type="text" placeholder="@文件引用（逗号分隔，如 src/auth.ts）" autocomplete="off" />
                <input id="attach-images" class="attach-input" type="text" placeholder="本地截图路径（逗号分隔）" autocomplete="off" />
              </div>
              <textarea id="steer-input" class="composer-input" rows="1" placeholder="给 Codex 发指令… ${submitShortcut} 发送"></textarea>
              <div class="composer-foot">
                <div class="composer-foot-left">
                  <button id="btn-toggle-attach" type="button" class="btn-icon" title="附带 @文件引用 或 本地截图">${icon("paperclip", 13)}</button>
                  <div class="pill-select-wrap" title="切换 Codex 模型（下一轮立即生效）">
                    <select id="composer-model-select" class="pill-select" aria-label="选择模型"></select>
                    <span class="pill-select-chev">${icon("chevron", 10)}</span>
                  </div>
                  <div class="pill-select-wrap" title="切换思考能力强度（Reasoning Effort）">
                    <select id="composer-effort-select" class="pill-select effort-select" aria-label="选择思考能力"></select>
                    <span class="pill-select-chev">${icon("chevron", 10)}</span>
                  </div>
                </div>
                <div class="composer-foot-right">
                  <button id="btn-steer-queue" type="button" class="btn-ghost btn-xs hidden" title="等当前命令跑完后再读取">排队</button>
                  <button id="btn-steer-interrupt" type="button" class="btn-primary btn-send-circle" title="发送（${submitShortcut}）">${icon("arrowUp", 14)}</button>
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
  const nsModelEl = document.getElementById("ns-model");
  const nsEffortEl = document.getElementById("ns-effort");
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
  const filterRunBtn = document.getElementById("btn-filter-running");
  const sidebarEl = document.getElementById("history-sidebar");
  const backdropEl = document.getElementById("sidebar-backdrop");
  const tabBodyEl = document.getElementById("tab-body");
  const scrollBottomBtn = document.getElementById("btn-scroll-bottom");
  const input = document.getElementById("steer-input");
  const composerModelEl = document.getElementById("composer-model-select");
  const composerEffortEl = document.getElementById("composer-effort-select");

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

  filterRunBtn.addEventListener("click", () => {
    state.sidebarFilter = state.sidebarFilter === "running" ? "all" : "running";
    filterRunBtn.classList.toggle("active", state.sidebarFilter === "running");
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
    if (state.quotaPopoverOpen && !ev.target.closest("#quota-shell")) {
      state.quotaPopoverOpen = false;
      if (state.snapshot) renderAccountQuotaBar(state.snapshot);
    }
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (state.moreMenuOpen) closeMoreMenu(true);
      if (state.quotaPopoverOpen) {
        state.quotaPopoverOpen = false;
        if (state.snapshot) renderAccountQuotaBar(state.snapshot);
      }
      if (state.sidebarDrawerOpen) closeHistoryDrawer();
      if (!drawerEl.classList.contains("hidden")) closeNewSessionDrawer(false);
    }
  });

  const refreshQuotaNow = async () => {
    if (state.quotaRefreshing) return;
    state.quotaRefreshing = true;
    if (state.snapshot) renderAccountQuotaBar(state.snapshot);
    try {
      const actionEpoch = state.selectionEpoch;
      const target = getActionTarget(state);
      const res = await host.callTool("codex_ui_action", {
        action: "refresh_quota",
        threadId: target.threadId || undefined,
      });
      if (res?.isError) {
        setToast(res.content?.[0]?.text || "额度检测失败", "err");
        return;
      }
      const snap = res?.structuredContent?.snapshot;
      if (snap) {
        applySnapshot(snap, {
          epoch: actionEpoch,
          requestedThreadId: target.threadId || undefined,
        });
      }
      const q = res?.structuredContent?.actionResult?.result?.accountQuota || snap?.accountQuota;
      setToast(q ? "余额与额度已刷新" : "当前账号暂未返回余额/额度数据", q ? "ok" : "warn");
    } catch (err) {
      setToast(`额度刷新失败: ${err?.message || err}`, "err");
    } finally {
      state.quotaRefreshing = false;
      if (state.snapshot) renderAccountQuotaBar(state.snapshot);
    }
  };

  document.getElementById("quota-shell").addEventListener("click", (ev) => {
    if (ev.target.closest("[data-refresh-quota]")) {
      ev.stopPropagation();
      refreshQuotaNow();
      return;
    }
    if (ev.target.closest("[data-toggle-quota]")) {
      ev.stopPropagation();
      state.quotaPopoverOpen = !state.quotaPopoverOpen;
      if (state.snapshot) renderAccountQuotaBar(state.snapshot);
    }
  });

  const parseCsvList = (val) =>
    String(val || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  document.getElementById("btn-toggle-attach").addEventListener("click", () => {
    attachBarEl.classList.toggle("hidden");
    if (!attachBarEl.classList.contains("hidden")) attachMentionsEl.focus();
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
    if (!nsCwdEl.value.trim() && defaultCwd) nsCwdEl.value = defaultCwd;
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

  const applyModelEffortChange = async (nextModel, nextEffort) => {
    state.draftModel = nextModel || null;
    state.draftEffort = nextEffort || null;
    const eff = getEffectiveModelAndEffort(state.snapshot);
    state.draftModel = eff.model || null;
    state.draftEffort = eff.effort || null;
    renderModelAndEffortControls(state.snapshot);

    const target = getActionTarget(state);
    if (target.ready && target.threadId) {
      await runUiAction(
        {
          action: "set_model_config",
          threadId: target.threadId,
          model: eff.model || undefined,
          effort: eff.effort || undefined,
        },
        () => {
          const mName = eff.modelEntry?.displayName || eff.model || "默认模型";
          const eLabel = EFFORT_LABELS[eff.effort] || eff.effort || "默认";
          setToast(`已切换 ${mName} · 思考 ${eLabel}`, "ok");
        },
      );
    } else {
      const mName = eff.modelEntry?.displayName || eff.model || "默认模型";
      const eLabel = EFFORT_LABELS[eff.effort] || eff.effort || "默认";
      setToast(`已预设 ${mName} · 思考 ${eLabel}`, "ok");
    }
  };

  composerModelEl.addEventListener("change", () => {
    applyModelEffortChange(composerModelEl.value, state.draftEffort || composerEffortEl.value);
  });
  composerEffortEl.addEventListener("change", () => {
    applyModelEffortChange(state.draftModel || composerModelEl.value, composerEffortEl.value);
  });

  nsModelEl.addEventListener("change", () => {
    const models = state.snapshot?.modelCatalog?.models || [];
    const entry = models.find((m) => m.id === nsModelEl.value);
    const efforts = entry?.supportedEfforts?.length
      ? entry.supportedEfforts
      : ["low", "medium", "high", "xhigh", "max"];
    const prev = nsEffortEl.value;
    nsEffortEl.innerHTML = efforts
      .map((e) => `<option value="${esc(e)}">${esc(EFFORT_LABELS[e] ? `${EFFORT_LABELS[e]} (${e})` : e)}</option>`)
      .join("");
    nsEffortEl.value = efforts.includes(prev) ? prev : entry?.defaultEffort || efforts[0] || "";
  });

  const submitNewSession = async () => {
    const cwd =
      nsCwdEl.value.trim() ||
      state.snapshot?.selected?.worktree?.repoRoot ||
      state.snapshot?.selected?.cwd ||
      state.snapshot?.workspaceDefaults?.defaultCwd ||
      "";
    const prompt = nsPromptEl.value.trim();
    const worktree = Boolean(nsWorktreeEl.checked);
    const chosenModel = nsModelEl.value || state.draftModel || undefined;
    const chosenEffort = nsEffortEl.value || state.draftEffort || undefined;
    await runUiAction(
      {
        action: "create_session",
        cwd: cwd || undefined,
        name: nsNameEl.value.trim() || undefined,
        model: chosenModel,
        effort: chosenEffort,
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
        state.draftModel = chosenModel || null;
        state.draftEffort = chosenEffort || null;
        closeNewSessionDrawer(true);
        state.activeTab = "live";
        state.lastTabRenderKey = "";
        setToast(worktree ? "已在 Worktree 创建会话" : "已创建会话", "ok");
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
    if (!nextId) return;
    closeMoreMenu(false);
    closeHistoryDrawer();
    const switched = beginThreadSwitch(state, nextId);
    if (!switched) {
      // Allow re-clicking a thread whose switch was in-flight or stale to force a fresh fetch
      if (state.switching || state.displayedThreadId !== nextId) {
        state.selectionEpoch += 1;
        state.switching = true;
      } else {
        return;
      }
    }
    state.draftModel = null;
    state.draftEffort = null;
    state.activeDiffComment = null;
    state.diffCommentDraft = "";
    state.lastTabRenderKey = "";
    tabBodyEl.scrollTop = 0;
    renderAll();
    pollOnce(false, { force: true, isSwitch: true });
  };

  document.getElementById("tabs-bar").addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-tab]");
    if (!btn) return;
    state.activeTab = btn.dataset.tab;
    state.lastTabRenderKey = "";
    renderAll();
    if (
      state.activeTab === "workbench" &&
      state.snapshot?.selected &&
      !state.snapshot.selected.diff &&
      state.snapshot.selected.diffHash
    ) {
      pollOnce(false, { force: true });
    }
  });

  const autoResizeInput = () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(132, Math.max(24, input.scrollHeight))}px`;
  };

  const forkThread = async (threadId, message = "", afterSend = null, mentions = undefined) => {
    const eff = getEffectiveModelAndEffort(state.snapshot);
    await runUiAction(
      {
        action: "fork",
        mentions,
        threadId,
        model: eff.model || undefined,
        effort: eff.effort || undefined,
        message: message || undefined,
      },
      () => {
        if (!afterSend && message && input.value.trim() === message) {
          input.value = "";
          autoResizeInput();
        }
        state.activeTab = "live";
        state.lastTabRenderKey = "";
        renderAll();
        setToast(message ? "已 Fork 并发送" : "已 Fork 接管", "ok");
      },
      { redirectToReturnedThread: true, onDelivered: afterSend },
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
      setToast("请输入指令", "err");
      return;
    }
    if (state.snapshot?.selected?.writerLocked) {
      await forkThread(target.threadId, message);
      return;
    }
    const mentions = parseCsvList(attachMentionsEl.value);
    const images = parseCsvList(attachImagesEl.value);
    const eff = getEffectiveModelAndEffort(state.snapshot);
    await runUiAction(
      {
        action: "steer",
        threadId: target.threadId,
        turnId: target.turnId || undefined,
        message,
        model: eff.model || undefined,
        effort: eff.effort || undefined,
        mentions: mentions.length ? mentions : undefined,
        images: images.length ? images : undefined,
        strategy,
      },
      () => {
        input.value = "";
        autoResizeInput();
        attachMentionsEl.value = "";
        attachImagesEl.value = "";
        setToast(strategy === "queue" ? "已排队" : "已发送", "ok");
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
        pollOnce(true, { force: true, refreshMeta: true });
      } else if (cmd === "open_harness") {
        state.activeTab = "harness";
        state.lastTabRenderKey = "";
        renderAll();
      } else if (cmd === "back_live") {
        state.activeTab = "live";
        state.lastTabRenderKey = "";
        renderAll();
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
      await runUiAction({ action: "interrupt", threadId, turnId }, res =>
        setToast(res.result.stoppedConfirmed ? "已停止" : "已请求停止，尚未确认", res.result.stoppedConfirmed ? "ok" : "warn"),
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
        setToast(res?.result?.filesRestored?.restored ? "已回滚对话与文件" : "已回滚本轮", "ok");
      });
    } else if (action === "handoff") {
      await runUiAction(
        { action: "handoff", threadId, restoreFiles: true },
        () => {
          state.activeTab = "live";
          state.lastTabRenderKey = "";
          setToast("已切换到干净新线程", "ok");
        },
        { redirectToReturnedThread: true },
      );
    } else if (action === "worktree_merge") {
      await runUiAction({ action: "worktree_merge", threadId, cleanup: true }, () =>
        setToast("Worktree 已合并", "ok"),
      );
    } else if (action === "worktree_remove") {
      await runUiAction({ action: "worktree_remove", threadId }, () =>
        setToast("Worktree 已清理", "ok"),
      );
    }
  };

  document.getElementById("topbar-actions-slot").addEventListener("click", handleActionClick);
  document.getElementById("more-menu-slot").addEventListener("click", handleActionClick);
  document.getElementById("notice-slot").addEventListener("click", handleActionClick);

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
          setToast(decision === "decline" ? "已退回修改" : "已批复方案", "ok");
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
        setToast("已回复", "ok");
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

  const getThreadDiffComments = (tid) => {
    if (!tid) return [];
    return state.diffCommentsByThread.get(tid) || [];
  };

  const focusDiffCommentInput = () => {
    const ta = document.getElementById("diff-comment-input");
    if (ta) {
      ta.focus({ preventScroll: true });
      ta.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  };

  const buildRangeAnchorFromTable = (tableEl, sectionIndex, file, rawStartIdx, rawEndIdx) => {
    const startRowIdx = Math.min(rawStartIdx, rawEndIdx);
    const endRowIdx = Math.max(rawStartIdx, rawEndIdx);
    const selectedRows = [];
    if (tableEl) {
      for (const tr of tableEl.querySelectorAll("tr[data-diff-row]")) {
        const idx = Number(tr.dataset.diffRow);
        if (idx >= startRowIdx && idx <= endRowIdx) {
          selectedRows.push({
            rowIdx: idx,
            hunk: tr.dataset.hunk,
            line: Number(tr.dataset.line || 0),
            oldLine: Number(tr.dataset.oldLine || 0),
            newLine: Number(tr.dataset.newLine || 0),
            side: tr.dataset.side || "ctx",
            sign: tr.dataset.sign || "",
            code: tr.dataset.code || "",
          });
        }
      }
    }
    selectedRows.sort((a, b) => a.rowIdx - b.rowIdx);
    const rowCount = selectedRows.length || endRowIdx - startRowIdx + 1;
    const allDel = selectedRows.length > 0 && selectedRows.every((r) => r.side === "del");
    const newRows = selectedRows.filter((r) => r.newLine > 0);
    let startLine = 0;
    let endLine = 0;
    let side = "ctx";
    if (allDel) {
      startLine = selectedRows[0].oldLine || selectedRows[0].line;
      endLine = selectedRows[selectedRows.length - 1].oldLine || selectedRows[selectedRows.length - 1].line;
      side = "del";
    } else if (newRows.length > 0) {
      startLine = newRows[0].newLine;
      endLine = newRows[newRows.length - 1].newLine;
      if (selectedRows.length === 1) {
        side = selectedRows[0].side;
      } else if (selectedRows.every((r) => r.side === "add")) {
        side = "add";
      } else {
        side = "range";
      }
    } else if (selectedRows.length > 0) {
      startLine = selectedRows[0].line;
      endLine = selectedRows[selectedRows.length - 1].line;
      side = selectedRows.length === 1 ? selectedRows[0].side : "range";
    }
    const segments = [];
    for (const row of selectedRows) {
      const last = segments.at(-1);
      const side = row.side === "del" ? "old" : "new";
      if (last && last.hunk === row.hunk && last.side === side && last.endLine + 1 === row.line) last.endLine = row.line;
      else segments.push({ hunk: row.hunk, side, startLine: row.line, endLine: row.line });
    }
    const code = selectedRows
      .map((r) => (r.sign ? `${r.sign} ${r.code}` : r.code))
      .join("\n");
    return {
      sectionIndex,
      diffHash: state.snapshot.selected.diffHash,
      anchorRowIdx: rawStartIdx,
      segments,
      file,
      startRowIdx,
      endRowIdx,
      rowCount,
      startLine,
      endLine,
      line: endLine || startLine,
      side,
      code,
    };
  };

  const commitDraftDiffComment = () => {
    const anchor = state.activeDiffComment;
    if (!anchor) return null;
    const sel = state.snapshot.selected;
    if (sel.threadId !== anchor.threadId || sel.diffHash !== anchor.diffHash || splitUnifiedDiffByFile(sel.diff)[anchor.sectionIndex]?.file !== anchor.file) {
      setToast("Diff 已更新，请重新选择评论位置", "err");
      return null;
    }
    const body = String(state.diffCommentDraft || "").trim();
    if (!body) {
      setToast("请先输入评论内容", "err");
      return null;
    }
    const list = [...getThreadDiffComments(anchor.threadId)];
    const entry = {
      id: `cmt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      diffHash: anchor.diffHash,
      mentionPath: resolveFilePath(sel.diffRepoRoot, anchor.file),
      segments: anchor.segments,
      sectionIndex: anchor.sectionIndex,
      file: anchor.file,
      startRowIdx: anchor.startRowIdx,
      endRowIdx: anchor.endRowIdx,
      rowCount: anchor.rowCount,
      startLine: anchor.startLine,
      endLine: anchor.endLine,
      line: anchor.endLine ?? anchor.line,
      side: anchor.side,
      code: anchor.code,
      body,
    };
    list.push(entry);
    state.diffCommentsByThread.set(anchor.threadId, list);
    state.activeDiffComment = null;
    state.diffCommentDraft = "";
    state.lastTabRenderKey = "";
    renderAll();
    return entry;
  };

  let reviewSending = false;
  const submitDiffReview = async (destination, { includeActiveDraft = false } = {}) => {
    const sel = state.snapshot?.selected;
    const tid = sel?.threadId || state.selectedThreadId;
    if (!tid) {
      setToast("请先选择一个会话", "err");
      return;
    }
    if (reviewSending || state.actionBusy) return;
    if (includeActiveDraft && state.diffCommentDraft.trim() && !commitDraftDiffComment()) return;
    const queued = [...getThreadDiffComments(tid)];
    const clearSent = () => {
      acknowledgeDiffComments(state, tid, queued);
      state.lastTabRenderKey = "";
      renderAll();
    };
    if (queued.length === 0) {
      setToast("请先添加至少一条评论", "err");
      return;
    }

    const prompt = formatDiffCommentsPrompt(queued, {
      target: destination,
      threadId: tid,
      threadName: sel?.name || "",
      cwd: sel?.cwd || "",
    });

    if (destination === "antigravity") {
      reviewSending = true;
      try {
        let message;
        if (canSendHostMessage()) {
          await host.sendMessage(prompt);
          message = "已发给 Antigravity";
        } else if (canUpdateHostContext()) {
          await host.updateModelContext(prompt);
          message = "已挂载到 Antigravity 对话上下文";
        } else {
          if (!await copyTextToClipboard(prompt)) throw new Error("复制失败");
          message = "已复制到剪贴板";
        }
        clearSent();
        setToast(message, "ok");
      } catch (err) {
        setToast(err.message, "err");
      } finally {
        reviewSending = false;
      }
      return;
    }

    // destination === "codex"
    const target = getActionTarget(state);
    if (!target.ready || target.threadId !== tid) {
      setToast("当前会话切换中或暂不可操作", "err");
      return;
    }
    const mentionFiles = [...new Set(queued.map((c) => c.mentionPath || c.file).filter(Boolean))];
    if (sel?.writerLocked) {
      await forkThread(tid, prompt, clearSent, mentionFiles);
      return;
    }
    const eff = getEffectiveModelAndEffort(state.snapshot);
    await runUiAction(
      {
        action: "steer",
        threadId: tid,
        turnId: target.turnId || undefined,
        message: prompt,
        mentions: mentionFiles.length ? mentionFiles : undefined,
        model: eff.model || undefined,
        effort: eff.effort || undefined,
        strategy: "interrupt",
      },
      () => {
        state.activeTab = "live";
        state.lastTabRenderKey = "";
        renderAll();
        setToast(`已将 ${queued.length} 条 Diff 评论发给 Codex 修改`, "ok");
      },
      { onDelivered: clearSent },
    );
  };

  tabBodyEl.addEventListener("input", (ev) => {
    if (ev.target?.id === "diff-comment-input") {
      state.diffCommentDraft = ev.target.value;
    }
  });

  tabBodyEl.addEventListener("keydown", (ev) => {
    if (ev.target?.id !== "diff-comment-input") return;
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
      ev.preventDefault();
      commitDraftDiffComment();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      state.activeDiffComment = null;
      state.diffCommentDraft = "";
      state.lastTabRenderKey = "";
      renderAll();
    }
  });

  let diffDrag = null;
  const updateDiffDragHighlight = (drag) => {
    if (!drag?.tableEl) return;
    const lo = Math.min(drag.startRowIdx, drag.endRowIdx);
    const hi = Math.max(drag.startRowIdx, drag.endRowIdx);
    for (const tr of drag.tableEl.querySelectorAll("tr[data-diff-row]")) {
      const idx = Number(tr.dataset.diffRow);
      tr.classList.toggle("is-drag-selecting", idx >= lo && idx <= hi);
    }
  };

  tabBodyEl.addEventListener("mousedown", (ev) => {
    if (ev.button !== 0) return;
    const gutter = ev.target.closest("td[data-diff-gutter='1']");
    if (!gutter) return;
    const tr = gutter.closest("tr[data-diff-row]");
    const tableEl = tr?.closest("table");
    const tid = state.snapshot?.selected?.threadId || state.selectedThreadId;
    if (!tr || !tableEl || !tid) return;
    ev.preventDefault();
    const sec = Number(tr.dataset.diffSec ?? 0);
    const rowIdx = Number(tr.dataset.diffRow ?? 0);
    const file = tr.dataset.file || "";

    const cur = state.activeDiffComment;
    if (
      ev.shiftKey &&
      cur &&
      cur.threadId === tid && cur.file === file && cur.diffHash === state.snapshot.selected.diffHash &&
      Number(cur.sectionIndex) === sec &&
      cur.startRowIdx != null &&
      cur.startRowIdx >= 0
    ) {
      const anchor = buildRangeAnchorFromTable(tableEl, sec, file, cur.anchorRowIdx, rowIdx);
      state.activeDiffComment = { threadId: tid, ...anchor };
      state.lastTabRenderKey = "";
      renderAll();
      focusDiffCommentInput();
      return;
    }

    diffDrag = { tid, sec, file, diffHash: state.snapshot.selected.diffHash, startRowIdx: rowIdx, endRowIdx: rowIdx, tableEl };
    state.diffDragging = true;
    updateDiffDragHighlight(diffDrag);
  });

  tabBodyEl.addEventListener("mouseover", (ev) => {
    if (!diffDrag) return;
    const tr = ev.target.closest("tr[data-diff-row]");
    if (!tr || tr.closest("table") !== diffDrag.tableEl) return;
    const rowIdx = Number(tr.dataset.diffRow ?? 0);
    if (rowIdx !== diffDrag.endRowIdx) {
      diffDrag.endRowIdx = rowIdx;
      updateDiffDragHighlight(diffDrag);
    }
  });

  document.addEventListener("mouseup", () => {
    if (!diffDrag) return;
    const drag = diffDrag;
    diffDrag = null;
    state.diffDragging = false;
    if (drag.tid !== state.snapshot.selected?.threadId || drag.diffHash !== state.snapshot.selected?.diffHash) return;
    const anchor = buildRangeAnchorFromTable(
      drag.tableEl,
      drag.sec,
      drag.file,
      drag.startRowIdx,
      drag.endRowIdx,
    );
    const prev = state.activeDiffComment;
    const sameRange =
      prev &&
      prev.threadId === drag.tid &&
      Number(prev.sectionIndex) === anchor.sectionIndex &&
      prev.startRowIdx === anchor.startRowIdx &&
      prev.endRowIdx === anchor.endRowIdx;
    if (
      sameRange &&
      anchor.startRowIdx === anchor.endRowIdx &&
      !String(state.diffCommentDraft || "").trim()
    ) {
      state.activeDiffComment = null;
      state.diffCommentDraft = "";
      state.lastTabRenderKey = "";
      renderAll();
      return;
    }
    state.activeDiffComment = { threadId: drag.tid, ...anchor };
    if (!sameRange) {
      const sameSec =
        prev &&
        prev.threadId === drag.tid &&
        Number(prev.sectionIndex) === anchor.sectionIndex;
      if (!sameSec) state.diffCommentDraft = "";
    }
    state.lastTabRenderKey = "";
    renderAll();
    focusDiffCommentInput();
  });

  tabBodyEl.addEventListener("click", async (ev) => {
    if (ev.target.closest("button[data-action='interrupt']") || ev.target.closest("button[data-ui-cmd]")) {
      await handleActionClick(ev);
      return;
    }
    const openCmtBtn = ev.target.closest("button[data-diff-comment-open]");
    if (openCmtBtn) {
      ev.stopPropagation();
      const tid = state.snapshot?.selected?.threadId || state.selectedThreadId;
      if (!tid) return;
      const sectionIndex = Number(openCmtBtn.dataset.sectionIndex ?? 0);
      const file = openCmtBtn.dataset.file || "";
      const expandKey = openCmtBtn.dataset.expandKey;
      if (expandKey) state.collapseOverrides.set(expandKey, true);
      state.activeDiffComment = {
        threadId: tid,
        diffHash: state.snapshot.selected.diffHash,
        sectionIndex,
        file,
        startRowIdx: -1,
        endRowIdx: -1,
        rowCount: 0,
        startLine: 0,
        endLine: 0,
        line: 0,
        side: "file",
        code: "",
      };
      state.diffCommentDraft = "";
      state.lastTabRenderKey = "";
      renderAll();
      focusDiffCommentInput();
      return;
    }
    if (ev.target.closest("button[data-diff-comment-cancel]")) {
      ev.stopPropagation();
      state.activeDiffComment = null;
      state.diffCommentDraft = "";
      state.lastTabRenderKey = "";
      renderAll();
      return;
    }
    if (ev.target.closest("button[data-diff-comment-add]")) {
      ev.stopPropagation();
      if (commitDraftDiffComment()) {
        setToast("已加入待发评论列表", "ok");
      }
      return;
    }
    const sendSingleBtn = ev.target.closest("button[data-diff-comment-send]");
    if (sendSingleBtn) {
      ev.stopPropagation();
      await submitDiffReview(sendSingleBtn.dataset.diffCommentSend, {
        includeActiveDraft: true,
      });
      return;
    }
    const delCmtBtn = ev.target.closest("button[data-diff-comment-delete]");
    if (delCmtBtn) {
      ev.stopPropagation();
      const tid = state.snapshot?.selected?.threadId || state.selectedThreadId;
      const delId = delCmtBtn.dataset.diffCommentDelete;
      if (tid && delId) {
        const next = getThreadDiffComments(tid).filter((c) => c.id !== delId);
        if (next.length > 0) state.diffCommentsByThread.set(tid, next);
        else state.diffCommentsByThread.delete(tid);
        state.lastTabRenderKey = "";
        renderAll();
      }
      return;
    }
    if (ev.target.closest("button[data-diff-comments-clear]")) {
      ev.stopPropagation();
      const tid = state.snapshot?.selected?.threadId || state.selectedThreadId;
      if (tid) state.diffCommentsByThread.delete(tid);
      state.activeDiffComment = null;
      state.diffCommentDraft = "";
      state.lastTabRenderKey = "";
      renderAll();
      setToast("已清空待发评论", "");
      return;
    }
    const submitBatchBtn = ev.target.closest("button[data-diff-comments-submit]");
    if (submitBatchBtn) {
      ev.stopPropagation();
      await submitDiffReview(submitBatchBtn.dataset.diffCommentsSubmit, {
        includeActiveDraft: true,
      });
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
        setToast("已打回修复", "ok"),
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
          () => setToast(enabled ? "已启用" : "已停用", "ok"),
        );
      } else if (act === "delete") {
        await runUiAction(
          { action: "harness_delete", lessonId, cwd, threadId },
          () => setToast("已删除", "ok"),
        );
      } else if (act === "sync_agents") {
        await runUiAction(
          { action: "harness_sync_agents", cwd, threadId },
          (res) => setToast(`已同步 ${res?.result?.syncedCount ?? 0} 条规则`, "ok"),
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
      if (snap) applySnapshot(snap, { epoch: actionEpoch, requestedThreadId: args.threadId });
      setToast(
        actionResult.error || "操作未能完成",
        actionResult.code === "WRITER_LOCKED" ? "warn" : "err",
      );
      return;
    }
    if (!actionResult?.ok) throw new Error("操作结果未确认");
    opts.onDelivered?.();
    if (state.selectionEpoch !== actionEpoch || (args.threadId && state.selectedThreadId !== args.threadId)) return;
    if (opts.redirectToReturnedThread && actionResult?.threadId) {
      const redirected = commitThreadRedirect(state, actionResult.threadId, snap, {
        epoch: actionEpoch,
      });
      if (!redirected.accepted) return;
      renderAll();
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
      btnInt.className = "btn-primary btn-send-pill";
      btnInt.innerHTML = `${icon("fork", 12)}<span>Fork 发送</span>`;
      btnInt.title = "保留完整上下文，创建分支并发送";
    } else if (running) {
      btnInt.className = "btn-primary btn-send-pill";
      btnInt.innerHTML = `${icon("bolt", 12)}<span>打断发送</span>`;
      btnInt.title = `立即打断当前命令并发送（${submitShortcut}）`;
    } else {
      btnInt.className = "btn-primary btn-send-circle";
      btnInt.innerHTML = icon("arrowUp", 14);
      btnInt.title = `发送（${submitShortcut}）`;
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
  const switchingTarget =
    state.switching && state.selectedThreadId && sel?.threadId !== state.selectedThreadId
      ? (snap.threads || []).find((t) => t.id === state.selectedThreadId) || {
          id: state.selectedThreadId,
          name: state.selectedThreadId.slice(0, 12),
        }
      : null;
  const selRunning = switchingTarget ? true : isRunningStatus(sel?.turnStatus);
  if (!snap.daemon?.connected) daemonDot.className = "dot dot-danger";
  else if (!switchingTarget && (sel?.pendingRequests?.length > 0 || sel?.writerLocked)) daemonDot.className = "dot dot-warn";
  else if (selRunning) daemonDot.className = "dot dot-pulse";
  else daemonDot.className = "dot dot-live";

  const daemonInfo = snap.daemon?.connected
    ? `${snap.daemon.activeTransport || "daemon"}${snap.daemon.daemonVersion ? ` v${snap.daemon.daemonVersion}` : ""}`
    : snap.daemon?.connectError || "Codex 未连接";
  titleText.textContent = switchingTarget
    ? switchingTarget.name || switchingTarget.id.slice(0, 12)
    : sel
      ? sel.name || sel.threadId.slice(0, 12)
      : "Codex Live";
  titleBtn.title = [
    switchingTarget?.name || sel?.name || sel?.threadId || "Codex Live",
    switchingTarget?.cwd || sel?.cwd || "",
    daemonInfo,
  ]
    .filter(Boolean)
    .join(" · ");

  if (alertPip) alertPip.classList.toggle("hidden", !(snap.counts?.pendingApprovals > 0));

  renderRecentCwdOptions(snap);
  renderModelAndEffortControls(snap);
  renderAccountQuotaBar(snap);
  renderThreadLists(snap);
  renderSelectedThread(snap);
}

function formatQuotaWindowShort(mins) {
  if (!mins) return "额度";
  if (mins >= 10000) return "周额度";
  if (mins >= 1400) return `${Math.round(mins / 1440)}天额度`;
  if (mins >= 60) return `${Math.round(mins / 60)}h额度`;
  return `${mins}m额度`;
}

function formatQuotaWindowLong(mins) {
  if (!mins) return "当前额度窗口";
  if (mins >= 10000) return "7 天额度窗口";
  if (mins >= 1400) return `${Math.round(mins / 1440)} 天额度窗口`;
  if (mins >= 60) return `${Math.round(mins / 60)} 小时额度窗口`;
  return `${mins} 分钟额度窗口`;
}

function formatResetCountdown(resetsAtSec) {
  if (!resetsAtSec) return "";
  const diff = Math.floor(resetsAtSec - Date.now() / 1000);
  if (diff <= 0) return "即将刷新";
  if (diff >= 86400) {
    const d = Math.floor(diff / 86400);
    const h = Math.floor((diff % 86400) / 3600);
    return h > 0 ? `${d}d ${h}h 后刷新` : `${d}d 后刷新`;
  }
  if (diff >= 3600) {
    const h = Math.floor(diff / 3600);
    const m = Math.floor((diff % 3600) / 60);
    return m > 0 ? `${h}h ${m}m 后刷新` : `${h}h 后刷新`;
  }
  return `${Math.max(1, Math.floor(diff / 60))}m 后刷新`;
}

function formatResetExact(resetsAtSec) {
  if (!resetsAtSec) return "";
  const d = new Date(resetsAtSec * 1000);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}/${dd} ${hh}:${mi}`;
}

function formatCreditsBalance(credits) {
  if (!credits) return null;
  if (credits.unlimited) return "无限";
  if (credits.balanceNumber != null) {
    return credits.balanceNumber.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }
  if (credits.balance) return String(credits.balance);
  return credits.hasCredits ? "可用" : "0.00";
}

function renderQuotaWindowDetail(title, win) {
  if (!win) return "";
  const used = Math.max(0, Math.min(100, Number(win.usedPercent) || 0));
  const rem = Math.max(0, 100 - used);
  const level = used >= 90 ? "danger" : used >= 70 ? "warn" : "";
  const countdown = formatResetCountdown(win.resetsAt);
  const exact = formatResetExact(win.resetsAt);
  return `
    <div class="qp-window">
      <div class="qp-window-top">
        <span>${esc(title)}</span>
        <span class="mono" style="color:var(--fg-1);font-weight:600">剩余 ${rem}% <span style="color:var(--fg-3);font-weight:400">(已用 ${used}%)</span></span>
      </div>
      <div class="qp-bar-track"><div class="quota-meter-fill ${level}" style="width:${rem}%"></div></div>
      ${
        countdown || exact
          ? `<div class="qp-window-sub"><span>下次刷新：${esc(exact || "-")}</span><span class="mono">${esc(countdown)}</span></div>`
          : ""
      }
    </div>
  `;
}

function renderAccountQuotaBar(snap) {
  const shell = document.getElementById("quota-shell");
  if (!shell) return;
  const q = snap?.accountQuota || null;
  const spinningCls = state.quotaRefreshing ? "spinning" : "";

  if (!q || q.stale) {
    if (!snap?.daemon?.connected) {
      shell.innerHTML = "";
      return;
    }
    shell.innerHTML = `
      <div class="quota-bar">
        <button type="button" class="quota-trigger" data-refresh-quota="1" title="点击检测当前账号的余额与额度刷新时间">
          <span class="quota-left">
            <span class="dot dot-idle"></span>
            <span>${esc(q?.error || "点击检测余额与额度刷新时间")}</span>
          </span>
        </button>
        <button id="btn-quota-refresh" type="button" class="btn-quota-refresh ${spinningCls}" data-refresh-quota="1" title="检测余额与额度">${icon("refresh", 12)}</button>
      </div>
    `;
    return;
  }

  const primary = q.primary || q.secondary || null;
  const secondary = q.primary && q.secondary ? q.secondary : null;
  const usedPct = primary ? Math.max(0, Math.min(100, Number(primary.usedPercent) || 0)) : 0;
  const remPct = Math.max(0, 100 - usedPct);
  const blocked = !q.ordinaryUsageAllowed || q.spendControlReached;
  const worstUsed = Math.max(usedPct, secondary ? Number(secondary.usedPercent) || 0 : 0);
  const severity = blocked || worstUsed >= 90 ? "danger" : worstUsed >= 70 ? "warn" : "";
  const dotCls = severity === "danger" ? "dot-danger" : severity === "warn" ? "dot-warn" : "dot-live";

  const winLabel = primary ? formatQuotaWindowShort(primary.windowDurationMins) : "额度";
  const resetText = formatResetCountdown(primary?.resetsAt);
  const resetExact = formatResetExact(primary?.resetsAt);
  const balText = formatCreditsBalance(q.credits);

  const secondaryInline = secondary
    ? `<span class="mono" style="color:var(--fg-3)">${esc(formatQuotaWindowShort(secondary.windowDurationMins))} ${secondary.remainingPercent}%</span>`
    : "";

  const fetchedStr = q.fetchedAt
    ? new Date(q.fetchedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
    : "";

  const popoverHtml = state.quotaPopoverOpen
    ? `
      <div id="quota-popover" class="quota-popover" role="dialog" aria-label="余额与额度详情">
        <div class="qp-head">
          <span class="qp-title">
            <span class="dot ${dotCls}"></span>
            <span>余额与额度状态</span>
            ${q.planType ? `<span class="tag">${esc(q.planType.toUpperCase())}</span>` : ""}
          </span>
          <span class="tag ${blocked ? "tag-danger" : "tag-live"}">${blocked ? "已触限额" : "正常可用"}</span>
        </div>
        ${q.primary ? renderQuotaWindowDetail(formatQuotaWindowLong(q.primary.windowDurationMins), q.primary) : ""}
        ${q.secondary ? renderQuotaWindowDetail(formatQuotaWindowLong(q.secondary.windowDurationMins), q.secondary) : ""}
        ${(q.extraLimits || [])
          .map((ex) =>
            renderQuotaWindowDetail(
              `${ex.limitName || ex.limitId} (${formatQuotaWindowShort(ex.primary?.windowDurationMins)})`,
              ex.primary || ex.secondary,
            ),
          )
          .join("")}
        <div class="qp-grid">
          <div class="qp-stat">
            <span class="qp-stat-label">账户余额 (Credits)</span>
            <span class="qp-stat-val">${esc(balText ?? "未启用")}</span>
          </div>
          <div class="qp-stat">
            <span class="qp-stat-label">免费额度重置券</span>
            <span class="qp-stat-val">${q.resetCreditsCount > 0 ? `${q.resetCreditsCount} 张可用` : "0 张"}</span>
          </div>
        </div>
        <div class="qp-foot">
          <span>上次检测 ${esc(fetchedStr || "-")}</span>
          <button type="button" class="btn-outline btn-xs ${spinningCls}" data-refresh-quota="1">${icon("refresh", 11)}<span>立即刷新</span></button>
        </div>
      </div>
    `
    : "";

  const tip = [
    q.planType ? `Plan: ${q.planType.toUpperCase()}` : "",
    primary ? `${winLabel} 剩余 ${remPct}%（已用 ${usedPct}%）` : "",
    resetExact ? `刷新时间: ${resetExact} (${resetText})` : "",
    balText ? `余额: ${balText}` : "",
    "点击查看详情",
  ]
    .filter(Boolean)
    .join(" · ");

  shell.innerHTML = `
    ${popoverHtml}
    <div class="quota-bar ${severity}">
      <button type="button" class="quota-trigger" data-toggle-quota="1" title="${esc(tip)}">
        <span class="quota-left">
          <span class="dot ${dotCls}"></span>
          <span class="quota-pct mono">${esc(winLabel)} ${primary ? remPct + "%" : "未知"}</span>
          <span class="quota-meter" aria-hidden="true"><span class="quota-meter-fill ${severity}" style="width:${primary ? remPct : 0}%"></span></span>
          ${secondaryInline}
          ${resetText ? `<span class="quota-reset">${icon("clock", 11)}<span class="mono">${esc(resetText)}</span></span>` : ""}
        </span>
        <span class="quota-right">
          ${
            blocked
              ? `<span class="tag tag-danger">已触限额</span>`
              : balText != null
                ? `<span class="quota-balance"><span class="quota-balance-label">余额</span>${esc(balText)}</span>`
                : ""
          }
        </span>
      </button>
      <button id="btn-quota-refresh" type="button" class="btn-quota-refresh ${spinningCls}" data-refresh-quota="1" title="立即刷新余额与额度">${icon("refresh", 12)}</button>
    </div>
  `;
}

let lastModelSelectKey = "";
let lastEffortSelectKey = "";
function renderModelAndEffortControls(snap) {
  const cModel = document.getElementById("composer-model-select");
  const cEffort = document.getElementById("composer-effort-select");
  const nsModel = document.getElementById("ns-model");
  const nsEffort = document.getElementById("ns-effort");
  if (!cModel || !cEffort) return;

  const eff = getEffectiveModelAndEffort(snap);
  const modelList = [...eff.models];
  if (eff.model && !modelList.some((m) => m.id === eff.model)) {
    modelList.unshift({
      id: eff.model,
      displayName: eff.model,
      supportedEfforts: eff.supportedEfforts,
    });
  }

  const mKey = `${modelList.map((m) => `${m.id}:${m.displayName}`).join("|")}::${eff.model}`;
  if (mKey !== lastModelSelectKey && document.activeElement !== cModel) {
    lastModelSelectKey = mKey;
    const optsHtml =
      modelList.length > 0
        ? modelList
            .map((m) => `<option value="${esc(m.id)}">${esc(m.displayName)}</option>`)
            .join("")
        : `<option value="">默认模型</option>`;
    cModel.innerHTML = optsHtml;
    if (eff.model) cModel.value = eff.model;
    if (nsModel && document.activeElement !== nsModel) {
      nsModel.innerHTML = optsHtml;
      if (eff.model) nsModel.value = eff.model;
    }
  }

  const eKey = `${eff.supportedEfforts.join("|")}::${eff.effort}`;
  if (eKey !== lastEffortSelectKey && document.activeElement !== cEffort) {
    lastEffortSelectKey = eKey;
    cEffort.innerHTML = eff.supportedEfforts
      .map((e) => `<option value="${esc(e)}">${esc(formatEffortLabel(e))}</option>`)
      .join("");
    if (eff.effort) cEffort.value = eff.effort;
    if (nsEffort && document.activeElement !== nsEffort) {
      nsEffort.innerHTML = eff.supportedEfforts
        .map(
          (e) =>
            `<option value="${esc(e)}">${esc(EFFORT_LABELS[e] ? `${EFFORT_LABELS[e]} (${e})` : e)}</option>`,
        )
        .join("");
      if (eff.effort) nsEffort.value = eff.effort;
    }
  }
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

  const listEl = document.getElementById("thread-list");
  if (!listEl) return;

  if (threads.length === 0) {
    listEl.innerHTML = `<div class="empty-state" style="padding:28px 12px"><div>暂无会话</div></div>`;
    return;
  }
  if (groups.length === 0) {
    listEl.innerHTML = `<div class="empty-state" style="padding:28px 12px"><div>没有匹配的会话</div></div>`;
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
              return `
                <button type="button" class="thread-item ${active} ${forkCls}" data-thread-id="${esc(t.id)}" title="${esc(title)}">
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

/**
 * Collect prioritized contextual notices: only the #1 highest-priority strip is shown
 * above the canvas; any lower-priority notices are tucked into the `···` menu.
 */
function buildPrioritizedNotices(sel, { boundAttrs, disabledAttr, forkBtnText }) {
  if (!sel) return { primaryHtml: "", tuckedMenuItems: [] };
  const running = isRunningStatus(sel.turnStatus);
  const list = [];

  if (sel.writerLocked) {
    list.push({
      strip: `
        <div class="whisper-strip warn">
          <div class="whisper-strip-copy">${icon("lock", 13)}<span>Desktop 占用写锁，建议 Fork 继续</span></div>
          <div class="whisper-strip-actions">
            <button type="button" class="btn-primary btn-xs" data-action="fork" ${boundAttrs} ${disabledAttr}><span data-fork-text="1">${esc(forkBtnText)}</span></button>
            <button type="button" class="btn-ghost btn-xs" data-action="attach" ${boundAttrs} ${disabledAttr}>重试</button>
          </div>
        </div>
      `,
      menuItem: `<button type="button" class="menu-item warn" data-action="fork" ${boundAttrs} ${disabledAttr}>${icon("fork", 13)}<span>Fork 解除桌面写锁</span></button>`,
    });
  }
  const ctxUsage = sel.contextUsage;
  const ctxPct = ctxUsage?.fillPercent;
  const ctxTokens = ctxUsage?.lastTotalTokens;
  const compactPctThreshold = sel.autoCompactPercent ?? 70;
  const compactTokensThreshold = sel.autoCompactMaxTokens ?? 180000;
  const hitCtxPct =
    ctxPct != null && compactPctThreshold > 0 && ctxPct >= compactPctThreshold;
  const hitCtxTokens =
    ctxTokens != null &&
    compactTokensThreshold > 0 &&
    ctxTokens >= compactTokensThreshold;
  if (
    sel.source === "supervised" &&
    !ctxUsage?.staleAfterCompaction &&
    (hitCtxPct || hitCtxTokens)
  ) {
    const ctxSummary =
      hitCtxTokens && !hitCtxPct
        ? `${Math.round(ctxTokens / 1000)}K tokens`
        : ctxPct != null
          ? `${ctxPct}%${ctxTokens != null ? ` (${Math.round(ctxTokens / 1000)}K)` : ""}`
          : `${Math.round(ctxTokens / 1000)}K tokens`;
    list.push({
      strip: `
        <div class="whisper-strip warn">
          <div class="whisper-strip-copy">${icon("compress", 13)}<span>上下文已达 ${esc(ctxSummary)}，建议原地压缩</span></div>
          <div class="whisper-strip-actions">
            <button type="button" class="btn-warn btn-xs" data-action="compact" ${boundAttrs} ${disabledAttr}>立即压缩</button>
          </div>
        </div>
      `,
      menuItem: `<button type="button" class="menu-item warn" data-action="compact" ${boundAttrs} ${disabledAttr}>${icon("compress", 13)}<span>上下文高压 (${esc(ctxSummary)}) · 压缩</span></button>`,
    });
  }
  if (sel.suggestRotate && sel.source === "supervised" && !running) {
    list.push({
      strip: `
        <div class="whisper-strip info">
          <div class="whisper-strip-copy">${icon("refresh", 13)}<span>已压缩 ${sel.compactionCount || 0} 次，建议里程碑后归档换新线程</span></div>
        </div>
      `,
      menuItem: `<button type="button" class="menu-item" data-action="detach" ${boundAttrs} ${disabledAttr}>${icon("refresh", 13)}<span>已压缩 ${sel.compactionCount || 0} 次 · 结束本线程</span></button>`,
    });
  }
  if (sel.suggestHandoff && sel.source === "supervised" && !running) {
    list.push({
      strip: `
        <div class="whisper-strip warn">
          <div class="whisper-strip-copy">${icon("handoff", 13)}<span>已触发 ${sel.failureSignalCount} 次纠偏/异常，可一键干净接力</span></div>
          <div class="whisper-strip-actions">
            <button type="button" class="btn-primary btn-xs" data-action="handoff" ${boundAttrs} ${disabledAttr}>干净接力</button>
          </div>
        </div>
      `,
      menuItem: `<button type="button" class="menu-item warn" data-action="handoff" ${boundAttrs} ${disabledAttr}>${icon("handoff", 13)}<span>建议干净换人接力</span></button>`,
    });
  }
  if (sel.worktree && !sel.worktree.cleanedUp) {
    list.push({
      strip: `
        <div class="whisper-strip info">
          <div class="whisper-strip-copy">${icon("branch", 13)}<span>Worktree <span class="mono">${esc(sel.worktree.branch)}</span></span></div>
          <div class="whisper-strip-actions">
            <button type="button" class="btn-success btn-xs" data-action="worktree_merge" ${running ? "disabled" : ""} ${boundAttrs} ${disabledAttr}>合并回主干</button>
            <button type="button" class="btn-ghost btn-xs" data-action="worktree_remove" ${running ? "disabled" : ""} ${boundAttrs} ${disabledAttr}>清理</button>
          </div>
        </div>
      `,
      menuItem: `<button type="button" class="menu-item" data-action="worktree_merge" ${running ? "disabled" : ""} ${boundAttrs} ${disabledAttr}>${icon("merge", 13)}<span>合并 Worktree (${esc(sel.worktree.branch)})</span></button>`,
    });
  }

  return {
    primaryHtml: list[0]?.strip || "",
    tuckedMenuItems: list.slice(1).map((item) => item.menuItem),
  };
}

function renderSelectedThread(snap) {
  const sel = snap.selected;
  const topbarActions = document.getElementById("topbar-actions-slot");
  const moreMenuSlot = document.getElementById("more-menu-slot");
  const noticeSlot = document.getElementById("notice-slot");
  const pendingSlot = document.getElementById("pending-slot");
  const tabBody = document.getElementById("tab-body");

  const fCount = sel?.diffStats?.files?.length || 0;
  const cCount = sel?.commands?.length || 0;
  const lCount = snap.harness?.lessons?.length || 0;
  const wbTotal = fCount + cCount;

  for (const btn of document.querySelectorAll("#tabs-bar .nav-seg-btn")) {
    const k = btn.dataset.tab;
    if (k === "workbench") {
      btn.innerHTML = wbTotal > 0 ? `变更 <span class="tab-count">${wbTotal}</span>` : "变更";
    } else if (k === "harness") {
      btn.innerHTML = lCount > 0 ? `错题本 <span class="tab-count">${lCount}</span>` : "错题本";
    }
    btn.classList.toggle("active", k === state.activeTab);
  }

  if (state.switching && state.selectedThreadId && sel?.threadId !== state.selectedThreadId) {
    updateComposerState();
    const targetMeta = (snap.threads || []).find((t) => t.id === state.selectedThreadId);
    const targetLabel = targetMeta?.name || state.selectedThreadId.slice(0, 12);
    topbarActions.innerHTML = "";
    noticeSlot.innerHTML = "";
    pendingSlot.innerHTML = "";
    const switchKey = `switching::${state.activeTab}::${state.selectedThreadId}`;
    if (state.lastTabRenderKey !== switchKey) {
      state.lastTabRenderKey = switchKey;
      tabBody.innerHTML = `<div class="canvas-col"><div class="switching-state"><span class="dot dot-pulse"></span><span>正在加载「${esc(targetLabel)}」…</span></div></div>`;
    }
    return;
  }

  if (!sel) {
    updateComposerState();
    topbarActions.innerHTML = "";
    moreMenuSlot.innerHTML = renderMoreMenuPopover(snap, null, true, []);
    noticeSlot.innerHTML = "";
    pendingSlot.innerHTML = "";
    state.lastTabRenderKey = "";
    tabBody.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">${icon("spark", 17)}</div>
        <div>点击左上角打开历史会话，或点击右上角「+」新建会话。</div>
      </div>
    `;
    return;
  }

  const running = isRunningStatus(sel.turnStatus);
  const actionsReady = getActionTarget(state).ready;
  const disabledAttr = actionsReady ? "" : "disabled";
  const boundAttrs = `data-thread-id="${esc(sel.threadId)}" data-turn-id="${esc(sel.turnId || "")}"`;
  const hasDraft = Boolean(document.getElementById("steer-input")?.value?.trim());
  const forkBtnText = hasDraft ? "Fork 并发送" : "Fork 接管";
  updateComposerState();

  // Only show urgent primary action on surface (Stop when running; Fork/Attach when passive)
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
  topbarActions.innerHTML = primaryBtn;

  const { primaryHtml, tuckedMenuItems } = buildPrioritizedNotices(sel, {
    boundAttrs,
    disabledAttr,
    forkBtnText,
  });
  noticeSlot.innerHTML = primaryHtml;
  moreMenuSlot.innerHTML = renderMoreMenuPopover(snap, sel, actionsReady, tuckedMenuItems);

  renderPendingZone(sel, pendingSlot, actionsReady, boundAttrs, disabledAttr);

  const typingDiffComment =
    document.activeElement?.id === "diff-comment-input" &&
    tabBody.contains(document.activeElement) &&
    state.activeDiffComment?.threadId === sel.threadId;

  const nextKey = computeTabRenderKey(sel, snap.harness);
  if (
    state.diffDragging ||
    nextKey === state.lastTabRenderKey ||
    (typingDiffComment && state.lastTabRenderKey !== "")
  ) {
    return;
  }
  state.lastTabRenderKey = nextKey;

  const prevScrollTop = tabBody.scrollTop;
  const nearBottom = tabBody.scrollHeight - tabBody.scrollTop - tabBody.clientHeight < 64;
  const prevDiffScrolls = new Map();
  if (state.activeTab === "workbench") {
    for (const dv of tabBody.querySelectorAll(".diff-view[data-diff-view-key]")) {
      prevDiffScrolls.set(dv.dataset.diffViewKey, {
        top: dv.scrollTop,
        left: dv.scrollLeft,
      });
    }
  }

  hostContextPayloads.clear();
  copyPayloads.clear();

  let inner = "";
  if (state.activeTab === "live") {
    inner = renderLiveTab(sel, boundAttrs, disabledAttr);
  } else if (state.activeTab === "workbench") {
    inner = renderWorkbenchTab(sel);
  } else {
    inner = renderHarnessTab(sel, snap.harness);
  }
  tabBody.innerHTML = `<div class="canvas-col">${inner}</div>`;

  if (prevDiffScrolls.size > 0 && state.activeTab === "workbench") {
    for (const dv of tabBody.querySelectorAll(".diff-view[data-diff-view-key]")) {
      const saved = prevDiffScrolls.get(dv.dataset.diffViewKey);
      if (saved) {
        dv.scrollTop = saved.top;
        dv.scrollLeft = saved.left;
      }
    }
  }

  if (nearBottom && running && state.activeTab === "live") {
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

function renderMoreMenuPopover(snap, sel, actionsReady, tuckedMenuItems = []) {
  const running = isRunningStatus(sel?.turnStatus);
  const idleDisabled = !sel || !actionsReady || running ? "disabled" : "";
  const disabledAttr = !sel || !actionsReady ? "disabled" : "";
  const boundAttrs = sel
    ? `data-thread-id="${esc(sel.threadId)}" data-turn-id="${esc(sel.turnId || "")}"`
    : "";
  const reviewAsk = sel
    ? `请审查 Codex 会话 ${sel.threadId}（${sel.name || "unnamed"}，状态 ${sel.turnStatus}，目录 ${sel.cwd || ""}），给出下一步决策或接管处理。`
    : "";

  const ctxPct = sel?.contextUsage?.fillPercent;
  const diffAdded = sel?.diffStats?.addedLines || 0;
  const diffRemoved = sel?.diffStats?.removedLines || 0;
  const showMorePip = tuckedMenuItems.length > 0 || !state.livePolling;

  const metaParts = [];
  if (sel?.model) metaParts.push(esc(sel.model));
  if (sel?.effort) metaParts.push(esc(sel.effort));
  if (ctxPct != null) metaParts.push(`Ctx ${ctxPct}%`);
  if (diffAdded || diffRemoved) {
    metaParts.push(`<span class="diff-plus">+${diffAdded}</span> <span class="diff-minus">-${diffRemoved}</span>`);
  }
  const metaBlock = sel
    ? `
      <div class="menu-meta-block">
        <div class="menu-meta-primary">${metaParts.join(" · ") || esc(sel.source || "codex")}</div>
        ${sel.cwd ? `<div class="menu-meta-path" title="${esc(sel.cwd)}">${esc(shortCwd(sel.cwd))}</div>` : ""}
      </div>
      <div class="menu-divider"></div>
    `
    : "";

  const tuckedBlock = tuckedMenuItems.length
    ? `${tuckedMenuItems.join("")}<div class="menu-divider"></div>`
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
      ? [`<button type="button" class="menu-item" data-action="attach" ${boundAttrs} ${disabledAttr}>${icon("play", 13)}<span>直接接管实时流</span></button>`]
      : [];

  return `
    <button id="btn-more-menu" type="button" class="btn-icon" data-toggle-more="1" title="更多操作与会话信息" aria-haspopup="menu" aria-expanded="${state.moreMenuOpen ? "true" : "false"}">
      ${icon("dots", 15)}
      ${showMorePip ? `<span class="icon-pip"></span>` : ""}
    </button>
    <div id="more-actions-menu" class="more-menu ${state.moreMenuOpen ? "" : "hidden"}" role="menu">
      ${metaBlock}
      ${tuckedBlock}
      <button type="button" class="menu-item" data-ui-cmd="refresh">${icon("refresh", 13)}<span>立即刷新</span></button>
      <button type="button" class="menu-item" data-ui-cmd="toggle_live">${state.livePolling ? icon("pause", 13) : icon("play", 13)}<span>${state.livePolling ? "暂停实时同步" : "恢复实时同步"}</span><span class="menu-hint">${state.livePolling ? "开" : "关"}</span></button>
      ${threadItems.length ? `<div class="menu-divider"></div>${threadItems.filter(Boolean).join("")}` : ""}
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
          const askArchitectText = `Codex 会话 ${sel.threadId} 触发待处理请求（${req.kind}）：${req.summary}。请帮我决策或回复。`;

          return `
            <div class="pending-card">
              <div class="pending-head">
                <span class="pending-title">${titleIcon}<span>${esc(req.summary || req.kind)}</span></span>
                <span class="tag tag-warn">${esc(isPlanGate ? "待审图" : isAsk ? "待回复" : "待审批")}</span>
              </div>
              <pre class="pending-body">${esc(body)}</pre>
              <input class="pending-input" type="text" data-reply-req="${esc(req.requestId)}" value="${esc(draft)}" placeholder="${isPlanGate ? "可选批注或修改要求…" : isAsk ? "输入回复…" : "可选：审批后附带纠偏说明…"}" />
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
      ? `${harness?.cwd || ""}:${(harness?.lessons || []).map((l) => `${l.id}:${l.enabled}:${l.blockedCount || 0}`).join(",")}:${harness?.roi?.totalBlocked || 0}:${(sel.events || []).length}`
      : "";
  const collapseSig = [...state.collapseOverrides.entries()]
    .filter(([k]) => !k.startsWith("cluster:"))
    .map(([k, v]) => `${k}=${v ? 1 : 0}`)
    .join(",");
  const diffComments = state.diffCommentsByThread.get(sel.threadId) || [];
  const diffCommentsSig = `${diffComments.map((c) => c.id).join(",")}|${
    state.activeDiffComment?.threadId === sel.threadId
      ? `${state.activeDiffComment.sectionIndex ?? ""}:${state.activeDiffComment.file}:${state.activeDiffComment.side}:${state.activeDiffComment.startRowIdx ?? ""}-${state.activeDiffComment.endRowIdx ?? ""}:${state.activeDiffComment.startLine ?? ""}-${state.activeDiffComment.endLine ?? state.activeDiffComment.line ?? ""}`
      : ""
  }`;
  return [
    state.activeTab,
    state.workbenchFilter,
    state.switching ? 1 : 0,
    state.selectedThreadId || "",
    sel.threadId,
    sel.turnStatus,
    sel.activeItem?.itemId || "",
    sel.activeItem?.elapsedSec || 0,
    sel.seq || 0,
    sel.diffHash || "",
    (sel.diff || "").length,
    sel.diffStats?.addedLines || 0,
    sel.diffStats?.removedLines || 0,
    (sel.diffStats?.files || []).join(","),
    diffCommentsSig,
    (sel.streamingAgentMessage || "").length,
    (sel.streamingReasoning || "").length,
    convSig,
    (sel.anomalies || []).length,
    sel.lastReviewReport?.completedAt || 0,
    sel.lastStructuredDelivery?.summary?.length || 0,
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
      ${s.summary ? `<div style="color:var(--fg-1)">${esc(s.summary)}</div>` : ""}
      ${s.blockingBugs?.length ? `<div class="review-section-title">阻塞 Bug (${s.blockingBugs.length})</div><ul class="review-list">${s.blockingBugs.map((b) => `<li><code>${esc(b.file)}${b.line ? `:${b.line}` : ""}</code> — ${esc(b.issue)}</li>`).join("")}</ul>` : ""}
      ${s.missingEdgeCases?.length ? `<div class="review-section-title">漏测边界 (${s.missingEdgeCases.length})</div><ul class="review-list">${s.missingEdgeCases.map((e) => `<li><b>${esc(e.area)}</b>: ${esc(e.detail)}</li>`).join("")}</ul>` : ""}
      ${s.scopeViolations?.length ? `<div class="review-section-title">越界修改 (${s.scopeViolations.length})</div><ul class="review-list">${s.scopeViolations.map((v) => `<li><code>${esc(v.file)}</code>: ${esc(v.reason)}</li>`).join("")}</ul>` : ""}
    `
    : `<div class="md-body">${renderSafeMarkdown(rep.rawText || "")}</div>`;

  return `
    <div class="disclosure ${revOpen ? "open" : ""}">
      <button type="button" class="disclosure-btn" data-acc-key="${esc(revKey)}" data-acc-default="true">
        <span class="acc-left"><span class="chev">${icon("chevron", 11)}</span><span>独立盲审报告</span></span>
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
              <div style="color:var(--fg-1)">${esc(d.summary)}</div>
              ${
                d.changedFiles?.length
                  ? `<div class="file-chips">${d.changedFiles
                      .map((f) => {
                        const abs = resolveFilePath(cwd, f);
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

  // Full scrollable editorial conversation stream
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
            <button type="button" class="turn-copy-btn" data-copy-id="${esc(copyId)}" title="复制">${icon("copy", 11)}<span>复制</span></button>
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

  // Unified quiet single-line "思考与步骤" disclosure (merges plan + reasoning, collapsed by default when idle)
  const reasoning =
    sel.streamingReasoning ||
    sel.reasoningSummaries?.[sel.reasoningSummaries.length - 1]?.text ||
    "";
  const hasPlan = Boolean(sel.plan && (sel.plan.steps?.length || sel.plan.explanation));
  if (hasPlan || reasoning) {
    const tKey = `thought:${tid}`;
    const tDefault = Boolean(sel.streamingReasoning);
    const tOpen = isSectionExpanded(state, tKey, tDefault);
    const stepBadge =
      hasPlan && sel.plan.totalSteps
        ? `${sel.plan.completedSteps}/${sel.plan.totalSteps}`
        : sel.streamingReasoning
          ? "思考中"
          : "";
    const previewText = (sel.plan?.explanation || reasoning || "").replace(/\s+/g, " ").slice(0, 64);
    const stepsHtml = (sel.plan?.steps || [])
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
      <div class="disclosure ${tOpen ? "open" : ""}">
        <button type="button" class="disclosure-btn" data-acc-key="${esc(tKey)}" data-acc-default="${tDefault}">
          <span class="acc-left">
            <span class="chev">${icon("chevron", 11)}</span>
            <span>${hasPlan ? "思考与步骤" : "思考过程"}</span>
            ${!tOpen && previewText ? `<span class="acc-preview">${esc(previewText)}</span>` : ""}
          </span>
          <span class="acc-right mono">${esc(stepBadge)}</span>
        </button>
        ${
          tOpen
            ? `<div class="disclosure-body">
                ${sel.plan?.explanation ? `<div style="font-size:12px;color:var(--fg-2)">${esc(sel.plan.explanation)}</div>` : ""}
                ${stepsHtml ? `<ul class="plan-list">${stepsHtml}</ul>` : ""}
                ${reasoning ? `<div class="reasoning-text">${esc(reasoning)}</div>` : ""}
              </div>`
            : ""
        }
      </div>
    `);
  }

  // On Live tab, surface ONLY failed commands (urgent); passed commands live cleanly in 「变更」
  const failedCmds = (sel.commands || [])
    .filter((c) => c.status !== "inProgress" && c.exitCode !== null && c.exitCode !== 0)
    .slice(-3)
    .reverse();
  if (failedCmds.length > 0) {
    const fKey = `failcmd:${tid}`;
    const fOpen = isSectionExpanded(state, fKey, false);
    blocks.push(`
      <div class="disclosure ${fOpen ? "open" : ""}">
        <button type="button" class="disclosure-btn" data-acc-key="${esc(fKey)}" data-acc-default="false">
          <span class="acc-left">
            <span class="chev">${icon("chevron", 11)}</span>
            <span class="tag tag-danger">终端报错 ${failedCmds.length}</span>
            <span class="acc-preview mono">${esc(cleanCommandSummary(failedCmds[0].command))}</span>
          </span>
          <span class="acc-right mono">exit ${esc(failedCmds[0].exitCode)}</span>
        </button>
        ${
          fOpen
            ? `<div class="disclosure-body"><div class="hairline-list">${failedCmds.map((c, i) => renderCommandRow(c, `livefail:${tid}`, i)).join("")}</div></div>`
            : ""
        }
      </div>
    `);
  }

  // Quiet inline live pulse row while actively running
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

/**
 * Flat 1-layer 「变更」 workbench: single top filter bar + direct lists with whisper eyebrows.
 */
function renderWorkbenchTab(sel) {
  const tid = sel.threadId;
  const cwd = sel.diffRepoRoot || sel.cwd || "";
  const sections = splitUnifiedDiffByFile(sel.diff);
  const fallbackFiles = sel.diffStats?.files || [];
  const fCount = sections.length || fallbackFiles.length;
  const cmds = [...(sel.commands || [])].reverse();
  const cCount = cmds.length;
  const filter = state.workbenchFilter || "all";

  const showDiff = filter === "all" || filter === "diff";
  const showCmds = filter === "all" || filter === "commands";

  const diffKeys = showDiff ? sections.map((s, idx) => `diff:${tid}:${s.file}:${idx}`) : [];
  const cmdKeys = showCmds ? cmds.map((c, i) => `allcmd:${tid}:${c.itemId || i}`) : [];
  const allVisibleKeys = [...diffKeys, ...cmdKeys];
  const anyExpanded = allVisibleKeys.some((k, idx) => {
    const isDiff = idx < diffKeys.length;
    const def = isDiff
      ? sections.length <= 2 || idx === 0
      : (() => {
          const c = cmds[idx - diffKeys.length];
          return c && (c.status === "inProgress" || (c.exitCode !== null && c.exitCode !== 0));
        })();
    return isSectionExpanded(state, k, def);
  });

  const toolbar = `
    <div class="wb-toolbar">
      <div class="seg-pills" role="tablist" aria-label="变更筛选">
        <button type="button" class="seg-pill-btn ${filter === "all" ? "active" : ""}" data-wb-filter="all">全部 <span class="tab-count">${fCount + cCount}</span></button>
        <button type="button" class="seg-pill-btn ${filter === "diff" ? "active" : ""}" data-wb-filter="diff">Diff <span class="tab-count">${fCount}</span></button>
        <button type="button" class="seg-pill-btn ${filter === "commands" ? "active" : ""}" data-wb-filter="commands">终端 <span class="tab-count">${cCount}</span></button>
      </div>
      ${
        allVisibleKeys.length > 0
          ? `<button type="button" class="btn-ghost btn-xs" data-bulk-acc="wb" data-bulk-expand="${anyExpanded ? "false" : "true"}" data-bulk-keys="${esc(allVisibleKeys.join(","))}">${anyExpanded ? "全部折叠" : "全部展开"}</button>`
          : ""
      }
    </div>
  `;

  if (fCount === 0 && cCount === 0) {
    return `${toolbar}<div class="empty-state"><div class="empty-state-icon">${icon("layers", 17)}</div><div>尚无代码变更或终端输出。</div></div>`;
  }

  const parts = [toolbar];
  const threadComments = state.diffCommentsByThread.get(tid) || [];
  const activeAnchor =
    state.activeDiffComment?.threadId === tid ? state.activeDiffComment : null;

  if (threadComments.length > 0) {
    parts.push(`
      <div class="review-batch-bar">
        <span class="review-batch-left">${icon("chat", 13)}<span>已批注 ${threadComments.length} 条 Diff 评论</span></span>
        <div class="review-batch-actions">
          <button type="button" class="btn-ghost btn-xs" data-diff-comments-clear="1">清空</button>
          <button type="button" class="btn-outline btn-xs" data-diff-comments-submit="antigravity">${icon("spark", 11)}<span>发给 Antigravity</span></button>
          <button type="button" class="btn-primary btn-xs" data-diff-comments-submit="codex">${icon("send", 11)}<span>${sel.writerLocked ? "Fork 发给 Codex" : "发给 Codex 修改"}</span></button>
        </div>
      </div>
    `);
  }

  if (showDiff && fCount > 0) {
    if (filter === "all") {
      parts.push(
        `<div class="eyebrow-row"><span>Diff · 点击或拖拽行号可单行/多行评论</span><span class="mono"><span class="diff-plus">+${sel.diffStats?.addedLines || 0}</span> <span class="diff-minus">-${sel.diffStats?.removedLines || 0}</span></span></div>`,
      );
    }
    if (sections.length === 0) {
      parts.push(`
        <div class="file-chips">
          ${fallbackFiles
            .map((f) => {
              const abs = resolveFilePath(cwd, f);
              return `<button type="button" class="file-chip" data-open-file="${esc(abs)}">${esc(f)}</button>`;
            })
            .join("")}
        </div>
      `);
    } else {
      const rows = sections
        .map((sec, idx) => {
          const key = diffKeys[idx];
          const def = sections.length <= 2 || idx === 0;
          const fileComments = threadComments.filter(c => c.file === sec.file && c.diffHash === sel.diffHash && Number(c.sectionIndex) === idx);
          const hasActiveHere = Boolean(
            activeAnchor && activeAnchor.file === sec.file && activeAnchor.diffHash === sel.diffHash &&
              (activeAnchor.sectionIndex != null
                ? Number(activeAnchor.sectionIndex) === idx
                : activeAnchor.file === sec.file),
          );
          const open = isSectionExpanded(state, key, def || hasActiveHere || fileComments.length > 0);
          const abs = resolveFilePath(cwd, sec.file);
          const tableHtml = open
            ? renderGitHubDiffTable(sec.lines, {
                diffHash: sel.diffHash,
                file: sec.file,
                sectionIndex: idx,
                comments: fileComments,
                activeAnchor: hasActiveHere ? activeAnchor : null,
                draftText: hasActiveHere ? state.diffCommentDraft : "",
                locked: Boolean(sel.writerLocked),
              })
            : "";
          const statusTag =
            sec.status === "added"
              ? `<span class="tag tag-live">新增</span>`
              : sec.status === "deleted"
                ? `<span class="tag tag-danger">删除</span>`
                : "";
          const cmtBadge =
            fileComments.length > 0
              ? `<span class="tag tag-run">${fileComments.length} 评论</span>`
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
                    ${statusTag}
                    ${cmtBadge}
                    <span class="diff-file-name" title="${esc(sec.file)}">${esc(sec.file)}</span>
                  </span>
                  <span class="acc-right mono">
                    <span class="diff-plus">+${sec.added}</span>
                    <span class="diff-minus">-${sec.removed}</span>
                    ${renderDiffStatBlocks(sec.added, sec.removed)}
                  </span>
                </button>
                <button type="button" class="btn-ghost btn-xs" data-diff-comment-open="1" data-section-index="${idx}" data-file="${esc(sec.file)}" data-expand-key="${esc(key)}" title="对该文件添加评论">评论</button>
                ${ctxBtn}
                <button type="button" class="btn-ghost btn-xs" data-open-file="${esc(abs)}">打开</button>
              </div>
              ${open ? `<div class="diff-view" data-diff-view-key="${esc(key)}">${tableHtml}</div>` : ""}
            </div>
          `;
        })
        .join("");
      parts.push(`<div class="hairline-list">${rows}</div>`);
    }
  } else if (filter === "diff") {
    parts.push(`<div class="empty-state"><div class="empty-state-icon">${icon("file", 17)}</div><div>尚无代码 Diff。</div></div>`);
  }

  if (showCmds && cCount > 0) {
    if (filter === "all") {
      parts.push(`<div class="eyebrow-row"><span>Terminal</span><span class="mono">${cCount}</span></div>`);
    }
    parts.push(`<div class="hairline-list">${cmds.map((c, i) => renderCommandRow(c, `allcmd:${tid}`, i)).join("")}</div>`);
  } else if (filter === "commands") {
    parts.push(`<div class="empty-state"><div class="empty-state-icon">${icon("terminal", 17)}</div><div>暂无终端执行记录。</div></div>`);
  }

  return parts.join("");
}

function renderHarnessTab(sel, harness) {
  const tid = sel.threadId;
  const lessons = harness?.lessons || [];
  const roi = harness?.roi || {
    totalBlocked: 0,
    enabledLessons: lessons.filter((l) => l.enabled !== false).length,
  };
  const events = [...(sel.events || [])].reverse().slice(0, 30);

  const subHead = `
    <div class="subview-head">
      <div class="subview-title">
        ${icon("shield", 14)}
        <span>错题本与 Watchdog 事件</span>
      </div>
      ${harness?.cwd ? `<button type="button" class="btn-outline btn-xs" data-harness-action="sync_agents">同步 AGENTS.md</button>` : ""}
    </div>
  `;

  const roiBar = `
    <div class="roi-bar">
      <span class="inline-icon">${icon("shield", 13)}<span>已拦截 <b style="color:var(--fg-1)">${esc(roi.totalBlocked || 0)}</b> 次同类错误 · ${roi.enabledLessons || 0} 条规则生效</span></span>
      <span class="mono" style="font-size:11px;color:var(--fg-3)">自动放行 ${sel.autoApprovedCount || 0}</span>
    </div>
  `;

  const lessonsBlock = `
    <div class="eyebrow-row"><span>Harness 规则</span><span class="mono">${lessons.length}</span></div>
    <div class="hairline-list">
      ${
        lessons.length === 0
          ? `<div class="empty-state" style="padding:20px">暂无沉淀规则。</div>`
          : lessons
              .map((l) => {
                const enabled = l.enabled !== false;
                return `
                  <div class="lesson-row" style="opacity:${enabled ? 1 : 0.45}">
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
    </div>
  `;

  const eKey = `events:${tid}`;
  const eOpen = isSectionExpanded(state, eKey, events.length > 0 && events.length <= 8);
  const eventsBlock = `
    <div class="disclosure ${eOpen ? "open" : ""}">
      <button type="button" class="disclosure-btn" data-acc-key="${esc(eKey)}" data-acc-default="${events.length > 0 && events.length <= 8}">
        <span class="acc-left"><span class="chev">${icon("chevron", 11)}</span><span>Watchdog 事件流 (${events.length})</span></span>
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

  return `${subHead}${roiBar}${lessonsBlock}${eventsBlock}`;
}

async function pollOnce(manual = false, { force = false, isSwitch = false, refreshMeta = false } = {}) {
  if (!force && state.inFlightPolls > 0) return;
  if (state.inFlightPolls >= 3) {
    // Coalesce instead of dropping: fire immediately as soon as a slot frees up
    state.pendingPollForce = true;
    return;
  }

  const myEpoch = state.selectionEpoch;
  const requestedThreadId = state.selectedThreadId || undefined;
  const cachedHashForThread =
    !manual &&
    !isSwitch &&
    requestedThreadId &&
    state.cachedDiffThreadId === requestedThreadId
      ? state.cachedDiffHash || undefined
      : undefined;
  const lastSeq =
    !isSwitch && requestedThreadId && state.displayedThreadId === requestedThreadId
      ? state.snapshot?.selected?.seq
      : undefined;

  state.inFlightPolls += 1;
  try {
    const res = await host.callTool("codex_ui_snapshot", {
      threadId: requestedThreadId,
      includeDiff:
        isSwitch ||
        state.activeTab === "workbench" ||
        state.activeTab === "live",
      lastDiffHash: cachedHashForThread,
      lastSeq,
      forceRefresh: Boolean(manual),
      refreshMeta: Boolean(refreshMeta || manual),
    });
    if (res?.structuredContent) {
      const applied = applySnapshot(res.structuredContent, {
        epoch: myEpoch,
        requestedThreadId,
      });
      if (applied && manual) setToast("已刷新", "");
    }
  } catch (err) {
    if ((manual || isSwitch) && myEpoch === state.selectionEpoch) {
      setToast(`刷新失败: ${err?.message || err}`, "err");
    }
  } finally {
    state.inFlightPolls = Math.max(0, state.inFlightPolls - 1);
    if (state.pendingPollForce && state.inFlightPolls < 3) {
      state.pendingPollForce = false;
      pollOnce(false, { force: true, isSwitch: state.switching });
    } else if (state.livePolling && state.inFlightPolls === 0) {
      const selRunning = isRunningStatus(state.snapshot?.selected?.turnStatus);
      const anyRunning = (state.snapshot?.counts?.running || 0) > 0;
      schedulePoll(state.switching ? 200 : selRunning ? 750 : anyRunning ? 1200 : 2500);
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

  if (!state.snapshot) await pollOnce(false);
  else schedulePoll(900);
}

bootstrap().catch((err) => {
  const root = document.getElementById("app");
  if (root) {
    root.innerHTML = `<div class="empty-state" style="color:var(--danger)">初始化失败：${esc(err?.message || err)}</div>`;
  }
});
