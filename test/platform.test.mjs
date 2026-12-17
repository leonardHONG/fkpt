import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { CodexAppServerClient } from "../server/codex-client.mjs";
import { buildCodexEnv, codexLaunch, defaultTransport } from "../server/codex-launcher.mjs";
import {
  classifyCommandRisk, classifyFileChangeRisk, classifyShortPollCommand,
  commandMatchesVerifySpec, isPlanReadOnlyCommand, isPathAllowed, resolveSafeRealPath,
} from "../server/watchdog.mjs";
import { evaluateStopHookInput } from "../scripts/stop-hook.mjs";
import { cleanCommandSummary, renderSafeMarkdown, splitUnifiedDiffByFile } from "../ui/src/formatters.mjs";
import { clusterThreadsByProject } from "../ui/src/snapshot-state.mjs";
import { resolveFilePath, toFileUri } from "../ui/src/paths.mjs";

const win = process.platform === "win32";
const mac = process.platform === "darwin";
const root = fileURLToPath(new URL("../", import.meta.url));
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "项目 (A) & B "));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true, maxRetries: 4 }));
  return dir;
}

it("installs and unlinks only its own plugin, without replacing an existing directory", t => {
  const home = tempDir(t);
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const run = (...args) => execFileSync(process.execPath, args, { env, cwd: home, encoding: "utf8", stdio: "pipe" });
  assert.equal(run("-p", "require('os').homedir()").trim(), home);
  // Never write the generated macOS manifest into a developer's installation.
  const checkout = mac ? path.join(home, "checkout") : root;
  if (mac) {
    fs.cpSync(path.join(root, "scripts"), path.join(checkout, "scripts"), { recursive: true });
    fs.copyFileSync(path.join(root, "mcp_config.json"), path.join(checkout, "mcp_config.json"));
    for (const name of ["agents", "assets", "hooks.json", "plugin.json", "server", "sidecars", "skills", "ui"]) {
      fs.symlinkSync(path.join(root, name), path.join(checkout, name));
    }
  }
  const script = path.join(checkout, "scripts", "install-global.mjs");
  const target = path.join(home, ".gemini", "config", "plugins", "codex-supervisor");
  run(script);
  assert.ok(fs.lstatSync(target).isSymbolicLink());
  assert.equal(fs.realpathSync.native(path.join(target, "plugin.json")), fs.realpathSync.native(path.join(root, "plugin.json")));
  const config = JSON.parse(fs.readFileSync(path.join(target, "mcp_config.json"), "utf8")).mcpServers.cli;
  assert.equal(config.command, mac ? "/bin/sh" : "node");
  if (mac) {
    const bin = path.join(home, ".local", "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.symlinkSync(process.execPath, path.join(bin, "node"));
    const output = execFileSync(config.command, config.args.map(a => a.replaceAll("${PLUGIN_ROOT}", target)), {
      env: { ...env, ...config.env, PATH: "/usr/bin:/bin", PLUGIN_ROOT: target, CODEX_SUPERVISOR_DISABLE_UI_BRIDGE: "1" },
      cwd: home,
      input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
      encoding: "utf8",
      timeout: 5000,
    });
    assert.deepEqual(JSON.parse(output).result, {});
    // Existing 0.3 installations point directly at the checkout.
    fs.unlinkSync(target);
    fs.symlinkSync(checkout, target, "dir");
    run(script);
    assert.equal(fs.realpathSync.native(target), fs.realpathSync.native(path.join(checkout, ".macos-plugin")));
  } else {
    assert.equal(fs.realpathSync.native(target), fs.realpathSync.native(root));
  }
  run(script);
  run(script, "--uninstall");
  assert.ok(!fs.existsSync(target));
  assert.ok(fs.existsSync(script));
  const other = tempDir(t);
  fs.symlinkSync(other, target, win ? "junction" : "dir");
  assert.throws(() => run(script), /does not link/);
  assert.throws(() => run(script, "--uninstall"), /does not link/);
  assert.equal(fs.realpathSync.native(target), fs.realpathSync.native(other));
  fs.unlinkSync(target);
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "keep"), "mine");
  assert.throws(() => run(script), /does not link/);
  assert.throws(() => run(script, "--uninstall"), /does not link/);
  assert.equal(fs.readFileSync(path.join(target, "keep"), "utf8"), "mine");
});

