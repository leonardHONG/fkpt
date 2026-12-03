/**
 * Pure state-transition helpers for the Codex Live MCP App panel.
 * Prevents stale-response races when switching threads and binds all actions
 * strictly to the currently displayed threadId + turnId.
 */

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
    collapseOverrides: new Map(),
    lastPendingKey: "",
    lastTabRenderKey: "",
    cachedDiffThreadId: null,
    cachedDiffHash: "",
    cachedDiffText: "",
    hostCapabilities: {},
    pollTimer: null,
  };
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

  // Rehydrate cached diff text on incremental `diffUnchanged: true` responses
  if (snapshot.selected) {
    if (
      snapshot.selected.diffUnchanged &&
      state.cachedDiffThreadId === snapThreadId
    ) {
      snapshot.selected.diff = state.cachedDiffText;
    } else if (typeof snapshot.selected.diff === "string") {
      state.cachedDiffThreadId = snapThreadId;
      state.cachedDiffHash = snapshot.selected.diffHash || "";
      state.cachedDiffText = snapshot.selected.diff;
    }
  } else {
    state.cachedDiffThreadId = null;
    state.cachedDiffHash = "";
    state.cachedDiffText = "";
  }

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
