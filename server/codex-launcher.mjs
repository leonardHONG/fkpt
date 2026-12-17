import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const defaultTransport = process.platform === "win32" ? "stdio" : "daemon";

export function buildCodexEnv(base = process.env, platform = process.platform) {
  const env = { ...base };
  const localBin = path.join(os.homedir(), ".local", "bin");
  if (platform !== "win32") {
    env.PATH = [...new Set([localBin, "/opt/homebrew/bin", "/usr/local/bin",
      ...(env.PATH || "").split(":").filter(Boolean)])].join(":");
    return env;
  }

  // Windows environment keys are case insensitive, but JS object keys aren't.
  // Passing both Path and PATH to spawn can silently discard one of them.
  const dirs = [];
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== "path") continue;
    dirs.push(...env[key].split(";").filter(Boolean));
    delete env[key];
  }
  if (env.APPDATA) dirs.push(path.win32.join(env.APPDATA, "npm"));
  if (env.LOCALAPPDATA) dirs.push(path.win32.join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links"));
  dirs.push(localBin);
  env.PATH = [...new Set(dirs)].join(";");
  return env;
}

function findWindowsCli(bin, env) {
  const name = bin.replace(/^"([^"]+)"$/, "$1");
  const names = path.extname(name) ? [name] : [name + ".exe", name + ".cmd", name + ".bat"];
  // Don't implicitly search the current project for executables.
  const dirs = /[\\/:]/.test(name) ? [""] : env.PATH.split(";")
    .map(dir => dir.trim().replace(/^"([^"]+)"$/, "$1"))
    .filter(dir => path.isAbsolute(dir));
  for (const dir of dirs) {
    for (const file of names) {
      const candidate = path.resolve(dir, file);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  throw new Error(`Cannot find ${bin}. Install the Codex CLI, restart Antigravity or set CODEX_BIN to the full path to codex.exe or codex.cmd.`);
}

// Only used with fixed app-server arguments. User prompts travel through JSON-RPC.
export function codexLaunch(bin, args, baseEnv = process.env) {
  const env = buildCodexEnv(baseEnv);
  const options = { env, windowsHide: true };
  const win = process.platform === "win32";
  const file = win ? findWindowsCli(bin, env) : bin;
  if (/\.[cm]?js$/i.test(file)) {
    return { file: process.execPath, args: [file, ...args], options };
  }
  if (win && /\.(cmd|bat|ps1)$/i.test(file)) {
    // Run the official npm entry point directly. No PowerShell policy change,
    // cmd.exe quoting or shell process between Node and the npm launcher.
    const dir = path.dirname(file);
    if (/^codex\.(cmd|ps1)$/i.test(path.basename(file))) {
      const modules = path.basename(dir) === ".bin" ? path.dirname(dir) : path.join(dir, "node_modules");
      const js = path.join(modules, "@openai", "codex", "bin", "codex.js");
      if (fs.existsSync(js)) return { file: process.execPath, args: [js, ...args], options };
    }
    if (/\.ps1$/i.test(file)) throw new Error("Set CODEX_BIN to codex.exe or the npm codex.cmd shim.");
    // Other batch shims need cmd.exe on Windows. Expand the path once, inside
    // double quotes, and disable delayed expansion and AutoRun commands.
    if (/["\r\n]/.test(file) || !args.every(a => /^[a-z:/-]+$/i.test(a))) {
      throw new Error("Unsafe Codex batch invocation");
    }
    env.CODEX_SUPERVISOR_BATCH = file;
    return {
      file: path.join(env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"),
      args: ["/d", "/v:off", "/s", "/c", `""%CODEX_SUPERVISOR_BATCH%" ${args.join(" ")}"`],
      options: { ...options, windowsVerbatimArguments: true },
    };
  }
  return { file, args, options };
}
