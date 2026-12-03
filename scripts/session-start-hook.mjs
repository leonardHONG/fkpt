#!/usr/bin/env node
/**
 * Antigravity SessionStart hook for codex-supervisor.
 *
 * Renders a one-click side-pane toggle pill `[Codex Live](sidecar://codex-supervisor/live/)`
 * directly to the user at the start of every new Antigravity conversation via
 * `metadata.user_markdown`, while leaving `systemMessage` empty so it consumes
 * ZERO model tokens.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CODEX_LIVE_SIDECAR_LINK = "[Codex Live](sidecar://codex-supervisor/live/)";

export function buildSessionStartHookOutput() {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: {
            user_markdown: CODEX_LIVE_SIDECAR_LINK,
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
