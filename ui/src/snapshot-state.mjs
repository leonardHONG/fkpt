/**
 * Pure state-transition helpers for the Codex Live MCP App panel.
 * Prevents stale-response races when switching threads and binds all actions
 * strictly to the currently displayed threadId + turnId.
 */

import { portablePath } from "./paths.mjs";

export function createMonitorUiState() {
  return {
    snapshot: null,
    selectedThreadId: null,
    displayedThreadId: null,
    displayedTurnId: null,
    selectionEpoch: 0,
    switching: false,
    activeTab: "live",
    livePolling: true,
    inFlightPolls: 0,
    actionBusy: false,
    toast: { text: "", kind: "" },
    replyDrafts: new Map(),
    diffCommentsByThread: new Map(), // threadId -> [{ id, sectionIndex, file, startRowIdx, endRowIdx, rowCount, startLine, endLine, line, side, code, body }]
    activeDiffComment: null, // { threadId, sectionIndex, file, startRowIdx, endRowIdx, rowCount, startLine, endLine, line, side, code } | null
    diffCommentDraft: "",
    diffDragging: false,
    collapseOverrides: new Map(),
    lastPendingKey: "",
    lastTabRenderKey: "",
    cachedDiffThreadId: null,
    cachedDiffHash: "",
    cachedDiffText: "",
    sidebarFilter: "all", // all | running | supervised | desktop
    sidebarQuery: "",
    sidebarDrawerOpen: false, // slide-out History drawer on narrow viewports
    sidebarCollapsedDesktop: false, // optional hide on wide viewports
    mergeDiffAndCommands: true, // compress Diff + Commands into one unified tab by default
    workbenchFilter: "all", // all | diff | commands (when merged)
    moreMenuOpen: false,
    hostCapabilities: {},
    pollTimer: null,
  };
}

export function acknowledgeDiffComments(state, threadId, sent) {
  const ids = new Set(sent.map(comment => comment.id));
  const remaining = (state.diffCommentsByThread.get(threadId) || []).filter(comment => !ids.has(comment.id));
  if (remaining.length) state.diffCommentsByThread.set(threadId, remaining);
  else state.diffCommentsByThread.delete(threadId);
}

/**
 * Normalize a thread cwd into its project root key so Git Worktree threads
 * (`<repo>/.codex-supervisor/worktrees/<slug>`) cluster directly under `<repo>`.
 */
export function normalizeProjectGroupKey(cwd) {
  if (!cwd) return "__other__";
  let norm = portablePath(cwd).replace(/\/+$/, "");
  const wtIdx = norm.indexOf("/.codex-supervisor/worktrees/");
  if (wtIdx > 0) {
    norm = norm.slice(0, wtIdx);
  }
  return norm || "__other__";
}

function projectDisplayLabel(groupKey, allKeys) {
  if (!groupKey || groupKey === "__other__") return "未归类会话";
  const parts = groupKey.split("/").filter(Boolean);
  const base = parts[parts.length - 1] || groupKey;
  const collides = allKeys.some(
    (k) =>
      k !== groupKey &&
      k !== "__other__" &&
      k.split("/").filter(Boolean).pop() === base,
  );
  if (collides && parts.length >= 2) {
    return parts.slice(-2).join("/");
  }
  return base;
}

/**
 * Filter & cluster threads by normalized project workspace.
 * Worktrees roll up into their parent repository, and forked threads link under
 * their parent when in the same project cluster.
 */
