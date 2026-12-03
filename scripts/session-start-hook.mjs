#!/usr/bin/env node
/**
 * Antigravity SessionStart hook for codex-supervisor.
 *
 * Renders a prominent callout card with a one-click side-pane toggle pill
 * (`sidecar://codex-supervisor/live/`) directly to the user at the start of
 * every new Antigravity conversation via `metadata.user_markdown`, while
 * leaving `systemMessage` empty so it consumes ZERO model tokens.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readAggregatedRuntimeState } from "./stop-hook.mjs";

export const CODEX_LIVE_SIDECAR_URL = "sidecar://codex-supervisor/live/";
export const CODEX_LIVE_SIDECAR_LINK = `[打开 Codex Live 实时监控侧边栏 →](${CODEX_LIVE_SIDECAR_URL})`;

function readLiveRuntimeCounts(opts = {}) {
  const state = readAggregatedRuntimeState(opts);
  if (!state || !Array.isArray(state.sessions)) return null;
  const sessions = state.sessions;
  const running = sessions.filter(
    (s) => s?.turnStatus === "inProgress" || s?.turnStatus === "active",
  ).length;
  const pending = sessions.reduce(
    (acc, s) => acc + (Number(s?.pendingCount) || 0),
    0,
  );
  return {
    total: sessions.length,
    running,
    pending,
  };
}

export function buildSessionStartBanner(counts = null) {
  const hasLiveActivity = Boolean(counts && (counts.running > 0 || counts.pending > 0));
  const alertType = hasLiveActivity ? "IMPORTANT" : "TIP";

  const statusParts = [];
  if (counts?.running > 0) statusParts.push(`${counts.running} 个任务运行中`);
  if (counts?.pending > 0) statusParts.push(`${counts.pending} 个待审批`);

  const summaryLine = hasLiveActivity
    ? `**Codex Live 控制台** · 当前 ${statusParts.join(" · ")}`
    : "**Codex Live 控制台** · 按项目聚类查看本机 Codex 实时思考流、代码 Diff 与审批拦截";

  return [
    `> [!${alertType}]`,
    `> ${summaryLine}`,
    ">",
    `> ${CODEX_LIVE_SIDECAR_LINK}`,
  ].join("\n");
}

export function buildSessionStartHookOutput(opts = {}) {
  const counts =
    opts.counts !== undefined ? opts.counts : readLiveRuntimeCounts(opts);
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: {
            user_markdown: buildSessionStartBanner(counts),
          },
        },
      },
    ],
  };
}

async function readStdinText() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  try {
    await readStdinText();
  } catch {
    // Ignore stdin read issues
  }
  process.stdout.write(`${JSON.stringify(buildSessionStartHookOutput())}\n`);
}
