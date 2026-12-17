import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function runGit(args, cwd, envOverrides = {}) {
  // Keep Windows-specific settings local to these invocations.
  const prefix = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];
  return execFileAsync("git", [...prefix, ...args], {
    cwd,
    env: { ...process.env, ...envOverrides },
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
}
