import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import {
  cleanCommandSummary,
  esc,
  renderSafeMarkdown,
  splitUnifiedDiffByFile,
} from "./formatters.mjs";
import {
  acceptSnapshot,
  beginThreadSwitch,
  commitThreadRedirect,
  createMonitorUiState,
  getActionTarget,
  isSectionExpanded,
  toggleSectionExpanded,
} from "./snapshot-state.mjs";

const ToggleAuxPaneResponseSchema = z
  .object({ isError: z.boolean().optional() })
  .passthrough();

const state = createMonitorUiState();

const app = new App(
  { name: "Codex Live", version: "0.2.0" },
  {},
);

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

function buildStaticShell() {
  const root = document.getElementById("app");
  root.innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <div class="topbar-left">
          <div class="brand">
            <span id="daemon-dot" class="dot dot-idle"></span>
            <span>Codex Live</span>
          </div>
          <button id="btn-new-session" class="btn-primary btn-new-session" title="在共享守护进程上创建全新受监工 Codex 会话（自带实时流、随时硬打断，绝不撞桌面端锁）">+ 新建会话</button>
          <span id="daemon-pill" class="pill">连接中…</span>
          <span id="counts-pill" class="pill" style="display:none"></span>
        </div>
        <div class="topbar-right">
          <button id="btn-live-toggle" class="btn-ghost" title="暂停/恢复实时刷新">● 实时</button>
          <button id="btn-refresh" class="btn-ghost" title="立即刷新">刷新</button>
        </div>
      </header>

      <section id="new-session-drawer" class="new-session-drawer hidden" aria-label="新建 Codex 会话">
        <div class="ns-header">
          <div class="ns-title">
            <span>新建受监工 Codex 会话</span>
            <span class="ns-sub">共享守护进程 · 自带实时流 / Watchdog / 随时硬打断 · 不撞桌面端锁</span>
          </div>
          <button id="ns-close" type="button" class="btn-ghost btn-xs" title="关闭">✕</button>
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
            <span>🌿 独立 Git Worktree 沙盒</span>
          </label>
          <label class="ns-check" title="启用 submit_plan 同步阻塞闸门：Codex 改第一行代码前必须提交施工图等待批复">
            <input id="ns-plan-gate" type="checkbox" />
            <span>📐 动工前强制审图 (submit_plan)</span>
          </label>
          <label class="ns-check" title="强制最终回复输出标准 JSON 交付单（摘要、改动文件、接口变更、验证命令、风险）">
            <input id="ns-structured" type="checkbox" />
            <span>📦 强类型交付单</span>
          </label>
          <label class="ns-check" title="当上下文使用率 >= 85% 时在回合间隙自动原地压缩并重锚定计划与 Harness">
            <input id="ns-autocompact" type="checkbox" />
            <span>🗜 上下文高压自动压缩 (≥85%)</span>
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
        <select id="compact-thread-select" aria-label="选择 Codex 会话"></select>
      </div>

      <div class="workspace">
        <aside class="sidebar">
          <div class="sidebar-header">
            <span>Codex 会话</span>
            <span id="sidebar-count">0</span>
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
            <button class="tab-btn active" data-tab="live">实时流</button>
            <button class="tab-btn" data-tab="diff">代码 Diff</button>
            <button class="tab-btn" data-tab="commands">终端命令</button>
            <button class="tab-btn" data-tab="harness">事件 &amp; Harness</button>
          </nav>
          <section id="tab-body" class="tab-body"></section>
          <footer class="composer">
            <div id="attach-bar" class="attach-bar hidden">
              <input id="attach-mentions" class="attach-input" type="text" placeholder="@关键文件引用（逗号分隔，如 src/auth.ts, package.json）" autocomplete="off" />
              <input id="attach-images" class="attach-input" type="text" placeholder="🖼 本地截图路径（逗号分隔，如 /tmp/ui-bug.png）" autocomplete="off" />
            </div>
            <div class="composer-row">
              <textarea id="steer-input" placeholder="给当前 Codex 发指令或纠偏（1-3 句：错因 + 下一步）… Cmd/Ctrl+Enter 发送"></textarea>
              <div class="composer-actions">
                <button id="btn-steer-interrupt" class="btn-primary" title="立即打断正在跑的命令并发送">⚡ 打断并发送</button>
                <button id="btn-steer-queue" class="btn-ghost" title="等当前命令跑完后再读取">排队发送</button>
              </div>
            </div>
            <div class="composer-meta-row">
              <div id="toast-bar" class="toast"></div>
              <button id="btn-toggle-attach" type="button" class="btn-ghost btn-xs" title="附带 @文件引用 或 🖼 本地截图 (localImage + mention)">📎 @文件 / 截图</button>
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
            ? "🌿 已在独立 Git Worktree 沙盒创建受监工会话"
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
    const btn = ev.target.closest("button[data-tab]");
    if (!btn) return;
    state.activeTab = btn.dataset.tab;
    state.lastTabRenderKey = "";
    renderAll();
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
            ? "⑂ 已基于完整上下文 Fork 到共享守护进程并发送指令"
            : "⑂ 已基于完整上下文 Fork 到共享守护进程并接管实时流",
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
            ? "⚡ 已打断当前回合并发送新指令"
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

  // Event delegation for dynamic areas
  document.getElementById("thread-list").addEventListener("click", (ev) => {
    const item = ev.target.closest("button[data-thread-id]");
    if (!item) return;
    switchToThread(item.dataset.threadId);
  });

  document.getElementById("thread-header").addEventListener("click", async (ev) => {
    const hostMsgBtn = ev.target.closest("button[data-host-send]");
    if (hostMsgBtn) {
      await sendToHostConversation(hostMsgBtn.dataset.hostSend);
      return;
    }

    const btn = ev.target.closest("button[data-action]");
    if (!btn || btn.disabled) return;
    const target = getActionTarget(state);
    const threadId = btn.dataset.threadId || target.threadId;
    const turnId = btn.dataset.turnId || target.turnId || undefined;
    if (!target.ready || !threadId || threadId !== target.threadId) return;

    const action = btn.dataset.action;
    if (action === "interrupt") {
      await runUiAction({ action: "interrupt", threadId, turnId }, () =>
        setToast("■ 已发送硬打断 (turn/interrupt)", "ok"),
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
        setToast("🗜 已触发原地上下文压缩并重锚定计划与 Harness", "ok"),
      );
    } else if (action === "review") {
      await runUiAction(
        { action: "review", threadId, target: "uncommittedChanges", engine: "structured" },
        () => {
          state.activeTab = "live";
          state.lastTabRenderKey = "";
          setToast("🔍 已在独立只读线程发起盲审，正在实时流式输出", "ok");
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
              ? "⏪ 已原子回滚本轮对话与本地工作区文件"
              : "⏪ 已回滚本轮对话历史",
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
              ? "🔄 已原子回滚工作区并用干净上下文新线程接力重做"
              : "🔄 已用干净上下文新线程接力重做",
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
        setToast("🗜 已原地压缩上下文并重锚定计划与 Harness", "ok"),
      );
    } else if (action === "handoff") {
      await runUiAction(
        { action: "handoff", threadId, restoreFiles: true },
        () => {
          state.activeTab = "live";
          state.lastTabRenderKey = "";
          setToast("🔄 已原子回滚并切换至干净上下文新线程接力", "ok");
        },
        { redirectToReturnedThread: true },
      );
    } else if (action === "worktree_merge") {
      await runUiAction(
        { action: "worktree_merge", threadId, cleanup: true },
        () => setToast("🔀 Worktree 分支已成功合并回主干并清理", "ok"),
      );
    } else if (action === "worktree_remove") {
      await runUiAction(
        { action: "worktree_remove", threadId },
        () => setToast("🗑 已清理 Worktree 沙盒与临时分支", "ok"),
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
      setToast("■ 已立即掐断当前运行命令", "ok"),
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
              ? "↩ 已退回施工图，要求 Codex 修改后重新提交"
              : "✅ 已批复施工图，Codex 开始动工",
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
        setToast("↩ 已将盲审问题一键打回原线程修复", "ok");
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
            setToast(`📄 已同步 ${cnt} 条高置信度规则到仓库 AGENTS.md`, "ok");
          },
        );
      }
    }
  });
}

