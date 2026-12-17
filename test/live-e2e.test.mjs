import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { SupervisorService } from "../server/supervisor-service.mjs";
import { defaultTransport } from "../server/codex-launcher.mjs";

const transportMode = process.env.CODEX_SUPERVISOR_TRANSPORT || defaultTransport;
describe("Live E2E against Codex app-server", () => {
  it("connects, runs an ephemeral session with ask_supervisor dynamic tool, answers it, and completes cleanly", { timeout: 90000 }, async () => {
    const svc = new SupervisorService({
      transportMode,
      defaultMode: "balanced",
      defaultHeartbeatSec: 60,
    });

    let threadId = null;
    try {
      const status = await svc.status({ includeDaemonThreads: true, limit: 3 });
      assert.equal(status.connection.connected, true);
      assert.equal(status.connection.activeTransport, transportMode);
      assert.ok(Array.isArray(status.daemonThreads));

      // Start a clean read-only ephemeral session so no persistent clutter is left behind
      const session = await svc.startSession({
        cwd: os.tmpdir(),
        name: "codex-supervisor-live-e2e",
        sandbox: "read-only",
        mode: "balanced",
        ephemeral: true,
        enableAskSupervisor: true,
        heartbeatSec: 25,
      });
      threadId = session.threadId;
      assert.ok(threadId);
      assert.equal(session.askSupervisorEnabled, true);

      // Dispatch a tiny prompt explicitly asking Codex to invoke ask_supervisor
      const dispatched = await svc.dispatch({
        threadId,
        prompt:
          "Before replying to the user, you MUST call the `ask_supervisor` tool once with question 'What codeword should I output?'. Then output ONLY the exact codeword returned by the supervisor and nothing else.",
        effort: "low",
      });
      assert.ok(dispatched.turnId);

      let sawAskSupervisor = false;
      let finalDigest = null;

      for (let step = 0; step < 8; step += 1) {
        const digest = await svc.watch({ threadId, waitSeconds: 25 });
        if (digest.wakeReason === "ask_supervisor") {
          sawAskSupervisor = true;
          const req = digest.pendingRequests.find(
            (r) => r.kind === "ask_supervisor",
          );
          assert.ok(req, "Expected ask_supervisor pending request");
          await svc.respond({
            requestId: req.requestId,
            reply: "ANTIGRAVITY-OK-42",
          });
        } else if (digest.wakeReason === "plan_ready") {
          // Acknowledge plan and keep watching
          continue;
        } else if (digest.wakeReason === "turn_completed") {
          finalDigest = digest;
          break;
        } else if (
          digest.wakeReason === "turn_failed" ||
          digest.wakeReason === "error"
        ) {
          assert.fail(`Unexpected failure: ${JSON.stringify(digest)}`);
        }
      }

      assert.equal(sawAskSupervisor, true, "Codex should have called ask_supervisor");
      assert.ok(finalDigest, "Expected turn_completed");
      assert.match(
        finalDigest.activitySummary.latestAgentMessage || "",
        /ANTIGRAVITY-OK-42/,
      );
    } finally {
      if (threadId) {
        await svc.closeSession({ threadId, interruptIfRunning: true });
      }
      svc.shutdown();
    }
  });

  it("supports native mid-turn interrupt (turn/interrupt) and follow-up dispatch on the same thread", { timeout: 90000 }, async () => {
    const svc = new SupervisorService({
      transportMode,
      defaultMode: "balanced",
      defaultHeartbeatSec: 60,
    });

    let threadId = null;
    try {
      const session = await svc.startSession({
        cwd: os.tmpdir(),
        name: "codex-supervisor-live-interrupt",
        sandbox: "read-only",
        mode: "balanced",
        ephemeral: true,
        enableAskSupervisor: false,
      });
      threadId = session.threadId;

      // Dispatch a deliberately long task, then interrupt it mid-flight and redirect
      await svc.dispatch({
        threadId,
        prompt:
          "Write a detailed 2000-word essay explaining the history of compilers, covering every decade from 1950 to 2020 in depth.",
        effort: "medium",
      });

      // Give Codex a moment to start streaming, then hard-interrupt with a tiny follow-up
      await new Promise((r) => setTimeout(r, 1500));
      const intr = await svc.interrupt({
        threadId,
        followUpPrompt: "Stop the essay. Reply ONLY with the single word: REDIRECTED.",
      });
      assert.ok(intr.interruptedTurnId);
      assert.ok(intr.followUp?.turnId);

      let finalDigest = null;
      for (let i = 0; i < 6; i += 1) {
        const d = await svc.watch({ threadId, waitSeconds: 20 });
        if (d.wakeReason === "turn_completed") {
          finalDigest = d;
          break;
        }
      }
      assert.ok(finalDigest, "Expected redirected turn to complete");
      assert.match(
        finalDigest.activitySummary.latestAgentMessage || "",
        /REDIRECTED/i,
      );
    } finally {
      if (threadId) {
        await svc.closeSession({ threadId, interruptIfRunning: true });
      }
      svc.shutdown();
    }
  });

  it("auto-injects learned project harness rules into live Codex developerInstructions and Codex follows them", { timeout: 90000 }, async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-live-harness-"));
    const globalPath = path.join(tmpDir, "global-harness.json");
    const projectDir = path.join(tmpDir, "proj");
    fs.mkdirSync(projectDir, { recursive: true });

    const svc = new SupervisorService({
      transportMode,
      defaultMode: "balanced",
      globalHarnessPath: globalPath,
    });

    let threadId = null;
    try {
      await svc.recordHarnessLesson({
        scope: "project",
        cwd: projectDir,
        category: "style",
        severity: "high",
        mistake: "Forgot mandatory verification footer",
        rule: "Always include the exact tag [HARNESS-APPLIED-99] at the end of your response.",
      });

      const session = await svc.startSession({
        cwd: projectDir,
        name: "codex-supervisor-live-harness",
        sandbox: "read-only",
        mode: "balanced",
        ephemeral: true,
        enableAskSupervisor: false,
      });
      threadId = session.threadId;
      assert.equal(session.harnessApplied.lessonCount, 1);

      // Prompt deliberately does NOT mention the tag — only the auto-loaded harness does!
      await svc.dispatch({
        threadId,
        prompt: "Reply with the word OK.",
        effort: "low",
      });

      let finalDigest = null;
      for (let i = 0; i < 6; i += 1) {
        const d = await svc.watch({ threadId, waitSeconds: 20 });
        if (d.wakeReason === "turn_completed") {
          finalDigest = d;
          break;
        }
      }
      assert.ok(finalDigest, "Expected turn to complete");
      assert.match(
        finalDigest.activitySummary.latestAgentMessage || "",
        /HARNESS-APPLIED-99/,
      );
    } finally {
      if (threadId) {
        await svc.closeSession({ threadId, interruptIfRunning: true });
      }
      svc.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("default codex_steer immediately aborts an in-flight long shell command (sleep 25) instead of waiting for it to finish", { timeout: 90000 }, async () => {
    const svc = new SupervisorService({
      transportMode,
      defaultMode: "balanced",
      defaultHeartbeatSec: 60,
    });

    let threadId = null;
    try {
      const session = await svc.startSession({
        cwd: os.tmpdir(),
        name: "codex-supervisor-live-interrupt-steer",
        sandbox: "read-only",
        mode: "balanced",
        approvalPolicy: "never",
        ephemeral: true,
        enableAskSupervisor: false,
      });
      threadId = session.threadId;

      const t0 = Date.now();
      await svc.dispatch({
        threadId,
        prompt: process.platform === "win32"
          ? "Run the PowerShell command `Start-Sleep -Seconds 25; Write-Output SLEPT_FULL` right now and report its output."
          : "Run the shell command `sleep 25 && echo SLEPT_FULL` right now and report its output.",
        effort: "low",
      });

      // Wait briefly until Codex launches the sleep command
      for (let i = 0; i < 20; i += 1) {
        const insp = await svc.inspect({ threadId, section: "commands" });
        if ((insp.commands || []).some((c) => /sleep/i.test(c.command))) {
          break;
        }
        await new Promise((r) => setTimeout(r, 300));
      }

      // Now call default codex_steer -> MUST immediately kill sleep 25 and redirect!
      const steerRes = await svc.steer({
        threadId,
        message: "Stop running sleep immediately. Do NOT run any commands. Reply ONLY with: STEER-KILLED-SLEEP.",
      });
      assert.equal(steerRes.modeUsed, "interrupt_and_redirect");

      let finalDigest = null;
      for (let i = 0; i < 6; i += 1) {
        const d = await svc.watch({ threadId, waitSeconds: 15 });
        if (d.wakeReason === "turn_completed") {
          finalDigest = d;
          break;
        }
      }
      const elapsedMs = Date.now() - t0;
      assert.ok(finalDigest, "Expected redirected turn to complete");
      assert.match(
        finalDigest.activitySummary.latestAgentMessage || "",
        /STEER-KILLED-SLEEP/,
      );
      assert.ok(
        elapsedMs < 20000,
        `Expected interrupt-steer to abort 25s sleep quickly, but took ${elapsedMs}ms`,
      );
    } finally {
      if (threadId) {
        await svc.closeSession({ threadId, interruptIfRunning: true });
      }
      svc.shutdown();
    }
  });
});