export function clusterThreadsByProject(
  threads = [],
  { filter = "all", query = "" } = {},
) {
  const q = String(query || "").trim().toLowerCase();
  const isRunning = (s) => s === "inProgress" || s === "active";

  const filtered = (threads || []).filter((t) => {
    if (!t?.id) return false;
    if (filter === "running" && !isRunning(t.status) && !(t.pendingCount > 0)) {
      return false;
    }
    if (filter === "supervised" && !t.supervised) {
      return false;
    }
    if (filter === "desktop" && !t.desktopOwned && !t.writerLocked) {
      return false;
    }
    if (q) {
      const hay = `${t.name || ""} ${t.preview || ""} ${t.cwd || ""} ${t.id}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const groupsMap = new Map();
  for (const t of filtered) {
    const key = normalizeProjectGroupKey(t.repoRoot || t.cwd);
    const lookup = /^(?:[a-z]:|\/\/)/i.test(key) ? key.toLowerCase() : key;
    let grp = groupsMap.get(lookup);
    if (!grp) {
      grp = {
        key,
        fullPath: key === "__other__" ? "" : key,
        runningCount: 0,
        pendingCount: 0,
        supervisedCount: 0,
        latestUpdatedAt: 0,
        threads: [],
      };
      groupsMap.set(lookup, grp);
    }
    if (isRunning(t.status)) grp.runningCount += 1;
    grp.pendingCount += t.pendingCount || 0;
    if (t.supervised) grp.supervisedCount += 1;
    grp.latestUpdatedAt = Math.max(grp.latestUpdatedAt, t.updatedAt || 0);
    grp.threads.push(t);
  }

  const allKeys = [...groupsMap.values()].map(group => group.key);
  const groups = [...groupsMap.values()].map((grp) => {
    // Reorder within group so fork children appear neatly beneath their parent if present
    const idSet = new Set(grp.threads.map((t) => t.id));
    const childrenByParent = new Map();
    const roots = [];
    for (const t of grp.threads) {
      if (t.forkedFromId && idSet.has(t.forkedFromId) && t.forkedFromId !== t.id) {
        const list = childrenByParent.get(t.forkedFromId) || [];
        list.push(t);
        childrenByParent.set(t.forkedFromId, list);
      } else {
        roots.push(t);
      }
    }
    const ordered = [];
    const visited = new Set();
    const visit = (t, isForkChild) => {
      if (visited.has(t.id)) return;
      visited.add(t.id);
      ordered.push({ ...t, _isForkChild: isForkChild });
      for (const child of childrenByParent.get(t.id) || []) {
        visit(child, true);
      }
    };
    for (const r of roots) visit(r, false);
    for (const t of grp.threads) visit(t, false);

    return {
      ...grp,
      label: projectDisplayLabel(grp.key, allKeys),
      threads: ordered,
    };
  });

  groups.sort((a, b) => {
    if ((b.pendingCount > 0) !== (a.pendingCount > 0)) {
      return b.pendingCount - a.pendingCount;
    }
    if ((b.runningCount > 0) !== (a.runningCount > 0)) {
      return b.runningCount - a.runningCount;
    }
    if ((b.supervisedCount > 0) !== (a.supervisedCount > 0)) {
      return b.supervisedCount - a.supervisedCount;
    }
    return b.latestUpdatedAt - a.latestUpdatedAt;
  });

  return groups;
}

export function isSectionExpanded(state, key, defaultOpen = false) {
  if (state.collapseOverrides?.has(key)) {
    return state.collapseOverrides.get(key);
  }
  return defaultOpen;
}

export function toggleSectionExpanded(state, key, defaultOpen = false) {
  const next = !isSectionExpanded(state, key, defaultOpen);
  state.collapseOverrides.set(key, next);
  return next;
}

/**
 * Begin switching to `nextThreadId`.
 * Invalidates all in-flight polls from earlier epochs and disables action controls
 * until a snapshot for `nextThreadId` arrives.
 */
export function beginThreadSwitch(state, nextThreadId) {
  if (!nextThreadId || nextThreadId === state.selectedThreadId) {
    return false;
  }
  state.selectionEpoch += 1;
  state.selectedThreadId = nextThreadId;
  state.switching = true;
  state.diffDragging = false;
  state.lastPendingKey = "";
  return true;
}

/**
 * Validate and apply a snapshot response.
 * Drops any late response from an older selection epoch or mismatched thread.
 */
export function acceptSnapshot(
  state,
  snapshot,
  { epoch = undefined, requestedThreadId = undefined } = {},
) {
  if (!snapshot) {
    return { accepted: false, reason: "empty_snapshot" };
  }

  // 1. Discard late responses from a superseded thread selection
  if (epoch !== undefined && epoch !== state.selectionEpoch) {
    return { accepted: false, reason: "stale_epoch" };
  }

  const snapThreadId = snapshot.selected?.threadId || snapshot.selectedThreadId || null;

  if (state.snapshotEpoch === state.selectionEpoch && state.snapshot?.selected?.threadId === snapThreadId &&
      snapshot.selected?.seq < state.snapshot?.selected?.seq) {
    return { accepted: false, reason: "stale_seq" };
  }

  // 2. If we asked for a specific threadId, require the response to match it
  //    (unless that thread no longer exists in the daemon thread list).
  if (requestedThreadId && snapThreadId && snapThreadId !== requestedThreadId) {
    const requestedStillExists = Array.isArray(snapshot.threads)
      ? snapshot.threads.some((t) => t.id === requestedThreadId)
      : true;
    if (requestedStillExists || state.switching) {
      return { accepted: false, reason: "mismatched_requested_thread" };
    }
  }

  // 3. Guard against any snapshot whose selected thread disagrees with current selection
  if (state.selectedThreadId && snapThreadId && snapThreadId !== state.selectedThreadId) {
    const selectedStillExists = Array.isArray(snapshot.threads)
      ? snapshot.threads.some((t) => t.id === state.selectedThreadId)
      : true;
    if (state.switching || selectedStillExists) {
      return { accepted: false, reason: "stale_thread_snapshot" };
    }
    // Selected thread was deleted/archived; fall back cleanly to daemon's selection
    state.selectedThreadId = snapThreadId;
  }

  // P1-12: Rehydrate cached diff text safely — NEVER overwrite cache when server
  // omitted diff (`diff === null`, e.g. includeDiff: false on Commands/Harness tab),
  // and verify BOTH threadId and diffHash match before reusing cached text!
  if (snapshot.selected) {
    const incomingHash = snapshot.selected.diffHash || "";
    const cacheMatches =
      state.cachedDiffThreadId === snapThreadId &&
      Boolean(incomingHash) &&
      state.cachedDiffHash === incomingHash;

    if (snapshot.selected.diff === null || snapshot.selected.diffUnchanged) {
      if (cacheMatches) {
        snapshot.selected.diff = state.cachedDiffText;
      } else if (snapshot.selected.diff === null) {
        snapshot.selected.diff = "";
      }
    } else if (typeof snapshot.selected.diff === "string") {
      state.cachedDiffThreadId = snapThreadId;
      state.cachedDiffHash = incomingHash;
      state.cachedDiffText = snapshot.selected.diff;
    }
  } else {
    state.cachedDiffThreadId = null;
    state.cachedDiffHash = "";
    state.cachedDiffText = "";
  }

  state.snapshotEpoch = state.selectionEpoch;
  state.snapshot = snapshot;
  state.displayedThreadId = snapThreadId;
  state.displayedTurnId = snapshot.selected?.turnId || null;
  if (!state.selectedThreadId && snapThreadId) {
    state.selectedThreadId = snapThreadId;
  }
  state.switching = false;

  return { accepted: true, threadId: state.displayedThreadId, turnId: state.displayedTurnId };
}

/**
 * Return the ONLY valid target for UI actions (interrupt / steer / respond / attach / detach).
 * Actions are disabled while switching threads, while an action is in-flight,
 * or whenever displayedThreadId does not match selectedThreadId.
 */
export function getActionTarget(state) {
  if (state.switching || state.actionBusy) {
    return { ready: false, threadId: null, turnId: null };
  }
  const displayedId = state.displayedThreadId;
  if (!displayedId) {
    return { ready: false, threadId: null, turnId: null };
  }
  if (state.selectedThreadId && displayedId !== state.selectedThreadId) {
    return { ready: false, threadId: null, turnId: null };
  }
  return {
    ready: true,
    threadId: displayedId,
    turnId: state.displayedTurnId || null,
  };
}

/**
 * Commit an intentional redirect to a newly created or forked thread returned by
 * `codex_ui_action`, advancing the selection epoch so any in-flight polls for
 * the previous thread are safely discarded.
 */
export function commitThreadRedirect(
  state,
  nextThreadId,
  snapshot,
  { epoch = undefined } = {},
) {
  if (epoch !== undefined && epoch !== state.selectionEpoch) {
    return { accepted: false, reason: "stale_epoch" };
  }
  if (!nextThreadId) {
    return { accepted: false, reason: "missing_thread_id" };
  }
  state.selectionEpoch += 1;
  state.selectedThreadId = nextThreadId;
  state.switching = false;
  state.lastPendingKey = "";

  if (!snapshot) {
    state.displayedThreadId = null;
    state.displayedTurnId = null;
    state.switching = true;
    return { accepted: true, threadId: nextThreadId, turnId: null };
  }

  return acceptSnapshot(state, snapshot, {
    epoch: state.selectionEpoch,
    requestedThreadId: nextThreadId,
  });
}