const hostContextPayloads = new Map();

function registerHostContextPayload(id, label, text) {
  hostContextPayloads.set(id, { label, text });
  return id;
}

function canUpdateHostContext() {
  return Boolean(state.hostCapabilities?.updateModelContext);
}

function canSendHostMessage() {
  return Boolean(state.hostCapabilities?.message);
}

async function attachContextToHost(label, text) {
  if (!canUpdateHostContext()) {
    setToast("当前全屏视图没有绑定的对话上下文", "warn");
    return;
  }
  try {
    await app.updateModelContext({
      content: [{ type: "text", text: String(text || "").slice(0, 12000) }],
    });
    setToast(`📎 已将「${label}」挂载到你下一条对话消息的上下文胶囊`, "ok");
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
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: String(text || "").slice(0, 4000) }],
    });
    setToast("🤖 已唤醒 Antigravity 架构师接管审查", "ok");
  } catch (err) {
    setToast(`发送至主对话失败: ${err?.message || err}`, "err");
  }
}

async function openFileInHost(filePath) {
  if (!filePath) return;
  const uri = filePath.startsWith("file://")
    ? filePath
    : `file://${filePath.startsWith("/") ? "" : "/"}${filePath}`;
  try {
    const res = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      },
      ToggleAuxPaneResponseSchema,
    );
    if (res?.isError) {
      setToast(`无法在侧边栏打开文件: ${filePath}`, "err");
    } else {
      setToast(`已打开 ${shortCwd(filePath)}`, "ok");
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
    const res = await app.callServerTool({
      name: "codex_ui_action",
      arguments: args,
    });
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
  const text = hasDraft ? "⑂ Fork 并发送" : "⑂ Fork 接管";
  for (const btn of document.querySelectorAll("[data-fork-label]")) {
    btn.textContent = text;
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
    btnInt.textContent = isLocked ? "⑂ Fork 并发送" : "⚡ 打断并发送";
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
  btn.textContent = state.livePolling ? "● 实时" : "❚❚ 已暂停";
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

  // Topbar status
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

  const countEl = document.getElementById("sidebar-count");
  if (countEl) countEl.textContent = String(threads.length);

  // Desktop left sidebar list
  const listEl = document.getElementById("thread-list");
  if (listEl) {
    if (threads.length === 0) {
      listEl.innerHTML = `<div class="empty-state">暂无 Codex 会话，点左上角「+ 新建会话」立即开始</div>`;
    } else {
      listEl.innerHTML = threads
        .map((t) => {
          const active = t.id === selectedId ? "active" : "";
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
          if (t.pendingCount > 0) tags.push(`审批 ${t.pendingCount}`);
          else if (running) tags.push("运行中");
          if (t.writerLocked) tags.push("🔒 锁定");
          else if (t.supervised) tags.push("监工");
          else if (t.desktopOwned) tags.push("Desktop");
          return `
            <button class="thread-item ${active}" data-thread-id="${esc(t.id)}">
              <div class="thread-item-title">
                <span class="${dotCls}"></span>
                <span class="label">${esc(title)}</span>
              </div>
              <div class="thread-item-meta">
                <span class="thread-item-cwd">${esc(shortCwd(t.cwd) || t.model || "")}</span>
                <span>${esc(tags.join("·") || fmtRelTime(t.updatedAt))}</span>
              </div>
            </button>
          `;
        })
        .join("");
    }
  }

  // Compact dropdown selector
  const selectEl = document.getElementById("compact-thread-select");
  if (selectEl) {
    selectEl.innerHTML = threads
      .map((t) => {
        const running = isRunningStatus(t.status);
        const prefix = t.writerLocked
          ? "🔒 "
          : t.pendingCount > 0
            ? "⚠ "
            : running
              ? "● "
              : t.supervised
                ? "◎ "
                : "";
        const label = `${prefix}${t.name || t.preview || t.id.slice(0, 10)}${t.cwd ? ` (${shortCwd(t.cwd)})` : ""}`;
        return `<option value="${esc(t.id)}" ${t.id === selectedId ? "selected" : ""}>${esc(label)}</option>`;
      })
      .join("");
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

  // Update tab badges
  const tabBtns = document.querySelectorAll("#tabs-bar .tab-btn");
  for (const btn of tabBtns) {
    const k = btn.dataset.tab;
    btn.classList.toggle("active", k === state.activeTab);
    if (k === "diff") {
      const fCount = sel?.diffStats?.files?.length || 0;
      btn.textContent = fCount > 0 ? `代码 Diff (${fCount})` : "代码 Diff";
    } else if (k === "commands") {
      const cCount = sel?.commands?.length || 0;
      btn.textContent = cCount > 0 ? `终端命令 (${cCount})` : "终端命令";
    } else if (k === "harness") {
      const lCount = snap.harness?.lessons?.length || 0;
      btn.textContent = lCount > 0 ? `事件 & Harness (${lCount})` : "事件 & Harness";
    }
  }

  if (!sel) {
    updateComposerState();
    headerEl.innerHTML = `<div class="thread-title">未选择会话</div>`;
    lockSlot.innerHTML = "";
    utilSlot.innerHTML = "";
    liveSlot.innerHTML = "";
    pendingSlot.innerHTML = "";
    state.lastTabRenderKey = "";
    tabBody.innerHTML = `<div class="empty-state">点左上角「+ 新建会话」在共享守护进程启动新任务，或在左侧选择任一会话，即可实时围观思考流、终端输出和代码 Diff。</div>`;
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
  const boundAttrs = `data-thread-id="${esc(sel.threadId)}" data-turn-id="${esc(sel.turnId || "")}"`;
  const hasComposerDraft = Boolean(
    document.getElementById("steer-input")?.value?.trim(),
  );
  const forkBtnText = hasComposerDraft ? "⑂ Fork 并发送" : "⑂ Fork 接管";
  updateComposerState();

  let primaryActionsHtml = "";
  if (sel.canAttach) {
    if (sel.writerLocked) {
      primaryActionsHtml = `
        <button class="btn-primary" data-action="fork" data-fork-label="1" ${boundAttrs} ${disabledAttr} title="基于当前会话完整上下文在共享守护进程中分叉接管">${esc(forkBtnText)}</button>
      `;
    } else if (sel.desktopOwned) {
      primaryActionsHtml = `
        <button class="btn-primary" data-action="fork" data-fork-label="1" ${boundAttrs} ${disabledAttr} title="基于完整历史分叉到共享守护进程，避免桌面端写锁冲突">${esc(forkBtnText)}</button>
        <button class="btn-ghost" data-action="attach" ${boundAttrs} ${disabledAttr} title="直接尝试接管原会话实时流（若桌面端未锁定）">接管实时流</button>
      `;
    } else {
      primaryActionsHtml = `
        <button class="btn-primary" data-action="attach" ${boundAttrs} ${disabledAttr} title="订阅该会话的实时增量流并启用 Watchdog">接管实时流</button>
      `;
    }
  } else {
    const extraSupervisedBtns = [];
    if (!running) {
      extraSupervisedBtns.push(
        `<button class="btn-ghost btn-xs" data-action="review" ${boundAttrs} ${disabledAttr} title="拉起独立只读 Reviewer 线程进行无偏见盲审">🔍 独立盲审</button>`,
      );
      if (sel.turnId) {
        extraSupervisedBtns.push(
          `<button class="btn-ghost btn-xs" data-action="revert" data-restore-files="${sel.canRevertFiles ? "true" : "false"}" ${boundAttrs} ${disabledAttr} title="${sel.canRevertFiles ? "原子回滚本轮对话与本地工作区文件快照" : "回滚本轮对话历史"}">⏪ 回滚本轮</button>`,
        );
      }
      extraSupervisedBtns.push(
        `<button class="btn-ghost btn-xs" data-action="handoff" ${boundAttrs} ${disabledAttr} title="死胡同干净换人：原子回滚磁盘 + 关闭污染旧线程 + 开干净新线程带避坑指南重做">🔄 换人接力</button>`,
      );
    }
    if (ctxPct != null && ctxPct >= 75 && !running) {
      extraSupervisedBtns.push(
        `<button class="btn-warn btn-xs" data-action="compact" ${boundAttrs} ${disabledAttr} title="原地压缩上下文并重锚定计划与 Harness">🗜 压缩</button>`,
      );
    }
    if (canSendHostMessage()) {
      const reviewAsk = `请审查 Codex 会话 ${sel.threadId}（${sel.name || "unnamed"}，状态 ${sel.turnStatus}，目录 ${sel.cwd || ""}），给出下一步决策或接管处理。`;
      extraSupervisedBtns.push(
        `<button class="btn-ghost btn-xs" data-host-send="${esc(reviewAsk)}" title="唤醒 Antigravity 主对话架构师接管审查">🤖 交架构师</button>`,
      );
    }
    primaryActionsHtml = `
      ${extraSupervisedBtns.join("")}
      <button class="btn-ghost btn-xs" data-action="detach" ${boundAttrs} ${disabledAttr} title="解除监工附着">解除监工</button>
    `;
  }

  headerEl.innerHTML = `
    <div class="thread-header-row">
      <div class="thread-title" title="${esc(sel.name || sel.threadId)}">${esc(sel.name || sel.threadId)}</div>
      <div class="thread-actions">
        ${state.switching ? `<span class="pill pill-warn">切换中…</span>` : ""}
        ${primaryActionsHtml}
        ${
          running && !sel.writerLocked
            ? `<button class="btn-danger" data-action="interrupt" ${boundAttrs} ${disabledAttr} title="立即掐断正在跑的命令与回合">■ 硬打断</button>`
            : ""
        }
      </div>
    </div>
    <div class="thread-badges">
      <span class="${statusPillCls}">${esc(statusText)}</span>
      ${sel.source === "supervised" ? `<span class="pill pill-live">监工 · ${esc(sel.mode || "balanced")}</span>` : `<span class="pill">守护进程旁观</span>`}
      ${sel.writerLocked ? `<span class="pill pill-warn">🔒 桌面端锁定</span>` : sel.desktopOwned ? `<span class="pill">Codex Desktop</span>` : ""}
      ${sel.worktree && !sel.worktree.cleanedUp ? `<span class="pill pill-running" title="${esc(sel.worktree.worktreePath)}">🌿 ${esc(sel.worktree.branch)}</span>` : ""}
      ${sel.requirePlanApproval ? `<span class="pill">📐 审图闸门</span>` : ""}
      ${
        sel.completionGate?.enabled
          ? `<span class="pill ${sel.completionGate.passed ? "pill-live" : sel.completionGate.retriesExhausted ? "pill-danger" : "pill-warn"}" title="${esc(sel.completionGate.verifyCommands.join(" ; "))}">${
              sel.completionGate.passed
                ? "✅ 验货通过"
                : sel.completionGate.retriesExhausted
                  ? "⚠ 验货未过"
                  : `⏳ 验货门禁 (${sel.completionGate.verifyCommands.length})`
            }</span>`
          : ""
      }
      ${sel.structuredDelivery ? `<span class="pill">📦 强类型交付</span>` : ""}
      ${sel.forkedFromId ? `<span class="pill" title="分叉自 ${esc(sel.forkedFromId)}">⑂ Fork</span>` : ""}
      ${sel.compactionCount > 0 ? `<span class="pill">🗜 已压缩 ${sel.compactionCount} 次</span>` : ""}
      ${sel.model ? `<span class="pill">${esc(sel.model)}</span>` : ""}
      ${sel.cwd ? `<span class="pill" title="${esc(sel.cwd)}">${esc(shortCwd(sel.cwd))}</span>` : ""}
      ${diffAdded || diffRemoved ? `<span class="pill">+${diffAdded} / -${diffRemoved}</span>` : ""}
      ${ctxPct != null ? `<span class="pill ${ctxPct >= 85 ? "pill-danger" : ""}">Ctx ${ctxPct}%</span>` : ""}
    </div>
  `;

  // Desktop writer-lock / fork banner
  if (sel.writerLocked) {
    lockSlot.innerHTML = `
      <div class="lock-banner">
        <div class="lock-banner-copy">
          <div class="lock-banner-title">🔒 该会话正被 Codex Desktop 占用写锁</div>
          <div class="lock-banner-desc">无法直接向原会话写入或打断。点右侧即可基于完整上下文在共享守护进程中分叉接管（带实时流与 Watchdog）。</div>
        </div>
        <div class="lock-banner-actions">
          <button id="btn-lock-fork" class="btn-primary" data-action="fork" data-fork-label="1" ${boundAttrs} ${disabledAttr}>${esc(forkBtnText)}</button>
          <button class="btn-ghost" data-action="attach" ${boundAttrs} ${disabledAttr} title="若已在桌面端关闭该会话，可重试直接接管">重试接管</button>
        </div>
      </div>
    `;
  } else if (sel.desktopOwned) {
    lockSlot.innerHTML = `
      <div class="lock-banner info">
        <div class="lock-banner-copy">
          <div class="lock-banner-title">🖥 来自 Codex Desktop 的会话</div>
          <div class="lock-banner-desc">若桌面端当前打开了该会话，直接写入会触发写锁冲突；推荐点「Fork 接管」基于完整上下文在共享守护进程继续。</div>
        </div>
        <div class="lock-banner-actions">
          <button id="btn-lock-fork" class="btn-primary" data-action="fork" data-fork-label="1" ${boundAttrs} ${disabledAttr}>${esc(forkBtnText)}</button>
        </div>
      </div>
    `;
  } else {
    lockSlot.innerHTML = "";
  }

  // Worktree & Context-Pressure utility banners
  const utilBanners = [];
  if (sel.worktree && !sel.worktree.cleanedUp) {
    utilBanners.push(`
      <div class="util-banner">
        <div class="util-banner-text">
          <span>🌿 <b>Worktree 隔离沙盒</b> · 分支 <code>${esc(sel.worktree.branch)}</code></span>
        </div>
        <div class="util-banner-actions">
          <button class="btn-success btn-xs" data-action="worktree_merge" ${boundAttrs} ${disabledAttr} title="提交改动并合并回主分支，随后清理 Worktree">🔀 合并回主干</button>
          <button class="btn-ghost btn-xs" data-action="worktree_remove" ${boundAttrs} ${disabledAttr} title="放弃并移除该隔离 Worktree">🗑 清理</button>
        </div>
      </div>
    `);
  }
  if (ctxPct != null && ctxPct >= 85 && sel.source === "supervised") {
    utilBanners.push(`
      <div class="util-banner warn">
        <div class="util-banner-text">
          <span>⚠️ <b>上下文高压 (${ctxPct}%)</b> · 可原地压缩并重锚定当前计划、allowedPaths 与 Harness 规则</span>
        </div>
        <div class="util-banner-actions">
          <button class="btn-warn btn-xs" data-action="compact" ${boundAttrs} ${disabledAttr}>🗜 立即原地压缩</button>
        </div>
      </div>
    `);
  }
  if (sel.suggestHandoff && sel.source === "supervised" && !running) {
    utilBanners.push(`
      <div class="util-banner warn">
        <div class="util-banner-text">
          <span>🔄 <b>检测到多次纠偏/异常 (${sel.failureSignalCount})</b> · 避免上下文污染降智，建议一键原子回滚并开干净新线程带避坑指南接力</span>
        </div>
        <div class="util-banner-actions">
          <button class="btn-primary btn-xs" data-action="handoff" ${boundAttrs} ${disabledAttr}>🔄 干净换人接力</button>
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
        <button class="btn-danger" data-action="interrupt" ${boundAttrs} ${disabledAttr}>⚡ 掐断</button>
      </div>
    `;
  } else {
    liveSlot.innerHTML = "";
  }

  // Pending approvals / ask_supervisor cards (preserve focus while typing a reply!)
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
            const titleIcon = isPlanGate
              ? "📐 施工图同步阻塞审批（0 文件改动）"
              : isAsk
                ? "🙋 Codex 主动求助"
                : "🛡 审批拦截";
            return `
              <div class="pending-card ${isAsk || isPlanGate ? "ask" : ""}">
                <div class="pending-title">
                  <span>${titleIcon} · ${esc(req.summary)}</span>
                  <span class="pill">${esc(req.requestId)}</span>
                </div>
                ${reasons}
                <div class="pending-code">${esc(body)}</div>
                <div class="pending-controls">
                  <input class="pending-input" data-reply-req="${esc(req.requestId)}" value="${esc(draft)}" placeholder="${isPlanGate ? "可选：修改意见（如：第 2 步复用现有 helper）…" : isAsk ? "输入给 Codex 的答复…" : "可选：附带一句话纠偏说明 (steerAfter)…"}">
                  ${
                    isPlanGate
                      ? `
                        <button class="btn-success" ${boundAttrs} ${disabledAttr} data-respond-req="${esc(req.requestId)}" data-kind="plan_approval" data-decision="accept">✅ 批复动工</button>
                        <button class="btn-danger" ${boundAttrs} ${disabledAttr} data-respond-req="${esc(req.requestId)}" data-kind="plan_approval" data-decision="decline">↩ 退回重拟</button>
                      `
                      : isAsk
                        ? `<button class="btn-primary" ${boundAttrs} ${disabledAttr} data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}">回复 Codex</button>`
                        : `
                          <button class="btn-success" ${boundAttrs} ${disabledAttr} data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}" data-decision="accept">放行</button>
                          <button class="btn-ghost" ${boundAttrs} ${disabledAttr} data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}" data-decision="acceptForSession" title="本会话内同类操作自动放行">本会话放行</button>
                          <button class="btn-danger" ${boundAttrs} ${disabledAttr} data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}" data-decision="decline">拒绝</button>
                          <button class="btn-ghost" ${boundAttrs} ${disabledAttr} data-respond-req="${esc(req.requestId)}" data-kind="${esc(req.kind)}" data-decision="cancel">打断回合</button>
                        `
                  }
                  ${
                    canSendHostMessage()
                      ? `<button class="btn-ghost btn-xs" data-host-send="${esc(escalatePrompt)}" title="让 Antigravity 架构师接管拍板">🤖 架构师接管</button>`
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

  // Incremental / selection-safe rendering for #tab-body:
  // 1. Skip DOM replacement while the user is actively selecting text inside #tab-body (copy-safe!).
  // 2. Skip redundant innerHTML rewrites when the tab render signature hasn't changed.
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

  const prevScrollTop = tabBody.scrollTop;
  const nearBottom =
    tabBody.scrollHeight - tabBody.scrollTop - tabBody.clientHeight < 40;

  if (state.activeTab === "live") {
    tabBody.innerHTML = renderLiveTab(sel);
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
}

function computeTabRenderKey(sel, harness) {
  const cmdsSig = (sel.commands || [])
    .slice(-8)
    .map((c) => `${c.itemId}:${c.status}:${c.exitCode}:${(c.outputTail || "").length}`)
    .join("|");
  const harnessSig =
    state.activeTab === "harness"
      ? `${(harness?.lessons || []).map((l) => `${l.id}:${l.enabled}:${l.blockedCount || 0}`).join(",")}:${harness?.roi?.totalBlocked || 0}:${(sel.events || []).length}`
      : "";
  const collapseSig = [...state.collapseOverrides.entries()]
    .map(([k, v]) => `${k}=${v ? 1 : 0}`)
    .join(",");
  return [
    state.activeTab,
    sel.threadId,
    sel.turnStatus,
    sel.seq || 0,
    sel.diffHash || "",
    (sel.streamingAgentMessage || "").length,
    (sel.streamingReasoning || "").length,
    (sel.agentMessages || []).length,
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
  // Auto-expand ONLY running or failed commands; collapse successful exit-0 commands by default!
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
          return `<div class="inline-card-actions"><button type="button" class="btn-ghost btn-xs" data-ctx-id="${esc(ctxId)}">📎 挂载输出到对话</button></div>`;
        })()
      : "";

  return `
    <div class="cmd-row ${open ? "open" : ""}">
      <button type="button" class="acc-toggle" data-acc-key="${esc(key)}" data-acc-default="${defaultOpen}">
        <span class="acc-left">
          <span class="chev">▸</span>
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
          ? `<div class="review-section-title">🚨 阻塞 Bug (${s.blockingBugs.length})</div><ul class="review-list">${s.blockingBugs
              .map(
                (b) =>
                  `<li><code>${esc(b.file)}${b.line ? `:${b.line}` : ""}</code> — ${esc(b.issue)} <span style="color:var(--fg-2)">(建议：${esc(b.fix)})</span></li>`,
              )
              .join("")}</ul>`
          : ""
      }
      ${
        s.missingEdgeCases?.length
          ? `<div class="review-section-title">🧪 漏测边界 (${s.missingEdgeCases.length})</div><ul class="review-list">${s.missingEdgeCases
              .map((e) => `<li><b>${esc(e.area)}</b>: ${esc(e.detail)}</li>`)
              .join("")}</ul>`
          : ""
      }
      ${
        s.scopeViolations?.length
          ? `<div class="review-section-title">🚧 越界修改 (${s.scopeViolations.length})</div><ul class="review-list">${s.scopeViolations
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
          <span class="chev">▸</span>
          <span>🔍 独立盲审报告</span>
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
                    ? `<button type="button" class="btn-primary btn-xs" data-action="review_reject" data-thread-id="${esc(targetThreadForReject)}">↩ 打回原线程修复</button>`
                    : ""
                }
                ${ctxId ? `<button type="button" class="btn-ghost btn-xs" data-ctx-id="${esc(ctxId)}">📎 挂载报告到对话</button>` : ""}
                ${canSendHostMessage() ? `<button type="button" class="btn-ghost btn-xs" data-host-send="${esc(askArchText)}">🤖 架构师拍板</button>` : ""}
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
          <span class="chev">▸</span>
          <span>📦 结构化交付单 (Typed Delivery)</span>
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
                  ? `<div class="inline-card-actions"><button type="button" class="btn-ghost btn-xs" data-ctx-id="${esc(ctxId)}">📎 挂载交付单到对话</button></div>`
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

  // 1. Turn error or recent Watchdog anomalies (always visible at top)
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
                ${ctxId ? `<button type="button" class="btn-ghost btn-xs" data-ctx-id="${esc(ctxId)}">📎 挂载到对话</button>` : ""}
                ${canSendHostMessage() ? `<button type="button" class="btn-ghost btn-xs" data-host-send="${esc(askText)}">🤖 让架构师接管</button>` : ""}
              </div>`
            : ""
        }
      </div>
    `);
  }

  // 1b. Structured Blind Review Report card (if available)
  if (sel.lastReviewReport) {
    blocks.push(renderBlindReviewCard(sel));
  }

  // 1c. Typed Structured Delivery Contract card (if available)
  if (sel.lastStructuredDelivery) {
    blocks.push(renderStructuredDeliveryCard(sel));
  }

  // 2. Plan card (collapsible; open by default while running or incomplete)
  if (sel.plan) {
    const planKey = `plan:${tid}`;
    const planDefault = isRunningStatus(sel.turnStatus) || sel.plan.completedSteps < sel.plan.totalSteps;
    const planOpen = isSectionExpanded(state, planKey, planDefault);
    const stepsHtml = (sel.plan.steps || [])
      .map((s) => {
        const icon =
          s.status === "completed" ? "✓" : s.status === "inProgress" ? "●" : "○";
        return `<li class="plan-step ${esc(s.status)}"><span>${icon}</span><span>${esc(s.step)}</span></li>`;
      })
      .join("");
    blocks.push(`
      <div class="card ${planOpen ? "open" : ""}">
        <button type="button" class="acc-toggle" data-acc-key="${esc(planKey)}" data-acc-default="${planDefault}">
          <span class="acc-left">
            <span class="chev">▸</span>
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

  // 3. Codex Reply (Markdown + Tables + Clickable File Links; prominent & collapsible)
  const agentMsg =
    sel.streamingAgentMessage ||
    sel.agentMessages?.[sel.agentMessages.length - 1]?.text ||
    "";
  if (agentMsg) {
    const msgKey = `reply:${tid}`;
    const msgOpen = isSectionExpanded(state, msgKey, true);
    const preview = agentMsg.replace(/\s+/g, " ").slice(0, 90);
    blocks.push(`
      <div class="card ${msgOpen ? "open" : ""}">
        <button type="button" class="acc-toggle" data-acc-key="${esc(msgKey)}" data-acc-default="true">
          <span class="acc-left">
            <span class="chev">▸</span>
            <span>Codex 回复</span>
            ${!msgOpen ? `<span class="acc-preview">${esc(preview)}</span>` : ""}
          </span>
          <span class="acc-right">${sel.streamingAgentMessage ? "生成中…" : "最新消息"}</span>
        </button>
        ${
          msgOpen
            ? `<div class="card-body"><div class="md-body">${renderSafeMarkdown(agentMsg)}</div></div>`
            : ""
        }
      </div>
    `);
  }

  // 4. Reasoning summary (collapsed by default once complete; auto-open while streaming)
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
            <span class="chev">▸</span>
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

  // 5. Recent commands grouped into one sleek collapsible card (each exit-0 command collapsed by default!)
  const allCmds = sel.commands || [];
  const recentCmds = allCmds.slice(-6).reverse();
  if (recentCmds.length > 0) {
    const grpKey = `cmdgrp:${tid}`;
    const grpOpen = isSectionExpanded(state, grpKey, true);
    const failCount = allCmds.filter((c) => c.exitCode !== null && c.exitCode !== 0).length;
    const runCount = allCmds.filter((c) => c.status === "inProgress").length;
    const summaryBadge = runCount
      ? `<span class="pill pill-running">运行中 ${runCount}</span>`
      : failCount
        ? `<span class="pill pill-danger">失败 ${failCount}</span>`
        : `<span class="pill pill-live">全部通过</span>`;

    blocks.push(`
      <div class="cmd-group ${grpOpen ? "open" : ""}">
        <button type="button" class="acc-toggle" data-acc-key="${esc(grpKey)}" data-acc-default="true">
          <span class="acc-left">
            <span class="chev">▸</span>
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
    return `<div class="empty-state">会话暂无活动输出，可在下方直接给 Codex 发指令。</div>`;
  }
  return blocks.join("");
}

function renderDiffTab(sel) {
  const tid = sel.threadId;
  const cwd = sel.cwd || "";
  const sections = splitUnifiedDiffByFile(sel.diff);
  const files = sel.diffStats?.files || [];

  if (sections.length === 0) {
    if (files.length === 0) {
      return `<div class="empty-state">当前回合尚无代码 Diff。</div>`;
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
            return `<button type="button" class="btn-ghost btn-xs" data-ctx-id="${esc(ctxId)}" title="挂载该文件 Diff 到你下一条对话上下文">📎 挂载</button>`;
          })()
        : "";

      return `
        <div class="diff-file-card ${open ? "open" : ""}">
          <div class="diff-file-head">
            <button type="button" class="acc-toggle" data-acc-key="${esc(key)}" data-acc-default="${defaultOpen}">
              <span class="acc-left">
                <span class="chev">▸</span>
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
    return `<div class="empty-state">暂无命令执行记录。</div>`;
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
        <span>🛡 已累计为你拦截 <b>${roi.totalBlocked || 0}</b> 次历史同类错误</span>
        <span class="pill">${roi.enabledLessons || 0} 条生效规则</span>
        ${
          (roi.staleLessonIds?.length || 0) > 0
            ? `<span class="pill pill-warn">${roi.staleLessonIds.length} 条长期 0 触发，可归档</span>`
            : ""
        }
      </div>
      ${
        harness?.cwd
          ? `<button type="button" class="btn-ghost btn-xs" data-harness-action="sync_agents" title="将高置信度项目规则同步到仓库 AGENTS.md 受管区块">📄 同步到 AGENTS.md</button>`
          : ""
      }
    </div>
  `;

  const harnessCard = `
    <div class="card ${hOpen ? "open" : ""}">
      <button type="button" class="acc-toggle" data-acc-key="${esc(hKey)}" data-acc-default="true">
        <span class="acc-left">
          <span class="chev">▸</span>
          <span>自学习错题本 Harness 2.0 (${lessons.length})</span>
        </span>
        <span class="acc-right">语义路由 + 命令/路径/Diff 硬拦截</span>
      </button>
      ${
        hOpen
          ? `
            <div style="border-top:1px solid var(--border-2);background:var(--bg-1)">
              ${
                lessons.length === 0
                  ? `<div class="empty-state" style="padding:14px">当前项目与全局尚无记录规则。Codex 犯错并被纠偏后会自动沉淀到这里。</div>`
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
                                ${(l.blockedCount || 0) > 0 ? `<span class="pill pill-live">🛡 拦截 ×${l.blockedCount}</span>` : ""}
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
          <span class="chev">▸</span>
          <span>Watchdog 实时事件流 (${events.length})</span>
        </span>
        <span class="acc-right">自动放行 ${sel.autoApprovedCount || 0} 次</span>
      </button>
      ${
        eOpen
          ? `
            <div style="border-top:1px solid var(--border-2);background:var(--bg-1)">
              ${
                events.length === 0
                  ? `<div class="empty-state" style="padding:14px">暂无本地 Watchdog 事件（接管实时流后记录）。</div>`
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
  if (state.inFlightPolls >= 3) return; // stay safely under MCP's 4 in-flight cap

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
    const res = await app.callServerTool({
      name: "codex_ui_snapshot",
      arguments: {
        threadId: requestedThreadId,
        includeDiff: state.activeTab === "diff" || state.activeTab === "live",
        lastDiffHash: cachedHashForThread,
        lastSeq,
        forceRefresh: manual,
      },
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

function applyHostTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

async function bootstrap() {
  buildStaticShell();

  // Register MCP App handlers BEFORE connect() so no initial notification is missed
  app.ontoolinput = ({ arguments: args }) => {
    if (args?.threadId) {
      beginThreadSwitch(state, args.threadId);
    }
  };

  app.ontoolresult = (result) => {
    if (result?.structuredContent) {
      applySnapshot(result.structuredContent, {
        epoch: state.selectionEpoch,
        requestedThreadId: state.selectedThreadId || undefined,
      });
      schedulePoll(900);
    }
  };

  app.onhostcontextchanged = (ctx) => {
    applyHostTheme(ctx);
  };

  await app.connect();
  state.hostCapabilities = app.getHostCapabilities() || {};
  applyHostTheme(app.getHostContext());

  // Kick off initial live poll if toolresult hasn't populated yet
  if (!state.snapshot) {
    await pollOnce(false);
  } else {
    schedulePoll(900);
  }
}

bootstrap().catch((err) => {
  const root = document.getElementById("app");
  if (root) {
    root.innerHTML = `<div class="empty-state" style="color:#f87171">Codex Live 初始化失败：${esc(err?.message || err)}</div>`;
  }
});