it("chooses the platform default and merges Windows Path and PATH once", () => {
  assert.equal(defaultTransport, win ? "stdio" : "daemon");
  const env = buildCodexEnv({ Path: "C:\\Tools;D:\\Bin", PATH: "D:\\Bin", APPDATA: "C:\\配置" }, "win32");
  assert.equal(env.Path, undefined);
  assert.deepEqual(env.PATH.split(";").slice(0, 3), ["C:\\Tools", "D:\\Bin", "C:\\配置\\npm"]);
  assert.doesNotMatch(env.PATH, /homebrew/);
  assert.match(buildCodexEnv({ PATH: "/my/bin" }, "linux").PATH, /:\/my\/bin$/);
});

// A separate process sends CRLF-delimited replies and echoes the exact argv.
function fakeCli(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `
    import("node:readline").then(({createInterface}) => {
      createInterface({input: process.stdin}).on("line", line => {
        const {id, method, params} = JSON.parse(line);
        if (id == null) return;
        const result = method === "initialize" ? {userAgent:"fixture"} : {params, args:process.argv.slice(2)};
        process.stdout.write(JSON.stringify({id,result}) + "\\r\\n");
      });
    });
  `);
}

async function exerciseCli(bin, mode = "stdio") {
  const client = new CodexAppServerClient({ codexBin: bin, transportMode: mode });
  try {
    const info = await client.ensureConnected();
    assert.equal(info.activeTransport, "stdio");
    if (mode === "daemon") assert.match(info.fallbackReason, /Windows/);
    const params = { prompt: "中文 & | %PATH% $HOME", cwd: "C:\\Users\\张 三" };
    assert.deepEqual(await client.request("echo", params), { params, args: ["app-server", "--listen", "stdio://"] });
    const closed = once(client.child, "close");
    client.close();
    await closed;
    assert.equal(client.connected, false);
  } finally {
    client.close();
  }
}

it("passes unicode data over stdio, closes on EOF, and reports missing executables", async t => {
  const dir = tempDir(t);
  const bin = path.join(dir, "fake.mjs");
  fakeCli(bin);
  await exerciseCli(bin);
  const bad = new CodexAppServerClient({ codexBin: path.join(dir, "missing.exe"), transportMode: "stdio" });
  await assert.rejects(bad.ensureConnected(), /ENOENT|CODEX_BIN|disconnected/);
  assert.equal(bad.pending.size, 0);
  assert.equal(bad.child, null);
});

if (win) {
  it("resolves npm shims with spaces, Unicode and ampersands without invoking a shell", async t => {
    const dir = tempDir(t);
    const bin = path.join(dir, "codex.cmd");
    const js = path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
    fs.writeFileSync(bin, "@exit /b 99\r\n");
    fakeCli(js);
    const launch = codexLaunch("codex", ["app-server"], { Path: `"${dir}"` });
    assert.equal(launch.file, process.execPath);
    assert.deepEqual(launch.args, [js, "app-server"]);
    assert.equal(launch.options.windowsHide, true);
    await exerciseCli(bin, "daemon");
  });

  it("launches a non-npm batch shim using fixed arguments, without passing user data to cmd", async t => {
    const dir = tempDir(t);
    const bin = path.join(dir, "custom.cmd");
    fs.writeFileSync(bin, '@echo off\r\nnode "%~dp0fake.mjs" %*\r\n');
    fakeCli(path.join(dir, "fake.mjs"));
    assert.throws(() => codexLaunch(bin, ["app-server", "a&b"]), /Unsafe/);
    await exerciseCli(bin);
  });

  it("compares workspace roots, allowed subtrees and harness paths with Windows semantics", t => {
    const dir = tempDir(t);
    assert.equal(resolveSafeRealPath(path.join(dir, "missing")), path.join(fs.realpathSync.native(dir), "missing"));
    assert.ok(isPathAllowed("src\\Auth\\x.ts", dir, ["SRC/auth"]));
    assert.ok(!isPathAllowed("src\\Auth2\\x.ts", dir, ["src\\auth"]));
    assert.ok(!isPathAllowed("..\\outside", dir));
    const risk = classifyFileChangeRisk({ paths: ["SRC/Private/note.txt"], threadCwd: dir,
      harnessForbidPathGuards: [{ pattern: ".\\src\\private", lessonId: "rule" }] });
    assert.ok(risk.reasons.some(r => r.startsWith("harness_forbid_path")));
    const reminder = evaluateStopHookInput({ workspacePaths: [dir.toUpperCase()] },
      { sessions: [{ threadId: "t1", cwd: path.join(dir, "src"), pendingCount: 1 }] });
    assert.equal(reminder.decision, "continue");
  });
}

