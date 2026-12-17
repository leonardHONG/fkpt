import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fs.realpathSync.native(fileURLToPath(new URL("../", import.meta.url)));
const target = path.join(os.homedir(), ".gemini", "config", "plugins", "codex-supervisor");
const mac = process.platform === "darwin";
const pluginRoot = mac ? path.join(root, ".macos-plugin") : root;

// A GUI launch can lack Homebrew in PATH before Node gets a chance to run.
// Keep the portable manifest intact for Windows and link the live sources.
function prepareMacPlugin() {
  fs.mkdirSync(pluginRoot, { recursive: true });
  if (!fs.lstatSync(pluginRoot).isDirectory()) throw new Error("Expected a real directory at " + pluginRoot);
  for (const name of ["agents", "assets", "hooks.json", "plugin.json", "scripts", "server", "sidecars", "skills", "ui"]) {
    const link = path.join(pluginRoot, name);
    const source = path.join("..", name);
    const entry = fs.lstatSync(link, { throwIfNoEntry: false });
    if (!entry) fs.symlinkSync(source, link);
    else if (!entry.isSymbolicLink() || fs.readlinkSync(link) !== source) {
      throw new Error("Unexpected plugin entry at " + link);
    }
  }

  const config = JSON.parse(fs.readFileSync(path.join(root, "mcp_config.json"), "utf8"));
  const cli = config.mcpServers.cli;
  if (cli.command === "node") {
    cli.command = "/bin/sh";
    // Pass paths as positional arguments, never as interpolated shell code.
    cli.args = [
      "-c",
      'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$0:$PATH"; exec node "$@"',
      path.dirname(process.execPath),
      ...cli.args,
    ];
  }
  const file = path.join(pluginRoot, "mcp_config.json");
  const tmp = file + "." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, file);
}

function install(uninstall) {
  const entry = fs.lstatSync(target, { throwIfNoEntry: false });
  const current = entry?.isSymbolicLink() && fs.existsSync(target) && fs.realpathSync.native(target);
  if (entry) {
    // Never replace a copied plugin, a broken link, or another checkout.
    if (!current || (path.relative(root, current) !== "" && path.relative(pluginRoot, current) !== "")) {
      throw new Error(`Existing plugin at ${target} does not link to ${root}. Move it aside first.`);
    }
    if (uninstall) {
      fs.unlinkSync(target);
      console.log(`Removed plugin link ${target}`);
      return;
    }
  } else if (uninstall) {
    console.log(`No plugin link at ${target}`);
    return;
  }
  if (mac) prepareMacPlugin();
  if (current && path.relative(pluginRoot, current) === "") {
    console.log(`Plugin already linked at ${target}`);
    return;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (entry) {
    // Atomically upgrade the old direct checkout link on macOS.
    const next = target + "." + process.pid;
    fs.symlinkSync(pluginRoot, next, "dir");
    fs.renameSync(next, target);
  } else {
    fs.symlinkSync(pluginRoot, target, process.platform === "win32" ? "junction" : "dir");
  }
  console.log(`Linked ${target} -> ${pluginRoot}\nReload Antigravity to discover Codex Supervisor.`);
}

try {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--uninstall")) {
    throw new Error("Usage: node scripts/install-global.mjs [--uninstall]");
  }
  install(args[0] === "--uninstall");
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