it("keeps Unix commands distinct from Windows aliases and preserves Git flag case", () => {
  for (const command of ["ri Array", "rmdir empty-dir", "del /F data"]) {
    assert.equal(classifyCommandRisk({ command }).highRisk, win, command);
  }
  assert.ok(!classifyCommandRisk({ command: "git branch -d merged" }).highRisk);
  for (const command of ["git branch -D topic", "GIT.EXE branch -D topic", "cat ~/.ssh/config", "shutdown -h now"]) {
    assert.ok(classifyCommandRisk({ command }).highRisk, command);
  }
});

it("recognizes PowerShell and cmd wrappers without approving compound or destructive commands", () => {
  const pwsh = '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoLogo -NoProfile -Command ';
  assert.equal(cleanCommandSummary(pwsh + '"Get-Content C:\\new\\file"'), "Get-Content C:\\new\\file");
  assert.ok(commandMatchesVerifySpec(pwsh + '"npm.cmd test"', "npm test"));
  assert.ok(commandMatchesVerifySpec("cmd.exe /d /s /c npm test", "npm test"));
  assert.ok(!commandMatchesVerifySpec(pwsh + "npm test; exit 0", "npm test"));
  assert.ok(isPlanReadOnlyCommand(pwsh + "Get-Content -LiteralPath .\\中文\\index.js"));
  assert.ok(!isPlanReadOnlyCommand(pwsh + "Get-Content x | Set-Content y"));
  assert.ok(classifyShortPollCommand(pwsh + "Start-Sleep -Seconds 5").isShortPoll);
  for (const command of [
    pwsh + "Remove-Item -LiteralPath .\\out -Recurse -Force",
    "CMD.EXE /c rd /s /q build", "cmd /c del /F data", "git.exe reset --hard",
    pwsh + "Get-Content $env:USERPROFILE\\.ssh\\config", pwsh + "Start-Process pwsh -Verb RunAs",
    "powershell.exe -EncodedCommand abc", pwsh + "Stop-Process -Id 999", pwsh + "Set-ExecutionPolicy Bypass",
  ]) assert.ok(classifyCommandRisk({ command }).highRisk, command);
  assert.ok(!classifyCommandRisk({ command: pwsh + "npm.cmd test" }).highRisk);
});

it("renders Windows links and CRLF diffs, preserving drive, UNC, and worktree boundaries", () => {
  const cwd = "D:\\团队 项目\\App";
  assert.equal(resolveFilePath(cwd, "src\\test.ts"), "D:/团队 项目/App/src/test.ts");
  assert.equal(resolveFilePath(cwd, "E:\\资料\\a"), "E:/资料/a");
  assert.equal(toFileUri("D:\\项目 A\\a#b%.js"), "file:///D:/%E9%A1%B9%E7%9B%AE%20A/a%23b%25.js");
  assert.equal(toFileUri("\\\\?\\UNC\\host\\share\\a b"), "file://host/share/a%20b");
  assert.equal(toFileUri("file:///D:/a%20b"), "file:///D:/a%20b");
  assert.equal(toFileUri("/tmp/a b"), "file:///tmp/a%20b");
  assert.match(renderSafeMarkdown("[源文件](D:\\项目 A\\main.js:12:3)"), /data-open-file="D:\\项目 A\\main\.js"/);
  const groups = clusterThreadsByProject([{ id: "1", cwd },
    { id: "2", cwd: "d:/团队 项目/app/.codex-supervisor/worktrees/x" }]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].label, "App");
  const [section] = splitUnifiedDiffByFile("--- a/src/main.js\r\n+++ b/src/main.js\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n");
  assert.equal(section.file, "src/main.js");
  assert.equal(section.added, 1);
});
