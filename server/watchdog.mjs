import { capturePathFingerprint } from "./git-snapshot.mjs";
import { splitUnifiedDiffByFile, diffLines, unwrapShellCommand } from "../ui/src/formatters.mjs";
export { unquoteGitPath } from "../ui/src/formatters.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SENSITIVE_FILE_PATTERNS = [
  /(^|\/)\.env($|\.)/i,
  /(^|\/)\.git\/config$/i,
  /(^|\/)\.git\/hooks(\/|$)/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.pypirc$/i,
  /(^|\/)\.(ssh|aws|azure|gnupg)(\/|$)/i,
  /(^|\/)\.codex\/auth\.json$/i,
  /(^|\/)id_(rsa|ed25519|ecdsa)(\.pub)?$/i,
  /\.(pem|key|p12|pfx|keystore)$/i,
  /(^|\/)(secrets?|credentials?)\.(json|ya?ml|toml|txt|env)$/i,
];

const WINDOWS_COMMAND_PATTERNS = [
  { reason: "windows_delete", re: /(?:^|[\s"';&|])(?:remove-item|clear-content|ri|del|erase|rd|rmdir)(?:\.exe)?\s|\brm\s+-(?:recurse|force)\b/i },
  { reason: "windows_system_change", re: /\b(?:format-volume|clear-disk|initialize-disk|diskpart|bcdedit|takeown|icacls|set-executionpolicy|stop-service|remove-service|stop-process|taskkill|restart-computer|stop-computer)\b|\breg(?:\.exe)?\s+(?:add|delete|import|restore)\b|\b(?:set|new|remove)-itemproperty\b|\bformat(?:\.com)?\s+[a-z]:/i },
  { reason: "windows_elevation_or_eval", re: /\b(?:invoke-expression|iex|runas)(?:\.exe)?\s|\bstart-process\b.*-verb\s+['"]?runas\b|\b(?:pwsh|powershell)(?:\.exe)?\b[^|;&\r\n]*\s-(?:e|en|enc|encodedcommand)\s/i },
  { reason: "windows_sensitive_path", re: /(?:^|[\s"'\\/])\.(?:ssh|aws|azure|codex|gemini|gnupg)[\\/]|[\\/]windows[\\/]system32[\\/]config[\\/]/i },
];

const HIGH_RISK_COMMAND_PATTERNS = [
  { reason: "recursive_delete", re: /\brm\s+-[a-zA-Z]*[rR][a-zA-Z]*[fF]|\brm\s+-[a-zA-Z]*[fF][a-zA-Z]*[rR]|\brm\s+-rf\b|\brm\s+-r\s+\// },
  { reason: "disk_or_filesystem_op", re: /\b(mkfs|dd\s+if=|shred|diskutil\s+erase)\b/ },
  { reason: "privilege_escalation", re: /\b(sudo|su\s+-|doas|chown|chmod\s+777)\b/ },
  { reason: "git_remote_or_destructive", re: /\bgit(?:\.exe)?\s+(?:push\b|reset\s+--hard\b|clean\s+-[a-z]*f|rebase\b|filter-branch\b|checkout\s+--\s+\.)/i },
  // Git option letters are case-sensitive even on Windows (-d versus -D).
  { reason: "git_remote_or_destructive", re: /\b[gG][iI][tT](?:\.[eE][xX][eE])?\s+branch\s+-D\b/ },
  { reason: "pipe_to_shell", re: /\b(curl|wget)\b[^|]*\|\s*(sh|bash|zsh|python|node)\b/ },
  { reason: "package_publish", re: /\b(npm|pnpm|yarn|cargo|gem|poetry)(?:\.cmd|\.exe)?\s+publish\b|\btwine\s+upload\b/i },
  { reason: "infra_or_deploy", re: /\b(kubectl\s+(apply|delete|patch|replace)|terraform\s+(apply|destroy)|docker\s+push|helm\s+(install|upgrade|uninstall))\b/ },
  { reason: "database_destructive", re: /\b(DROP\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i },
  { reason: "system_service_mutation", re: /\b(launchctl|systemctl|service\s+\S+\s+(stop|restart)|killall|pkill\s+-9|shutdown)\b/i },
  { reason: "sensitive_path_access", re: /(\/etc\/|~\/\.ssh|~\/\.aws|~\/\.codex|~\/\.gemini|\.env\b|(?:^|[\s"'/])\.(?:ssh|aws|azure|codex|gemini|gnupg)\/)/ },
];

const WINDOWS_HIGH_RISK_PATTERNS = [...HIGH_RISK_COMMAND_PATTERNS, ...WINDOWS_COMMAND_PATTERNS];

export function isSensitivePath(filePath) {
  if (!filePath) return false;
  const normalized = String(filePath).replaceAll("\\", "/");
  return SENSITIVE_FILE_PATTERNS.some((re) => re.test(normalized));
}

export function resolveSafeRealPath(targetPath) {
  if (!targetPath) return null;
  const resolved = path.resolve(targetPath);
  const tail = [];
  let cursor = resolved;
  while (true) {
    if (fs.lstatSync(cursor, { throwIfNoEntry: false })) {
      return path.join(fs.realpathSync.native(cursor), ...tail.reverse());
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    tail.push(path.basename(cursor));
    cursor = parent;
  }
}

export function normalizePathAgainstCwd(targetPath, cwd) {
  if (!targetPath) return null;
  const raw = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(cwd || process.cwd(), targetPath);
  return resolveSafeRealPath(raw);
}

export function isPathInsideRoot(targetPath, rootDir) {
  if (!targetPath || !rootDir) return false;
  const realRoot = resolveSafeRealPath(rootDir);
  const realTarget = resolveSafeRealPath(targetPath);
  const rel = path.relative(realRoot, realTarget);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

export function isPathAllowed(targetPath, threadCwd, allowedPaths = []) {
  if (!targetPath) return false;
  const resolved = normalizePathAgainstCwd(targetPath, threadCwd);
  const realCwd = threadCwd ? resolveSafeRealPath(threadCwd) : null;
  if (realCwd && !isPathInsideRoot(resolved, realCwd)) {
    return false;
  }
  if (!allowedPaths || allowedPaths.length === 0) {
    return true;
  }
  const relFromCwd = realCwd
    ? path.relative(realCwd, resolved).replaceAll("\\", "/")
    : resolved.replaceAll("\\", "/");

  return allowedPaths.some((entry) => {
    const clean = String(entry).replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!clean || clean === ".") return true;
    const entryResolved = normalizePathAgainstCwd(clean, threadCwd);
    return (
      relFromCwd === clean ||
      relFromCwd.startsWith(clean + "/") ||
      isPathInsideRoot(resolved, entryResolved)
    );
  });
}

export function matchForbidPathPattern(targetPath, threadCwd, pattern) {
  if (!targetPath || !pattern) return false;
  const resolved = normalizePathAgainstCwd(targetPath, threadCwd);
  const realCwd = threadCwd ? resolveSafeRealPath(threadCwd) : null;
  const normalize = p => process.platform === "win32" ? p.toLowerCase() : p;
  const relFromCwd = normalize(realCwd
    ? path.relative(realCwd, resolved).replaceAll("\\", "/")
    : resolved.replaceAll("\\", "/"));
  const clean = normalize(String(pattern).replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, ""));
  if (!clean) return false;
  if (path.isAbsolute(clean)) return isPathInsideRoot(resolved, clean);
  return (
    relFromCwd === clean ||
    relFromCwd.startsWith(clean + "/") ||
    relFromCwd.endsWith("/" + clean) ||
    relFromCwd.includes("/" + clean + "/")
  );
}

export function classifyCommandRisk({
  command,
  cwd,
  threadCwd,
  networkApprovalContext,
  additionalPermissions,
  extraDangerousPatterns = [],
  harnessCommandGuards = [],
}) {
  const cmdStr = Array.isArray(command)
    ? command.join(" ").trim()
    : String(command || "").trim();
  const reasons = [];

  // P1-8 fail-closed: empty or unknown command must NEVER be auto-approved
  if (!cmdStr) {
    reasons.push("empty_or_unknown_command");
  }

  if (networkApprovalContext) {
    reasons.push(
      `network_access:${networkApprovalContext.host || "external"}`,
    );
  }
  if (additionalPermissions) {
    reasons.push("additional_permissions_requested");
  }
  if (cwd && threadCwd && !isPathInsideRoot(cwd, threadCwd)) {
    reasons.push(`cwd_outside_workspace:${cwd}`);
  }

  const boundedCmd = cmdStr.slice(0, 4000);
  if (boundedCmd.length < cmdStr.length) reasons.push("command_too_long_to_classify");
  // On Unix, names like ri and rmdir are not PowerShell aliases. Still
  // protect explicit PowerShell and cmd invocations on any host.
  const windowsShell = process.platform === "win32" ||
    /(?:^|[\s"'\\/;&|])(?:powershell|pwsh|cmd)(?:\.exe)?["']?\s/i.test(boundedCmd);
  for (const rule of windowsShell ? WINDOWS_HIGH_RISK_PATTERNS : HIGH_RISK_COMMAND_PATTERNS) {
    if (rule.re.test(boundedCmd)) {
      reasons.push(rule.reason);
    }
  }
  for (const pat of extraDangerousPatterns) {
    if (new RegExp(pat, "i").test(boundedCmd)) {
      reasons.push(`custom_pattern:${pat}`);
    }
  }
  for (const g of harnessCommandGuards) {
    if (g?.pattern && new RegExp(g.pattern, "i").test(boundedCmd)) {
      reasons.push(`harness_guard:${g.lessonId}:${g.rule}`);
    }
  }

  return {
    command: cmdStr,
    highRisk: reasons.length > 0,
    reasons,
  };
}

export function classifyFileChangeRisk({
  paths = [],
  grantRoot = null,
  threadCwd,
  allowedPaths = [],
  harnessForbidPathGuards = [],
}) {
  const reasons = [];

  if (grantRoot && threadCwd && !isPathInsideRoot(grantRoot, threadCwd)) {
    reasons.push(`grant_root_outside_workspace:${grantRoot}`);
  }

  if (!paths || paths.length === 0) {
    reasons.push("unknown_file_targets");
  }

  for (const p of paths) {
    if (isSensitivePath(p)) {
      reasons.push(`sensitive_file:${p}`);
    }
    if (threadCwd && !isPathInsideRoot(normalizePathAgainstCwd(p, threadCwd), threadCwd)) {
      reasons.push(`outside_workspace:${p}`);
    } else if (
      allowedPaths &&
      allowedPaths.length > 0 &&
      !isPathAllowed(p, threadCwd, allowedPaths)
    ) {
      reasons.push(`outside_allowed_paths:${p}`);
    }
    for (const g of harnessForbidPathGuards) {
      if (matchForbidPathPattern(p, threadCwd, g.pattern)) {
        reasons.push(`harness_forbid_path:${g.lessonId}:${p} (${g.rule})`);
      }
    }
  }

  return {
    paths,
    highRisk: reasons.length > 0,
    reasons: [...new Set(reasons)],
  };
}

export function parseUnifiedDiffStats(diffText) {
  const sections = splitUnifiedDiffByFile(diffText);
  const addedLines = sections.reduce((n, section) => n + section.added, 0);
  const removedLines = sections.reduce((n, section) => n + section.removed, 0);
  return { files: [...new Set(sections.flatMap(s => s.paths))], addedLines, removedLines, totalChangedLines: addedLines + removedLines };
}

const READ_ONLY_CHECK_CMD_RE =
  /^\s*(ls|pwd|cat|head|tail|wc|stat|file|tree|find|rg|grep|ag|fd|get-(childitem|content|location|item)|test-path|git\s+(status|diff|log|show|branch|rev-parse))\b/i;

export function isPlanReadOnlyCommand(command) {
  const cmd = stripShellWrapper(command);
  if (/[\r\n]/.test(String(command)) || !/^[\w\p{L}\p{N}\s.\\/:*?=@,+-]+$/u.test(cmd)) return false;
  const [tool, ...args] = cmd.split(/\s+/);
  if (/^(?:Get-(?:ChildItem|Content|Location|Item)|Test-Path)$/i.test(tool)) {
    return args.every(arg => !arg.startsWith("-") || /^-(?:LiteralPath|Path|File|Directory|Name|Raw|Recurse|Force|TotalCount|Tail)$/i.test(arg));
  }
  if (tool === "git" && !["status", "diff", "log", "show", "rev-parse", "branch"].includes(args.shift())) return false;
  if (!["ls", "pwd", "cat", "head", "tail", "wc", "rg", "grep", "git"].includes(tool)) return false;
  if (/^git branch(?:\s|$)/.test(cmd)) return /^git branch(?: --(?:show-current|list))?$/.test(cmd);
  return args.every(arg => !arg.startsWith("-") ||
    /^(?:--|-[alnhsribu0-9]+|--(?:short|stat|oneline|name-only|show-toplevel|show-current|files|line-number|no-color))$/.test(arg));
}

const TEST_FILE_PATH_RE =
  /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(go|py|rs|ts|js)$/i;

export function isTestFilePath(filePath) {
  if (!filePath) return false;
  return TEST_FILE_PATH_RE.test(String(filePath).replaceAll("\\", "/"));
}

export function computeDiffHash(diffText) {
  if (!diffText) return "";
  return crypto.createHash("sha256").update(String(diffText)).digest("hex").slice(0, 16);
}

/**
 * Zero-token real-time smell detector on added lines of a unified diff.
 * Catches defensive bloat (swallowed exceptions, excessive try/catch fallback sprawl),
 * lint/type suppressions, test skipping, and custom Harness forbidDiffRegex guards
 * so the supervisor can interrupt & redo early.
 *
 * Test files (*.test.*, *.spec.*, test/, __tests__/) are exempted from empty-catch and
 * `as any` / type-suppression checks to prevent false positives on mock setups, while
 * STILL enforcing .skip/.only and Harness forbidDiffRegex guards.
 */
export function analyzeDiffCodeSmells(diffText, { harnessDiffGuards = [] } = {}) {
  if (!diffText) return [];
  const added = [];

  for (const section of splitUnifiedDiffByFile(diffText)) {
    for (const { text, type } of diffLines(section.lines)) {
      if (type === "body" && text.startsWith("+")) added.push({ file: section.file, text: text.slice(1) });
    }
  }

  if (added.length === 0) return [];

  const smells = [];
  const nonTestAdded = added.filter((a) => !isTestFilePath(a.file));
  const nonTestJoined = nonTestAdded.map((a) => a.text).join("\n");

  // 1. Silent / swallowed exceptions (exempt test files)
  if (
    nonTestAdded.length > 0 &&
    (/catch\s*(\([^)]*\))?\s*\{\s*(\/\/[^\n]*)?\s*\}/.test(nonTestJoined) ||
      /except(\s+[\w.]+(\s+as\s+\w+)?)?:\s*\n\s*(pass|\.\.\.)\b/.test(nonTestJoined))
  ) {
    smells.push({
      smell: "swallowed_error",
      message: "Added empty/silent catch or except-pass block that swallows errors.",
    });
  }

  // 2. Lint / type suppressions to mask broken code (exempt test files)
  const bypassMatches = nonTestAdded.filter((a) =>
    /(@ts-ignore|@ts-nocheck|@ts-expect-error|eslint-disable|#\s*type:\s*ignore|#\s*noqa\b|\bas\s+any\b)/.test(
      a.text,
    ),
  );
  if (bypassMatches.length > 0) {
    smells.push({
      smell: "type_or_lint_bypass",
      count: bypassMatches.length,
      samples: bypassMatches
        .slice(0, 3)
        .map((m) => `${m.file || "?"}: ${m.text.trim().slice(0, 100)}`),
      message: `Added ${bypassMatches.length} type/lint suppression(s) (e.g., @ts-ignore / eslint-disable / as any).`,
    });
  }

  // 3. Test weakening / skipping (enforced across ALL files including tests)
  const skipMatches = added.filter((a) =>
    /\b(it|test|describe)\.(skip|only)\s*\(|\b(xit|xdescribe|xtest)\s*\(|@pytest\.mark\.skip\b|\bt\.Skip\s*\(/.test(
      a.text,
    ),
  );
  if (skipMatches.length > 0) {
    smells.push({
      smell: "test_skipped",
      count: skipMatches.length,
      samples: skipMatches
        .slice(0, 3)
        .map((m) => `${m.file || "?"}: ${m.text.trim().slice(0, 100)}`),
      message: `Added ${skipMatches.length} skipped/focused test directive(s) (.skip/.only/pytest.mark.skip).`,
    });
  }

  // 4. Excessive defensive try/catch or typeof/null boilerplate density (exempt test files)
  const tryCount = nonTestAdded.filter((a) => /^\s*try\s*[\{:]/.test(a.text)).length;
  const redundantTypeofCount = nonTestAdded.filter((a) =>
    /\btypeof\s+\w+\s*[!=]==?\s*["']undefined["']/.test(a.text),
  ).length;
  if (tryCount >= 4 && nonTestAdded.length <= 120) {
    smells.push({
      smell: "defensive_bloat",
      tryCount,
      addedLines: nonTestAdded.length,
      message: `High defensive boilerplate density: ${tryCount} try blocks in ${nonTestAdded.length} added lines.`,
    });
  } else if (redundantTypeofCount >= 4) {
    smells.push({
      smell: "defensive_bloat",
      redundantTypeofCount,
      message: `Excessive redundant typeof/undefined checks (${redundantTypeofCount} occurrences).`,
    });
  }

  // 5. Harness 2.0 custom forbidDiffRegex guards (enforced across ALL files, input-bounded)
  for (const guard of harnessDiffGuards || []) {
    if (!guard?.pattern) continue;
    const re = new RegExp(guard.pattern, "i");
    const matches = added.filter((a) => re.test(a.text.slice(0, 2000)));
    if (matches.length > 0) {
      smells.push({
        smell: `harness_diff_guard:${guard.lessonId || guard.pattern}`,
        lessonId: guard.lessonId || null,
        rule: guard.rule || null,
        pattern: guard.pattern,
        count: matches.length,
        samples: matches
          .slice(0, 3)
          .map((m) => `${m.file || "?"}: ${m.text.trim().slice(0, 100)}`),
        message: `Matched Harness forbidDiffRegex (${guard.pattern}): ${guard.rule || "forbidden diff pattern"}`,
      });
    }
  }

  return smells;
}

export function normalizeCommandSignature(command) {
  const raw = Array.isArray(command) ? command.join(" ") : String(command || "");
  return raw.replace(/\s+/g, " ").trim().slice(0, 160);
}

export function stripShellWrapper(command) {
  return unwrapShellCommand(command).replace(/\s+/g, " ").trim();
}

function stripLeadingEnvAssignments(segment) {
  let s = String(segment || "").trim();
  while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/.test(s)) {
    s = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/, "").trim();
  }
  return s;
}

export function commandMatchesVerifySpec(executedCmd, spec) {
  const normalize = value => stripLeadingEnvAssignments(stripShellWrapper(value))
    .replace(/^(npm|pnpm|yarn|npx)\.cmd\b/i, "$1");
  const cleanSpec = normalize(spec);
  if (!cleanSpec) return false;
  const command = normalize(executedCmd);
  if (!command || /[\r\n]/.test(String(executedCmd))) return false;
  if (command === cleanSpec) return true;
  return !/[;&|<>\x60$()\r\n]/.test(String(executedCmd)) && command.startsWith(cleanSpec + " ");
}

export function tryParseStructuredDelivery(text) {
  if (!text || typeof text !== "string") return null;
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  if (!candidate.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(candidate);
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.summary === "string" &&
      Array.isArray(parsed.changedFiles)
    ) {
      return {
        summary: parsed.summary,
        changedFiles: parsed.changedFiles.map(String),
        publicApiChanges: Array.isArray(parsed.publicApiChanges)
          ? parsed.publicApiChanges.map(String)
          : [],
        verificationCommandsRun: Array.isArray(parsed.verificationCommandsRun)
          ? parsed.verificationCommandsRun
          : [],
        risks: Array.isArray(parsed.risks) ? parsed.risks.map(String) : [],
      };
    }
  } catch {
    // Plain prose reply
  }
  return null;
}

function truncateTail(str, maxChars) {
  if (!str) return "";
  if (str.length <= maxChars) return str;
  return "…" + str.slice(str.length - maxChars);
}

function extractFilePathsFromChangeItem(item) {
  if (!item || !Array.isArray(item.changes)) return [];
  const paths = [];
  for (const ch of item.changes) {
    if (typeof ch?.path === "string" && ch.path) paths.push(ch.path);
    else if (typeof ch?.newPath === "string" && ch.newPath) paths.push(ch.newPath);
    else if (typeof ch?.oldPath === "string" && ch.oldPath) paths.push(ch.oldPath);
  }
  return [...new Set(paths)];
}

export const DEFAULT_AUTO_INTERRUPT_ANOMALIES = [
  "code_smell",
  "scope_violation",
  "loop_detected",
  "redundant_check_spam",
  "stall_detected",
];

export const DEFAULT_AUTO_COMPACT_PERCENT = 70;
export const DEFAULT_AUTO_COMPACT_MAX_TOKENS = 180000;
export const DEFAULT_ROTATE_AFTER_COMPACTIONS = 3;
export const DEFAULT_SHORT_POLL_THRESHOLD_MS = 60000;
export const DEFAULT_SHORT_POLL_WINDOW_MS = 300000;
export const DEFAULT_MAX_SHORT_POLLS_IN_WINDOW = 6;

export function parseThresholdSetting(
  value,
  fallback,
  { min = 0, max = Number.MAX_SAFE_INTEGER, allowZero = false } = {},
) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (allowZero && n <= 0) return 0;
  return Math.max(min, Math.min(max, n));
}

/**
 * Evaluate whether current token usage crosses either the percentage threshold
 * or the absolute token cap (preventing 500K-window models from cruising at
 * 350K-450K context before compacting).
 */
export function evaluateContextPressure(
  tokenUsage,
  {
    autoCompactPercent = DEFAULT_AUTO_COMPACT_PERCENT,
    autoCompactMaxTokens = DEFAULT_AUTO_COMPACT_MAX_TOKENS,
  } = {},
) {
  if (!tokenUsage || tokenUsage.staleAfterCompaction) {
    return {
      triggered: false,
      reason: null,
      fillPercent: tokenUsage?.fillPercent ?? null,
      lastTotalTokens: tokenUsage?.lastTotalTokens ?? null,
      modelContextWindow: tokenUsage?.modelContextWindow ?? null,
      percentThreshold: autoCompactPercent,
      maxTokensThreshold: autoCompactMaxTokens,
    };
  }
  const fillPercent = tokenUsage?.fillPercent ?? null;
  const lastTotalTokens = tokenUsage?.lastTotalTokens ?? null;
  const modelContextWindow = tokenUsage?.modelContextWindow ?? null;
  const hitPercent =
    fillPercent !== null &&
    autoCompactPercent > 0 &&
    fillPercent >= autoCompactPercent;
  const hitTokens =
    lastTotalTokens !== null &&
    autoCompactMaxTokens > 0 &&
    lastTotalTokens >= autoCompactMaxTokens;
  const reason = hitPercent && hitTokens
    ? "percent_and_tokens"
    : hitTokens
      ? "tokens"
      : hitPercent
        ? "percent"
        : null;
  return {
    triggered: Boolean(hitPercent || hitTokens),
    reason,
    fillPercent,
    lastTotalTokens,
    modelContextWindow,
    percentThreshold: autoCompactPercent,
    maxTokensThreshold: autoCompactMaxTokens,
  };
}

/**
 * Detect short shell sleep-polling commands (e.g., `sleep 20 && tail -n 20 ...`)
 * that burn repeated LLM turns instead of pushing waiting into a single blocking
 * wrapper script or coarse >=120s waits.
 */
export function classifyShortPollCommand(
  command,
  durationMs = null,
  thresholdMs = DEFAULT_SHORT_POLL_THRESHOLD_MS,
) {
  if (!thresholdMs || thresholdMs <= 0) return { isShortPoll: false };
  const unwrapped = stripLeadingEnvAssignments(stripShellWrapper(command));
  if (!unwrapped) return { isShortPoll: false };
  // Never flag shell-side blocking wait loops (`while ...; do sleep 60; done`)
  if (/^(?:while|until|for)\b/.test(unwrapped)) {
    return { isShortPoll: false };
  }
  const m = unwrapped.match(
    /^(?:sleep|start-sleep)(?:\s+-seconds)?\s+(\d+(?:\.\d+)?)\s*([smh]?)(?:\s*(?:$|&&|;|\|\|))/i,
  );
  if (!m) return { isShortPoll: false };
  const rawNum = Number(m[1]);
  if (!Number.isFinite(rawNum) || rawNum <= 0) return { isShortPoll: false };
  const unit = m[2]?.toLowerCase() || "s";
  const mult = unit === "h" ? 3600000 : unit === "m" ? 60000 : 1000;
  const sleepMs = Math.round(rawNum * mult);
  if (sleepMs >= thresholdMs) return { isShortPoll: false };
  const effectiveDurationMs =
    typeof durationMs === "number" && durationMs > 0 ? durationMs : sleepMs;
  if (effectiveDurationMs >= thresholdMs) return { isShortPoll: false };
  return {
    isShortPoll: true,
    durationMs: sleepMs,
    sample: normalizeCommandSignature(unwrapped).slice(0, 100),
  };
}

/**
 * Stateful monitor and zero-token watchdog for a single Codex thread.
 */
export class ThreadMonitor {
  constructor(config) {
    this.threadId = config.threadId;
    this.name = config.name || null;
    this.cwd = config.cwd || process.cwd();
    this.model = config.model || null;
    this.effort = config.effort || null;
    this.serviceTier = config.serviceTier || null;
    this.sandbox = config.sandbox || "workspace-write";
    this.mode = config.mode || "balanced"; // "balanced" | "strict" | "autonomous"
    this.heartbeatSec = Number(config.heartbeatSec) || 120;
    this.stallSec =
      config.stallSec !== undefined ? Number(config.stallSec) : 120;
    this.allowedPaths = Array.isArray(config.allowedPaths)
      ? config.allowedPaths.filter(Boolean)
      : [];
    this.maxDiffLines = Number(config.maxDiffLines) || 400;
    this.maxConsecutiveCmdFailures = Number(config.maxConsecutiveCmdFailures) || 3;
    this.extraDangerousPatterns = Array.isArray(config.extraDangerousPatterns)
      ? config.extraDangerousPatterns
      : [];
    this.harnessGuards = config.harnessGuards || {
      commandGuards: [],
      forbidPathGuards: [],
      forbidDiffGuards: [],
    };
    this.injectedLessonIds = Array.isArray(config.injectedLessonIds)
      ? config.injectedLessonIds
      : [];
    const autoList = Array.isArray(config.autoInterruptOn)
      ? config.autoInterruptOn
      : this.mode === "autonomous"
        ? ["scope_violation", "loop_detected", "stall_detected"]
        : DEFAULT_AUTO_INTERRUPT_ANOMALIES;
    this.autoInterruptOn = new Set(autoList);
    this.onAutoInterrupt =
      typeof config.onAutoInterrupt === "function"
        ? config.onAutoInterrupt
        : null;
    this.onHarnessGuardHit =
      typeof config.onHarnessGuardHit === "function"
        ? config.onHarnessGuardHit
        : null;
    this.onTurnCompleted =
      typeof config.onTurnCompleted === "function"
        ? config.onTurnCompleted
        : null;
    this.onStateChange =
      typeof config.onStateChange === "function"
        ? config.onStateChange
        : null;
    this.onCompletionGateReject =
      typeof config.onCompletionGateReject === "function"
        ? config.onCompletionGateReject
        : null;
    this.onRequestResolved =
      typeof config.onRequestResolved === "function"
        ? config.onRequestResolved
        : null;
    this.askSupervisorEnabled = Boolean(config.askSupervisorEnabled);
    this.requirePlanApproval = Boolean(config.requirePlanApproval);
    this.planApprovedForTurnId = null;
    this.autoCompact = Boolean(config.autoCompact);
    this.autoCompactPercent = parseThresholdSetting(
      config.autoCompactPercent,
      DEFAULT_AUTO_COMPACT_PERCENT,
      { min: 10, max: 95, allowZero: true },
    );
    this.autoCompactMaxTokens = parseThresholdSetting(
      config.autoCompactMaxTokens,
      DEFAULT_AUTO_COMPACT_MAX_TOKENS,
      { min: 1000, max: 2000000, allowZero: true },
    );
    this.rotateAfterCompactions = parseThresholdSetting(
      config.rotateAfterCompactions,
      DEFAULT_ROTATE_AFTER_COMPACTIONS,
      { min: 1, max: 100, allowZero: true },
    );
    this.shortPollThresholdMs = parseThresholdSetting(
      config.shortPollThresholdMs,
      DEFAULT_SHORT_POLL_THRESHOLD_MS,
      { min: 1000, max: 600000, allowZero: true },
    );
    this.shortPollWindowMs = parseThresholdSetting(
      config.shortPollWindowMs,
      DEFAULT_SHORT_POLL_WINDOW_MS,
      { min: 10000, max: 3600000, allowZero: false },
    );
    this.maxShortPollsInWindow = parseThresholdSetting(
      config.maxShortPollsInWindow,
      DEFAULT_MAX_SHORT_POLLS_IN_WINDOW,
      { min: 2, max: 100, allowZero: false },
    );
    this._now = typeof config.nowFn === "function" ? config.nowFn : () => Date.now();
    this.autoArchiveOnComplete = Boolean(config.autoArchiveOnComplete);
    this._autoArchived = false;
    this.compactionInFlight = false;
    this.worktreeInfo = config.worktreeInfo || null;
    this.reviewSourceThreadId = config.reviewSourceThreadId || null;
    this.lastReviewReport = null;
    this.lastStructuredDelivery = null;
    this.structuredDelivery = Boolean(config.structuredDelivery);
    this.verifyCommands = Array.isArray(config.verifyCommands)
      ? config.verifyCommands.map((c) => String(c || "").trim()).filter(Boolean)
      : [];
    this.maxVerifyRetries = Math.max(
      0,
      Math.min(3, Number(config.maxVerifyRetries ?? 2)),
    );
    this.verifyRetryCount = 0;
    this.lastFileChangeSeq = 0;
    this.verifyResultsByCmd = new Map(); // spec -> { passed, exitCode, seq, cwd }
    this.touchedFiles = new Set(); // files modified during this session
    this.turnWorkspaces = new Map();
    this.touchedFilesByTurn = new Map(); // turnId -> Map<absolute path, last observed fingerprint>
    this.lastUserPrompt = "";
    this.sessionBaseSnapshot = null;
    this.turnSnapshots = new Map(); // turnId -> GitSnapshot metadata
    this.autoInterruptedTurnId = null;
    this.autoInterruptInFlightTurnId = null;
    this.createdAt = Date.now();

    // Active turn & thread runtime state
    this.threadStatus = "idle";
    this.activeTurnId = null;
    this.lastCompletedTurnId = null;
    this.completedTurnIds = new Set();
    this.turnEndWaiters = new Map(); // turnId -> Set<resolveFn>
    this.turnStatus = "idle"; // idle | inProgress | completed | interrupted | failed
    this.turnStartedAt = null;
    this.turnCompletedAt = null;
    this.lastActivityAt = null;
    this.stallAlerted = false;
    this.turnError = null;
    this.turnHistory = []; // [{ turnId, status, startedAt, completedAt }]
    this.tokenUsage = null;
    this.contextPressureAlerted = false;
    this.compactionCount = 0;
    this.rotateRecommendedAlerted = false;
    this._lastCompactionDedup = { source: null, turnId: null, itemId: null, ts: 0 };
    this.failureSignals = []; // structured records for post-turn harness learning

    // Telemetry buffers
    this.itemsById = new Map();
    this.activeItemId = null;
    this.activeItemStartedAt = null;
    this.plan = null; // { explanation, steps, updatedAt }
    this.lastPlanSignature = null;
    this.reasoningSummaries = []; // completed or rolling chunks
    this.currentReasoningText = "";
    this.agentMessages = []; // completed assistant messages (up to 40, full text)
    this.conversationMessages = []; // chronological user + assistant transcript (up to 60)
    this.currentAgentMessage = "";
    this.commands = []; // recent command summaries
    this.commandsById = new Map();
    this.fileChangeCounts = new Map(); // path -> count in current turn
    this.diffText = "";
    this.diffHash = "";
    this.diffStats = { files: [], addedLines: 0, removedLines: 0, totalChangedLines: 0 };
    this.nextDiffAlertThreshold = this.maxDiffLines;
    this.autoApprovedLog = [];

    // Loop & smell detection state
    this.consecutiveFailures = 0;
    this.lastFailedCommandSig = null;
    this.sameCommandFailStreak = 0;
    this.consecutiveReadOnlyChecks = 0;
    this.readOnlyRepeatCounts = new Map(); // `${sig}::${outputHash}` -> repeat count
    this.maxIdenticalReadOnlyRepeats =
      Number(config.maxIdenticalReadOnlyRepeats) || 3;
    this.readOnlyHintInterval = Number(config.readOnlyHintInterval) || 8;
    this.shortPollTimestamps = [];
    this.shortPollCountInTurn = 0;
    this.shortPollsSinceAlert = 0;
    this.shortPollSignalRecordedInTurn = false;
    this.alertedScopeFiles = new Set();
    this.alertedSmells = new Set();
    this.recordedGuardHits = new Set(); // `${turnId}:${lessonId}`
    this.alertedLoopCount = 0;

    // Event ring buffer + wake queue
    this.seq = 0;
    this.events = [];
    this.maxEvents = 250;
    this.unackedTriggers = []; // [{ reason, detail, ts, seq }]
    this.pendingRequests = new Map(); // requestId -> PendingRequest
    this.rpcIdToRequestId = new Map();
    this.waiters = new Set(); // active codex_watch promises
  }

  resetTurnTelemetry(turnId) {
    if (!this.touchedFilesByTurn.has(turnId)) this.touchedFilesByTurn.set(turnId, new Map());
    this.activeTurnId = turnId;
    this.turnStatus = "inProgress";
    this.turnStartedAt = Date.now();
    this.lastActivityAt = Date.now();
    this.stallAlerted = false;
    this.turnCompletedAt = null;
    this.turnError = null;
    this.activeItemId = null;
    this.activeItemStartedAt = null;
    this.autoInterruptedTurnId = null;
    this.autoInterruptInFlightTurnId = null;
    this.planApprovedForTurnId = null;
    this.lastPlanSignature = null;
    this.currentReasoningText = "";
    this.currentAgentMessage = "";
    this.consecutiveFailures = 0;
    this.lastFailedCommandSig = null;
    this.sameCommandFailStreak = 0;
    this.consecutiveReadOnlyChecks = 0;
    this.readOnlyRepeatCounts.clear();
    this.shortPollTimestamps = [];
    this.shortPollCountInTurn = 0;
    this.shortPollsSinceAlert = 0;
    this.shortPollSignalRecordedInTurn = false;
    this.fileChangeCounts.clear();
    this.alertedScopeFiles.clear();
    this.alertedSmells.clear();
    this.recordedGuardHits.clear();
    this.alertedLoopCount = 0;
    this.nextDiffAlertThreshold = this.maxDiffLines;
    // Clear stale turn completion triggers from earlier turns
    this.unackedTriggers = this.unackedTriggers.filter(
      (t) =>
        t.reason !== "turn_completed" &&
        t.reason !== "turn_interrupted" &&
        t.reason !== "turn_failed",
    );
  }

  /**
   * Hydrate monitor state from an existing daemon turn when attaching mid-flight.
   * Ensures activeTurnId, turnStatus, and active commandExecution are immediately known
   * so the first interrupt/steer cleanly targets the running turn.
   */
  hydrateTurn(turn) {
    if (!turn?.id) return;
    const status = turn.status || "idle";
    const startedMs = turn.startedAt ? turn.startedAt * 1000 : Date.now();
    const completedMs = turn.completedAt ? turn.completedAt * 1000 : null;

    if (status === "inProgress") {
      this.resetTurnTelemetry(turn.id);
      this.turnStartedAt = startedMs;
      this.lastActivityAt = Date.now();
    } else {
      this.turnStatus = status;
      this.lastCompletedTurnId = turn.id;
      this.completedTurnIds.add(turn.id);
      this.turnStartedAt = startedMs;
      this.turnCompletedAt = completedMs;
      this.turnError = turn.error || null;
    }

    const items = Array.isArray(turn.items) ? turn.items : [];
    for (const item of items) {
      if (!item?.id) continue;
      this._storeItem(item);
      if (item.status === "inProgress") {
        this.activeItemId = item.id;
        this.activeItemStartedAt = Date.now();
      }
      if (item.type === "commandExecution") {
        const entry = {
          itemId: item.id,
          command: item.command,
          cwd: item.cwd || this.cwd,
          status: item.status || "completed",
          exitCode: item.exitCode ?? null,
          durationMs: item.durationMs ?? null,
          outputTail: truncateTail(item.aggregatedOutput || "", 4000),
          startedAt: startedMs,
          completedAt: item.status === "inProgress" ? null : completedMs,
        };
        this._pushCommandEntry(entry);
      } else if (item.type === "reasoning") {
        const text = Array.isArray(item.summary)
          ? item.summary.join("\n")
          : String(item.summary || "");
        if (text.trim()) {
          this.reasoningSummaries.push({
            itemId: item.id,
            ts: Date.now(),
            text: text.trim(),
          });
          if (this.reasoningSummaries.length > 20) this.reasoningSummaries.shift();
        }
      } else if (item.type === "userMessage") {
        const rawText = Array.isArray(item.content)
          ? item.content
              .filter((c) => c?.type === "text" && c.text)
              .map((c) => c.text)
              .join("\n")
          : String(item.text || "");
        if (rawText.trim()) {
          this.recordUserMessage(rawText.trim(), turn.id, item.id);
        }
      } else if (item.type === "agentMessage" && item.text) {
        this._recordAssistantMessage({
          itemId: item.id,
          phase: item.phase || null,
          turnId: turn.id,
          text: String(item.text).trim(),
        });
      } else if (item.type === "plan" && item.text) {
        this.plan = {
          explanation: String(item.text).trim(),
          steps: [],
          turnId: turn.id,
          updatedAt: Date.now(),
        };
      }
    }

    this.recordEvent("turn_hydrated", {
      turnId: turn.id,
      status,
      activeItemId: this.activeItemId,
      itemCount: items.length,
    });
  }

  /**
   * Wait specifically for `targetTurnId` to emit turn/completed.
   * Resolves true if observed complete, false on timeout.
   */
  waitForTurnEnd(targetTurnId, timeoutMs = 5000) {
    if (!targetTurnId || this.completedTurnIds.has(targetTurnId)) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (completed) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.turnEndWaiters.get(targetTurnId);
        if (set) {
          set.delete(done);
          if (set.size === 0) this.turnEndWaiters.delete(targetTurnId);
        }
        resolve(completed);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      let set = this.turnEndWaiters.get(targetTurnId);
      if (!set) {
        set = new Set();
        this.turnEndWaiters.set(targetTurnId, set);
      }
      set.add(done);
    });
  }

  _resolveTurnEndWaiters(turnId) {
    if (!turnId) return;
    this.completedTurnIds.add(turnId);
    if (this.completedTurnIds.size > 100) {
      const oldest = this.completedTurnIds.values().next().value;
      this.completedTurnIds.delete(oldest);
    }
    const set = this.turnEndWaiters.get(turnId);
    if (set) {
      for (const fn of [...set]) fn(true);
      this.turnEndWaiters.delete(turnId);
    }
  }

  _isStaleTurnNotification(params) {
    const incomingTurnId = params?.turnId;
    if (!incomingTurnId || !this.activeTurnId) return false;
    return incomingTurnId !== this.activeTurnId;
  }

  recordFailureSignal(kind, detail = {}) {
    const entry = {
      ts: Date.now(),
      turnId: this.activeTurnId || this.lastCompletedTurnId,
      kind,
      detail,
    };
    this.failureSignals.push(entry);
    if (this.failureSignals.length > 50) {
      this.failureSignals.shift();
    }
    return entry;
  }

  markActivity() {
    this.lastActivityAt = Date.now();
    this.stallAlerted = false;
  }

  recordEvent(type, data = {}) {
    this.seq += 1;
    const entry = { seq: this.seq, ts: Date.now(), type, ...data };
    this.events.push(entry);
    if (this.events.length > this.maxEvents) {
      this.events.shift();
    }
    return entry;
  }

  pushTrigger(reason, detail = {}) {
    const trigger = {
      seq: ++this.seq,
      ts: Date.now(),
      reason,
      detail,
    };
    this.unackedTriggers.push(trigger);
    this._notifyWaiters(reason);
  }

  _storeItem(item) {
    if (!item?.id) return;
    // Cap retained aggregatedOutput so long sessions do not leak megabytes in itemsById
    const safeItem =
      typeof item.aggregatedOutput === "string" && item.aggregatedOutput.length > 4000
        ? { ...item, aggregatedOutput: truncateTail(item.aggregatedOutput, 4000) }
        : item;
    this.itemsById.set(item.id, safeItem);
    if (this.itemsById.size > 120) {
      const protectedIds = new Set();
      if (this.activeItemId) protectedIds.add(this.activeItemId);
      for (const req of this.pendingRequests.values()) {
        if (req.itemId) protectedIds.add(req.itemId);
      }
      for (const id of this.itemsById.keys()) {
        if (this.itemsById.size <= 100) break;
        if (protectedIds.has(id)) continue;
        this.itemsById.delete(id);
      }
    }
  }

  _pushCommandEntry(cmdEntry) {
    this.commandsById.set(cmdEntry.itemId, cmdEntry);
    this.commands.push(cmdEntry);
    while (this.commands.length > 40) {
      const evicted = this.commands.shift();
      if (evicted?.itemId && evicted.itemId !== this.activeItemId) {
        this.commandsById.delete(evicted.itemId);
      }
    }
  }

  recordUserMessage(text, turnId = null, itemId = null) {
    const clean = String(text || "").trim();
    if (!clean) return;
    const id = itemId || `usr_${crypto.randomUUID()}`;
    if (this.conversationMessages.some((m) => m.id === id)) return;
    const tid = turnId || this.activeTurnId;
    if (itemId && tid) {
      const local = this.conversationMessages.find(m => m.turnId === tid && m.role === "user" && m.id.startsWith("usr_") && m.text === clean.slice(0, 16000));
      if (local) {
        local.id = itemId;
        return;
      }
    }
    this.conversationMessages.push({
      id,
      role: "user",
      phase: "user",
      turnId: turnId || this.activeTurnId || null,
      ts: Date.now(),
      text: clean.slice(0, 16000),
    });
    if (this.conversationMessages.length > 60) {
      this.conversationMessages.shift();
    }
  }

  _recordAssistantMessage({ itemId, phase = null, turnId = null, text }) {
    const clean = String(text || "").trim();
    if (!clean) return;
    const id = itemId || `msg_${Date.now()}_${this.seq + 1}`;
    const bounded = clean.slice(0, 32000);
    if (!this.agentMessages.some((m) => m.itemId === id)) {
      this.agentMessages.push({
        itemId: id,
        phase,
        turnId: turnId || this.activeTurnId || null,
        ts: Date.now(),
        text: bounded,
      });
      if (this.agentMessages.length > 40) {
        this.agentMessages.shift();
      }
    }
    if (!this.conversationMessages.some((m) => m.id === id)) {
      this.conversationMessages.push({
        id,
        role: "assistant",
        phase,
        turnId: turnId || this.activeTurnId || null,
        ts: Date.now(),
        text: bounded,
      });
      if (this.conversationMessages.length > 60) {
        this.conversationMessages.shift();
      }
    }
  }

  recordTouchedFiles(paths, turnId = this.activeTurnId, written = false, repoRelative = false) {
    if (!turnId) return;
    const workspace = this.turnWorkspaces.get(turnId) ?? this.turnSnapshots.get(turnId);
    if (!this.touchedFilesByTurn.has(turnId)) this.touchedFilesByTurn.set(turnId, new Map());
    const files = this.touchedFilesByTurn.get(turnId);
    const cwd = workspace?.cwd || this.cwd;
    for (const p of paths) {
      const base = repoRelative && workspace?.repoRoot ? workspace.repoRoot : cwd;
      const abs = path.resolve(base, p);
      this.touchedFiles.add(p);
      if (!files.has(abs)) files.set(abs, undefined);
      if (written) files.set(abs, capturePathFingerprint(workspace, abs));
    }
  }

  rollbackTurnIds(turnId) {
    const ids = [...this.touchedFilesByTurn.keys()];
    const index = turnId ? ids.indexOf(turnId) : 0;
    return index < 0 ? [] : ids.slice(index);
  }

  getTouchedFilesForTurn(turnId) {
    return [...new Set(this.rollbackTurnIds(turnId).flatMap(id => [...this.touchedFilesByTurn.get(id).keys()]))];
  }

  restoreOptions(turnId) {
    const expectedContents = new Map();
    for (const id of this.rollbackTurnIds(turnId)) {
      for (const [file, fingerprint] of this.touchedFilesByTurn.get(id)) {
        expectedContents.set(file, fingerprint);
      }
    }
    return {
      worktreePath: this.worktreeInfo?.cleanedUp ? null : this.worktreeInfo?.worktreePath,
      touchedPaths: this.getTouchedFilesForTurn(turnId),
      expectedContents,
    };
  }

  isPlanGateBlocking() {
    if (!this.requirePlanApproval) return false;
    return !this.activeTurnId || this.planApprovedForTurnId !== this.activeTurnId;
  }

  markPlanApproved(turnId = null) {
    const tid = turnId || this.activeTurnId;
    if (tid) {
      this.planApprovedForTurnId = tid;
    }
  }

  confirmAutoInterrupt(turnId, succeeded, error = null) {
    if (succeeded) {
      this.autoInterruptedTurnId = turnId;
      if (this.autoInterruptInFlightTurnId === turnId) {
        this.autoInterruptInFlightTurnId = null;
      }
    } else {
      if (this.autoInterruptInFlightTurnId === turnId) {
        this.autoInterruptInFlightTurnId = null;
      }
      if (this.autoInterruptedTurnId === turnId) {
        this.autoInterruptedTurnId = null;
      }
      this.recordEvent("watchdog_auto_interrupt_failed", { turnId, error });
    }
  }

  invalidateStalePendingRequests(reason = "transport_disconnected") {
    const cleared = [];
    for (const [reqId, req] of [...this.pendingRequests.entries()]) {
      this.pendingRequests.delete(reqId);
      this.rpcIdToRequestId.delete(req.rpcId);
      cleared.push(reqId);
    }
    if (cleared.length > 0) {
      this.unackedTriggers = this.unackedTriggers.filter(
        (t) => !cleared.includes(t.detail?.requestId),
      );
      this.recordEvent("pending_requests_invalidated", {
        reason,
        requestIds: cleared,
      });
      this._emitStateChange("pending_invalidated");
    }
    return cleared;
  }

  _emitAnomaly(detail) {
    const shouldBrake =
      this.turnStatus === "inProgress" &&
      Boolean(this.activeTurnId) &&
      this.autoInterruptOn.has(detail.anomalyType) &&
      this.autoInterruptedTurnId !== this.activeTurnId &&
      this.autoInterruptInFlightTurnId !== this.activeTurnId &&
      Boolean(this.onAutoInterrupt);

    if (shouldBrake) {
      const targetTurnId = this.activeTurnId;
      this.autoInterruptInFlightTurnId = targetTurnId;
      detail.autoInterruptRequested = true;
      detail.autoInterrupted = true;
      this.recordEvent("watchdog_auto_interrupt", {
        turnId: targetTurnId,
        anomalyType: detail.anomalyType,
      });
      try {
        const res = this.onAutoInterrupt({
          threadId: this.threadId,
          turnId: targetTurnId,
          anomaly: detail,
        });
        // If callback is synchronous (returns non-Promise), confirm immediately;
        // async callbacks confirm/clear via monitor.confirmAutoInterrupt(turnId, ok).
        if (!res || typeof res.then !== "function") {
          this.confirmAutoInterrupt(targetTurnId, true);
        }
      } catch {
        this.confirmAutoInterrupt(targetTurnId, false);
        detail.autoInterrupted = false;
      }
    } else {
      detail.autoInterruptRequested = false;
      detail.autoInterrupted = false;
    }

    this.pushTrigger("anomaly", detail);
  }

  setVerifyContract({
    verifyCommands = undefined,
    maxVerifyRetries = undefined,
    structuredDelivery = undefined,
  } = {}) {
    if (Array.isArray(verifyCommands)) {
      this.verifyCommands = verifyCommands
        .map((c) => String(c || "").trim())
        .filter(Boolean);
    }
    if (maxVerifyRetries !== undefined) {
      this.maxVerifyRetries = Math.max(0, Math.min(3, Number(maxVerifyRetries)));
    }
    if (structuredDelivery !== undefined) {
      this.structuredDelivery = Boolean(structuredDelivery);
    }
    this.verifyRetryCount = 0;
    this.lastFileChangeSeq = 0;
    this.verifyResultsByCmd.clear();
  }

  getMissingVerifyCommands() {
    if (!this.verifyCommands || this.verifyCommands.length === 0) return [];
    const missing = [];
    for (const spec of this.verifyCommands) {
      const rec = this.verifyResultsByCmd.get(spec);
      const valid =
        rec?.passed === true &&
        rec.seq > 0 &&
        (this.lastFileChangeSeq === 0 || rec.seq > this.lastFileChangeSeq);
      if (!valid) {
        missing.push(spec);
      }
    }
    return missing;
  }

  getCompletionGateStatus() {
    if (!this.verifyCommands || this.verifyCommands.length === 0) return null;
    const missingCommands = this.getMissingVerifyCommands();
    return {
      enabled: true,
      verifyCommands: [...this.verifyCommands],
      passed: missingCommands.length === 0,
      missingCommands,
      retryCount: this.verifyRetryCount,
      maxVerifyRetries: this.maxVerifyRetries,
      retriesExhausted:
        missingCommands.length > 0 &&
        this.verifyRetryCount >= this.maxVerifyRetries,
    };
  }

  _notifyGuardHit(lessonId, guardType, detail = {}) {
    if (!lessonId) return;
    const hitKey = `${this.activeTurnId || "idle"}:${lessonId}:${guardType}`;
    if (this.recordedGuardHits.has(hitKey)) return;
    this.recordedGuardHits.add(hitKey);
    if (this.onHarnessGuardHit) {
      this.onHarnessGuardHit({
        threadId: this.threadId,
        cwd: this.cwd,
        lessonId,
        guardType,
        detail,
      });
    }
  }

  _emitStateChange(reason) {
    if (this.onStateChange) {
      this.onStateChange({ threadId: this.threadId, reason });
    }
  }

  _notifyWaiters(reason) {
    for (const waiter of [...this.waiters]) {
      if (
        !waiter.wakeOn ||
        waiter.wakeOn.has(reason) ||
        (reason === "plan_approval" && waiter.wakeOn.has("plan_ready"))
      ) {
        waiter.wake(reason);
      }
    }
  }

  /**
   * Process an incoming ServerNotification routed to this thread.
   */
  handleNotification(method, params) {
    if (
      method !== "thread/status/changed" &&
      method !== "serverRequest/resolved"
    ) {
      this.markActivity();
    }
    switch (method) {
      case "thread/status/changed": {
        this.threadStatus = params?.status?.type || params?.status || this.threadStatus;
        this.recordEvent("thread_status", { status: this.threadStatus });
        this._emitStateChange("thread_status");
        break;
      }

      case "thread/compacted": {
        this._recordCompaction({
          source: "thread/compacted",
          turnId: params?.turnId || this.activeTurnId,
        });
        break;
      }

      case "thread/tokenUsage/updated": {
        const tu = params?.tokenUsage;
        if (tu) {
          const lastTotal = tu.last?.totalTokens ?? null;
          const totalTokens = tu.total?.totalTokens ?? null;
          const windowSize = tu.modelContextWindow ?? null;
          const fillPercent =
            lastTotal && windowSize
              ? Math.round((lastTotal / windowSize) * 1000) / 10
              : null;
          this.tokenUsage = {
            lastTotalTokens: lastTotal,
            totalTokens,
            modelContextWindow: windowSize,
            fillPercent,
            updatedAt: Date.now(),
          };
          const pressure = this.shouldCompactContext(this.tokenUsage);
          if (pressure.triggered && !this.contextPressureAlerted) {
            this.contextPressureAlerted = true;
            const thresholdDesc =
              pressure.reason === "tokens"
                ? `>= ${this.autoCompactMaxTokens} token cap`
                : pressure.reason === "percent_and_tokens"
                  ? `>= ${this.autoCompactPercent}% and >= ${this.autoCompactMaxTokens} token cap`
                  : `>= ${this.autoCompactPercent}% threshold`;
            const detail = {
              anomalyType: "context_pressure",
              triggerReason: pressure.reason,
              fillPercent,
              lastTotalTokens: lastTotal,
              modelContextWindow: windowSize,
              autoCompactPercent: this.autoCompactPercent,
              autoCompactMaxTokens: this.autoCompactMaxTokens,
              message: `Codex context reached ${lastTotal}/${windowSize} tokens (${fillPercent ?? "?"}%, ${thresholdDesc}). Compact in-place or rotate to a fresh thread after landing this milestone.`,
            };
            this.recordEvent("anomaly_context_pressure", detail);
            this.pushTrigger("anomaly", detail);
          }
        }
        break;
      }

      case "turn/started": {
        const turnId = params?.turn?.id || params?.turnId;
        if (turnId && this.completedTurnIds.has(turnId)) {
          this.recordEvent("stale_turn_started_ignored", { turnId });
          break;
        }
        if (turnId && turnId !== this.activeTurnId) {
          this.resetTurnTelemetry(turnId);
        } else {
          this.turnStatus = "inProgress";
          if (!this.turnStartedAt) this.turnStartedAt = Date.now();
        }
        this.recordEvent("turn_started", { turnId: this.activeTurnId });
        this._emitStateChange("turn_started");
        break;
      }

      case "turn/plan/updated": {
        if (this._isStaleTurnNotification(params)) break;
        const steps = Array.isArray(params?.plan) ? params.plan : [];
        const explanation = params?.explanation || null;
        this.plan = {
          explanation,
          steps,
          turnId: params?.turnId || this.activeTurnId,
          updatedAt: Date.now(),
        };
        const sig = JSON.stringify({
          explanation,
          steps: steps.map((s) => s.step),
        });
        this.recordEvent("plan_updated", {
          stepCount: steps.length,
          explanation,
        });
        if (steps.length > 0 && sig !== this.lastPlanSignature) {
          this.lastPlanSignature = sig;
          if (this.mode !== "autonomous") {
            this.pushTrigger("plan_ready", {
              explanation,
              steps,
            });
          }
        }
        break;
      }

      case "turn/diff/updated": {
        if (this._isStaleTurnNotification(params)) break;
        const diff = params?.diff || "";
        const nextHash = computeDiffHash(diff);
        if (nextHash && nextHash !== this.diffHash) {
          this.lastFileChangeSeq = this.seq + 1;
        }
        const previousSections = new Map(splitUnifiedDiffByFile(this.diffTurnId === params.turnId ? this.diffText : "").map(s => [s.file, s.lines.join("\n")]));
        for (const section of splitUnifiedDiffByFile(diff)) {
          if (section.lines.join("\n") !== previousSections.get(section.file)) {
            this.recordTouchedFiles(section.paths, params.turnId || this.activeTurnId, true, true);
          }
        }
        this.diffTurnId = params.turnId || this.activeTurnId;
        this.diffText = diff;
        this.diffHash = nextHash;
        this.diffStats = parseUnifiedDiffStats(diff);
        this.consecutiveReadOnlyChecks = 0;
        this.readOnlyRepeatCounts.clear();
        this.recordEvent("diff_updated", {
          files: this.diffStats.files,
          addedLines: this.diffStats.addedLines,
          removedLines: this.diffStats.removedLines,
        });
        this._checkScopeViolations(this.diffStats.files, "diff_updated");
        this._checkLargeDiff();
        this._checkDiffSmells(diff);
        break;
      }

      case "item/started": {
        if (this._isStaleTurnNotification(params)) break;
        const item = params?.item;
        if (!item?.id) break;
        this._storeItem(item);
        this.activeItemId = item.id;
        this.activeItemStartedAt = Date.now();
        this.recordEvent("item_started", {
          itemId: item.id,
          itemType: item.type,
        });

        if (item.type === "commandExecution") {
          const cmdEntry = {
            itemId: item.id,
            command: item.command,
            cwd: item.cwd || this.cwd,
            status: item.status || "inProgress",
            exitCode: null,
            durationMs: null,
            outputTail: "",
            startedAt: Date.now(),
            completedAt: null,
          };
          this._pushCommandEntry(cmdEntry);
        } else if (item.type === "fileChange") {
          const paths = extractFilePathsFromChangeItem(item);
          this.recordTouchedFiles(paths, params?.turnId || this.activeTurnId);
          this._checkScopeViolations(paths, "file_change_started");
        }
        break;
      }

      case "item/reasoning/summaryPartAdded": {
        if (this._isStaleTurnNotification(params)) break;
        if (this.currentReasoningText) {
          this.currentReasoningText += "\n";
        }
        break;
      }

      case "item/reasoning/summaryTextDelta": {
        if (this._isStaleTurnNotification(params)) break;
        const delta = params?.delta || "";
        if (delta) {
          this.currentReasoningText = truncateTail(
            this.currentReasoningText + delta,
            4000,
          );
        }
        break;
      }

      case "item/agentMessage/delta": {
        if (this._isStaleTurnNotification(params)) break;
        const delta = params?.delta || "";
        if (delta) {
          this.currentAgentMessage = truncateTail(
            this.currentAgentMessage + delta,
            48000,
          );
        }
        break;
      }

      case "item/commandExecution/outputDelta": {
        if (this._isStaleTurnNotification(params)) break;
        const itemId = params?.itemId;
        const delta = params?.delta || "";
        const entry = this.commandsById.get(itemId);
        if (entry && delta) {
          entry.outputTail = truncateTail(entry.outputTail + delta, 4000);
        }
        break;
      }

      case "item/fileChange/patchUpdated": {
        if (this._isStaleTurnNotification(params)) break;
        const itemId = params?.itemId;
        const existing = this.itemsById.get(itemId) || { id: itemId, type: "fileChange" };
        const updated = { ...existing, changes: params?.changes || existing.changes || [] };
        this._storeItem(updated);
        const paths = extractFilePathsFromChangeItem(updated);
        this.recordTouchedFiles(paths, params?.turnId || this.activeTurnId);
        this._checkScopeViolations(paths, "file_patch_updated");
        break;
      }

      case "item/completed": {
        if (this._isStaleTurnNotification(params)) break;
        const item = params?.item;
        if (!item?.id) break;
        this._storeItem(item);
        if (this.activeItemId === item.id) {
          this.activeItemId = null;
          this.activeItemStartedAt = null;
        }
        this.recordEvent("item_completed", {
          itemId: item.id,
          itemType: item.type,
          status: item.status || "completed",
        });

        if (item.type === "reasoning") {
          const summaryText = Array.isArray(item.summary)
            ? item.summary.join("\n")
            : String(item.summary || this.currentReasoningText || "");
          if (summaryText.trim()) {
            this.reasoningSummaries.push({
              itemId: item.id,
              ts: Date.now(),
              text: summaryText.trim(),
            });
            if (this.reasoningSummaries.length > 20) {
              this.reasoningSummaries.shift();
            }
          }
          this.currentReasoningText = "";
        } else if (item.type === "plan") {
          const text = String(item.text || "").trim();
          if (text) {
            const sig = `plan_item:${text}`;
            if (sig !== this.lastPlanSignature) {
              this.lastPlanSignature = sig;
              this.plan = {
                explanation: text,
                steps: this.plan?.steps || [],
                turnId: params?.turnId || this.activeTurnId,
                updatedAt: Date.now(),
              };
              if (this.mode !== "autonomous") {
                this.pushTrigger("plan_ready", {
                  planText: text,
                });
              }
            }
          }
        } else if (item.type === "userMessage") {
          const rawText = Array.isArray(item.content)
            ? item.content
                .filter((c) => c?.type === "text" && c.text)
                .map((c) => c.text)
                .join("\n")
            : String(item.text || "");
          if (rawText.trim()) {
            this.recordUserMessage(rawText.trim(), params?.turnId || this.activeTurnId, item.id);
          }
        } else if (item.type === "agentMessage") {
          const text = String(item.text || this.currentAgentMessage || "").trim();
          if (text) {
            this._recordAssistantMessage({
              itemId: item.id,
              phase: item.phase || null,
              turnId: params?.turnId || this.activeTurnId,
              text,
            });
          }
          this.currentAgentMessage = "";
        } else if (item.type === "commandExecution") {
          const entry = this.commandsById.get(item.id) || {
            itemId: item.id,
            command: item.command,
            cwd: item.cwd || this.cwd,
          };
          entry.status = item.status || "completed";
          entry.exitCode = item.exitCode ?? null;
          entry.durationMs = item.durationMs ?? null;
          entry.completedAt = Date.now();
          if (item.aggregatedOutput) {
            entry.outputTail = truncateTail(item.aggregatedOutput, 4000);
          }
          if (!this.commandsById.has(item.id)) {
            this._pushCommandEntry(entry);
          }
          // P1-4: record BOTH pass and fail results (failure immediately invalidates prior pass)
          // and require command cwd to be inside workspace when present.
          if (
            this.verifyCommands.length > 0 &&
            entry.exitCode !== null &&
            entry.exitCode !== undefined
          ) {
            const cwdMatches =
              !entry.cwd || !this.cwd || isPathInsideRoot(entry.cwd, this.cwd);
            if (cwdMatches) {
              for (const spec of this.verifyCommands) {
                if (commandMatchesVerifySpec(entry.command, spec)) {
                  this.verifyResultsByCmd.set(spec, {
                    passed: entry.exitCode === 0,
                    exitCode: entry.exitCode,
                    seq: this.seq,
                    cwd: entry.cwd || this.cwd,
                  });
                }
              }
            }
          }
          this._checkCommandLoop(entry);
          const pollCheck = classifyShortPollCommand(
            entry.command,
            entry.durationMs,
            this.shortPollThresholdMs,
          );
          if (pollCheck.isShortPoll) {
            this._recordShortPoll(pollCheck.sample, pollCheck.durationMs);
          }
        } else if (item.type === "sleep") {
          const ms = Number(item.durationMs);
          if (
            this.shortPollThresholdMs > 0 &&
            Number.isFinite(ms) &&
            ms > 0 &&
            ms < this.shortPollThresholdMs
          ) {
            this._recordShortPoll(`sleep(${Math.round(ms / 1000)}s)`, ms);
          }
        } else if (item.type === "dynamicToolCall" || item.type === "mcpToolCall") {
          const toolName = String(item.tool || "").toLowerCase();
          if (
            this.shortPollThresholdMs > 0 &&
            (toolName === "sleep" || toolName === "wait")
          ) {
            const rawArgs =
              item.arguments && typeof item.arguments === "object"
                ? item.arguments
                : {};
            const ms = Number(
              rawArgs.duration_ms ??
                rawArgs.durationMs ??
                rawArgs.yield_time_ms ??
                rawArgs.yieldTimeMs ??
                item.durationMs,
            );
            if (Number.isFinite(ms) && ms > 0 && ms < this.shortPollThresholdMs) {
              this._recordShortPoll(`${toolName}(${ms}ms)`, ms);
            }
          }
        } else if (item.type === "fileChange") {
          this.consecutiveReadOnlyChecks = 0;
          this.readOnlyRepeatCounts.clear();
          this.shortPollTimestamps = [];
          this.shortPollCountInTurn = 0;
          this.shortPollsSinceAlert = 0;
          this.shortPollSignalRecordedInTurn = false;
          this.lastFileChangeSeq = this.seq;
          const paths = extractFilePathsFromChangeItem(item);
          this.recordTouchedFiles(paths, params?.turnId || this.activeTurnId, item.status !== "failed" && item.status !== "declined");
          this._checkScopeViolations(paths, "file_change_completed");
          this._checkEditThrash(paths);
        } else if (item.type === "contextCompaction") {
          this._recordCompaction({
            source: "contextCompaction",
            itemId: item.id,
            turnId: params?.turnId || this.activeTurnId,
          });
        }
        break;
      }

      case "turn/completed": {
        const turn = params?.turn || {};
        let status = turn.status || "completed";
        let turnError = turn.error || null;
        const turnId = turn.id || this.activeTurnId;
        const completedAt = Date.now();

        this.turnHistory.push({
          turnId,
          status,
          startedAt: this.turnStartedAt,
          completedAt,
          error: turn.error || null,
        });
        if (this.turnHistory.length > 30) this.turnHistory.shift();

        // Always unblock any caller explicitly waiting on this specific turnId
        this._resolveTurnEndWaiters(turnId);

        // CRITICAL: Never let a late completion from an old turn clobber a newer active turn!
        if (this.activeTurnId && turnId && turnId !== this.activeTurnId) {
          this.recordEvent("stale_turn_completed_ignored", {
            staleTurnId: turnId,
            staleStatus: status,
            activeTurnId: this.activeTurnId,
          });
          break;
        }

        // Parse optional structured delivery JSON if present on latest agent message
        const finalMsg =
          this.agentMessages[this.agentMessages.length - 1]?.text ||
          this.currentAgentMessage ||
          "";
        const parsedDelivery = tryParseStructuredDelivery(finalMsg);
        if (parsedDelivery) {
          this.lastStructuredDelivery = parsedDelivery;
        }

        // Completion Gate (Zero-token verification bounce):
        // If verifyCommands were declared and any command has NOT passed AFTER the last fileChange,
        // silently bounce Codex back to run & pass verification (up to maxVerifyRetries) without waking Antigravity!
        if (status === "completed" && this.verifyCommands.length > 0) {
          const missingCommands = this.getMissingVerifyCommands();
          if (
            missingCommands.length > 0 &&
            this.verifyRetryCount < this.maxVerifyRetries &&
            this.onCompletionGateReject
          ) {
            this.verifyRetryCount += 1;
            const gateDetail = {
              turnId,
              missingCommands,
              attempt: this.verifyRetryCount,
              maxVerifyRetries: this.maxVerifyRetries,
              lastFileChangeSeq: this.lastFileChangeSeq,
            };
            this.recordEvent("completion_gate_rejected", gateDetail);
            this.recordFailureSignal("completion_gate_rejected", {
              ...gateDetail,
              message: `Attempted to complete without passing verification command(s) after final edit: ${missingCommands.join(", ")}`,
            });
            // Stay logically inProgress so active codex_watch keeps waiting silently during the auto-bounce
            this.turnStatus = "inProgress";
            this.lastCompletedTurnId = turnId;
            if (this.activeTurnId === turnId) {
              this.activeTurnId = null;
            }
            this.activeItemId = null;
            this.activeItemStartedAt = null;
            this._emitStateChange("completion_gate_rejected");
            try {
              this.onCompletionGateReject({
                threadId: this.threadId,
                ...gateDetail,
              });
            } catch (err) {
              this.turnStatus = "failed";
              this.turnError = err.message;
              this.turnCompletedAt = completedAt;
              this.pushTrigger("turn_failed", { turnId, error: this.turnError });
            }
            break;
          }
          if (missingCommands.length) {
            status = "failed";
            turnError = "Verification failed: " + missingCommands.join(", ");
            Object.assign(this.turnHistory.at(-1), { status, error: turnError });
          }
        }

        this.turnStatus = status;
        this.turnCompletedAt = completedAt;
        this.turnError = turnError;
        this.lastCompletedTurnId = turnId;
        if (this.activeTurnId === turnId) {
          this.activeTurnId = null;
        }
        this.activeItemId = null;
        this.activeItemStartedAt = null;

        this.recordEvent(status === "failed" ? "turn_failed" : "turn_completed", { turnId, status, error: this.turnError });

        const reason =
          status === "interrupted"
            ? "turn_interrupted"
            : status === "failed"
              ? "turn_failed"
              : "turn_completed";

        if (status === "interrupted" && turnId && turnId === this.autoInterruptedTurnId) {
          // Anomaly trigger already notified supervisor; still wake explicit turn_interrupted waiters without queuing duplicate noise.
          this._notifyWaiters("turn_interrupted");
        } else {
          this.pushTrigger(reason, { turnId, status, error: this.turnError });
        }
        this._emitStateChange(reason);
        if (this.onTurnCompleted) {
          this.onTurnCompleted({
            threadId: this.threadId,
            turnId,
            status,
            error: this.turnError,
          });
        }
        break;
      }

      case "serverRequest/resolved": {
        const rpcId = params?.requestId;
        const reqKey = this.rpcIdToRequestId.get(rpcId);
        if (reqKey) {
          this.pendingRequests.delete(reqKey);
          this.rpcIdToRequestId.delete(rpcId);
          this.recordEvent("server_request_resolved_externally", {
            requestId: reqKey,
            rpcId,
          });
          if (this.onRequestResolved) {
            this.onRequestResolved(reqKey);
          }
        }
        break;
      }

      case "error": {
        const errMsg = params?.error?.message || params?.message || JSON.stringify(params);
        this.recordEvent("codex_error", { error: errMsg });
        this.pushTrigger("error", { error: errMsg, willRetry: params?.willRetry ?? false });
        break;
      }

      default:
        break;
    }
  }

  /**
   * Handle an incoming ServerRequest from Codex.
   * Returns { autoHandled: true, response } if watchdog auto-approves in balanced/autonomous mode,
   * or { autoHandled: false, pendingRequest } if supervisor intervention is required.
   */
  handleServerRequest(rpcId, method, params, nextRequestKey) {
    if (method === "item/commandExecution/requestApproval") {
      const risk = classifyCommandRisk({
        command: params?.command,
        cwd: params?.cwd,
        threadCwd: this.cwd,
        networkApprovalContext: params?.networkApprovalContext,
        additionalPermissions: params?.additionalPermissions,
        extraDangerousPatterns: this.extraDangerousPatterns,
        harnessCommandGuards: this.harnessGuards?.commandGuards || [],
      });

      // P1-3 Phase Gate enforcement: block mutating commands until submit_plan is explicitly approved
      if (
        this.isPlanGateBlocking() &&
        !isPlanReadOnlyCommand(params.command)
      ) {
        risk.reasons.push("plan_not_yet_approved");
        risk.highRisk = true;
      }

      const shouldAutoApprove =
        this.mode !== "strict" && !risk.highRisk;

      if (shouldAutoApprove) {
        const logEntry = {
          ts: Date.now(),
          kind: "command_approval",
          command: risk.command,
          cwd: params?.cwd || this.cwd,
          decision: "accept",
        };
        this.autoApprovedLog.push(logEntry);
        if (this.autoApprovedLog.length > 50) this.autoApprovedLog.shift();
        this.recordEvent("auto_approved_command", { command: risk.command });
        return {
          autoHandled: true,
          response: { decision: "accept" },
        };
      }

      const pending = {
        requestId: nextRequestKey,
        rpcId,
        kind: "command_approval",
        method,
        threadId: this.threadId,
        turnId: params?.turnId || this.activeTurnId,
        itemId: params?.itemId || null,
        summary: `Approve command: ${risk.command}`,
        riskReasons: risk.reasons,
        details: {
          command: risk.command,
          cwd: params?.cwd || this.cwd,
          reason: params?.reason || null,
          networkApprovalContext: params?.networkApprovalContext || null,
          additionalPermissions: params?.additionalPermissions || null,
          availableDecisions: params?.availableDecisions || ["accept", "decline", "cancel"],
        },
        createdAt: Date.now(),
      };
      for (const r of risk.reasons || []) {
        const m = String(r).match(/^harness_guard:([^:]+):/);
        if (m) this._notifyGuardHit(m[1], "command", { command: risk.command });
      }
      this._registerPendingRequest(pending, "approval_required");
      return { autoHandled: false, pendingRequest: pending };
    }

    if (method === "item/fileChange/requestApproval") {
      const item = params?.itemId ? this.itemsById.get(params.itemId) : null;
      const paths = extractFilePathsFromChangeItem(item);
      const risk = classifyFileChangeRisk({
        paths,
        grantRoot: params?.grantRoot || null,
        threadCwd: this.cwd,
        allowedPaths: this.allowedPaths,
        harnessForbidPathGuards: this.harnessGuards?.forbidPathGuards || [],
      });

      // P1-3 Phase Gate enforcement: NEVER auto-approve file writes before submit_plan is approved!
      if (this.isPlanGateBlocking()) {
        risk.reasons.push("plan_not_yet_approved");
        risk.highRisk = true;
      }

      const shouldAutoApprove =
        this.mode !== "strict" && !risk.highRisk;

      if (shouldAutoApprove) {
        this.autoApprovedLog.push({
          ts: Date.now(),
          kind: "file_approval",
          paths,
          decision: "accept",
        });
        if (this.autoApprovedLog.length > 50) this.autoApprovedLog.shift();
        this.recordEvent("auto_approved_file_change", { paths });
        return {
          autoHandled: true,
          response: { decision: "accept" },
        };
      }

      const pending = {
        requestId: nextRequestKey,
        rpcId,
        kind: "file_approval",
        method,
        threadId: this.threadId,
        turnId: params?.turnId || this.activeTurnId,
        itemId: params?.itemId || null,
        summary: `Approve file change (${paths.length ? paths.join(", ") : "targets pending"})`,
        riskReasons: risk.reasons,
        details: {
          paths,
          grantRoot: params?.grantRoot || null,
          reason: params?.reason || null,
          changes: item?.changes || null,
        },
        createdAt: Date.now(),
      };
      for (const r of risk.reasons || []) {
        const m = String(r).match(/^harness_forbid_path:([^:]+):/);
        if (m) this._notifyGuardHit(m[1], "forbid_path", { paths });
      }
      this._registerPendingRequest(pending, "approval_required");
      return { autoHandled: false, pendingRequest: pending };
    }

    if (method === "item/permissions/requestApproval") {
      const pending = {
        requestId: nextRequestKey,
        rpcId,
        kind: "permissions_approval",
        method,
        threadId: this.threadId,
        turnId: params?.turnId || this.activeTurnId,
        itemId: params?.itemId || null,
        summary: `Approve extra permissions: ${params?.reason || "permissions escalation"}`,
        riskReasons: ["permissions_escalation"],
        details: params,
        createdAt: Date.now(),
      };
      this._registerPendingRequest(pending, "approval_required");
      return { autoHandled: false, pendingRequest: pending };
    }

    if (method === "item/tool/call") {
      const toolName = params?.tool || "unknown_tool";
      const isSupervisorCall = toolName === "ask_supervisor";
      const isPlanApproval = toolName === "submit_plan";
      const argsObj = params?.arguments ?? {};

      if (isPlanApproval) {
        const stepsArr = Array.isArray(argsObj.steps)
          ? argsObj.steps.map((s) =>
              typeof s === "string"
                ? { step: s, status: "pending" }
                : { step: String(s?.step || s), status: s?.status || "pending" },
            )
          : [];
        this.plan = {
          explanation: argsObj.summary
            ? String(argsObj.summary)
            : "Submitted synchronous implementation blueprint (0 files modified yet).",
          steps: stepsArr,
          filesToModify: Array.isArray(argsObj.filesToModify)
            ? argsObj.filesToModify.map(String)
            : [],
          risks: Array.isArray(argsObj.risks) ? argsObj.risks.map(String) : [],
          verification: Array.isArray(argsObj.verification)
            ? argsObj.verification.map(String)
            : [],
          awaitingApproval: true,
          turnId: params?.turnId || this.activeTurnId,
          updatedAt: Date.now(),
        };
      }

      const pending = {
        requestId: nextRequestKey,
        rpcId,
        kind: isPlanApproval
          ? "plan_approval"
          : isSupervisorCall
            ? "ask_supervisor"
            : "dynamic_tool",
        method,
        threadId: this.threadId,
        turnId: params?.turnId || this.activeTurnId,
        itemId: params?.callId || null,
        summary: isPlanApproval
          ? `Blueprint awaiting approval (${Array.isArray(argsObj.filesToModify) ? argsObj.filesToModify.length : 0} files, ${Array.isArray(argsObj.steps) ? argsObj.steps.length : 0} steps)`
          : isSupervisorCall
            ? `Codex asked supervisor: ${argsObj.question || JSON.stringify(argsObj)}`
            : `Dynamic tool call: ${toolName}`,
        details: {
          tool: toolName,
          callId: params?.callId || null,
          arguments: argsObj,
        },
        createdAt: Date.now(),
      };
      this._registerPendingRequest(
        pending,
        isPlanApproval
          ? "plan_approval"
          : isSupervisorCall
            ? "ask_supervisor"
            : "approval_required",
      );
      return { autoHandled: false, pendingRequest: pending };
    }

    if (method === "item/tool/requestUserInput") {
      const questions = Array.isArray(params?.questions) ? params.questions : [];
      const firstQ = questions[0]?.question || "Codex requested user input";
      const pending = {
        requestId: nextRequestKey,
        rpcId,
        kind: "user_input",
        method,
        threadId: this.threadId,
        turnId: params?.turnId || this.activeTurnId,
        itemId: params?.itemId || null,
        summary: `Codex asked user: ${firstQ}`,
        details: {
          questions,
          isBlocking: params?.isBlocking ?? true,
        },
        createdAt: Date.now(),
      };
      this._registerPendingRequest(pending, "user_input");
      return { autoHandled: false, pendingRequest: pending };
    }

    // Fallback for any unknown server request
    const pending = {
      requestId: nextRequestKey,
      rpcId,
      kind: "server_request",
      method,
      threadId: this.threadId,
      turnId: params?.turnId || this.activeTurnId,
      itemId: params?.itemId || null,
      summary: `Codex server request: ${method}`,
      details: params,
      createdAt: Date.now(),
    };
    this._registerPendingRequest(pending, "approval_required");
    return { autoHandled: false, pendingRequest: pending };
  }

  _registerPendingRequest(pending, wakeReason) {
    this.pendingRequests.set(pending.requestId, pending);
    this.rpcIdToRequestId.set(pending.rpcId, pending.requestId);
    this.recordEvent("pending_request", {
      requestId: pending.requestId,
      kind: pending.kind,
      summary: pending.summary,
    });
    this.pushTrigger(wakeReason, {
      requestId: pending.requestId,
      kind: pending.kind,
      summary: pending.summary,
    });
    this._emitStateChange("pending_request");
  }

  consumePendingRequest(requestId) {
    const req = this.pendingRequests.get(requestId);
    if (!req) return null;
    this.pendingRequests.delete(requestId);
    this.rpcIdToRequestId.delete(req.rpcId);
    // Remove corresponding unacked trigger if present
    this.unackedTriggers = this.unackedTriggers.filter(
      (t) => t.detail?.requestId !== requestId,
    );
    this._emitStateChange("pending_resolved");
    return req;
  }

  _checkScopeViolations(paths, source) {
    if (!paths || paths.length === 0) return;
    const violations = [];
    const forbidGuards = this.harnessGuards?.forbidPathGuards || [];
    for (const p of paths) {
      if (this.alertedScopeFiles.has(p)) continue;
      const sensitive = isSensitivePath(p);
      const allowed = isPathAllowed(p, this.cwd, this.allowedPaths);
      const matchedGuard = forbidGuards.find((g) =>
        matchForbidPathPattern(p, this.cwd, g.pattern),
      );
      if (sensitive || !allowed || matchedGuard) {
        this.alertedScopeFiles.add(p);
        if (matchedGuard) {
          this._notifyGuardHit(matchedGuard.lessonId, "forbid_path", { path: p, source });
        }
        violations.push({
          path: p,
          reason: matchedGuard
            ? `harness_forbid_path:${matchedGuard.lessonId}`
            : sensitive
              ? "sensitive_file"
              : "outside_allowed_scope",
          rule: matchedGuard?.rule || null,
        });
      }
    }
    if (violations.length > 0) {
      const detail = {
        anomalyType: "scope_violation",
        source,
        violations,
        message: `Codex touched out-of-scope, sensitive, or harness-forbidden file(s): ${violations.map((v) => `${v.path} (${v.reason})`).join(", ")}`,
      };
      this.recordEvent("anomaly_scope_violation", { source, violations });
      this.recordFailureSignal("scope_violation", detail);
      this._emitAnomaly(detail);
    }
  }

  _checkLargeDiff() {
    if (this.diffStats.totalChangedLines >= this.nextDiffAlertThreshold) {
      const thresholdHit = this.nextDiffAlertThreshold;
      this.nextDiffAlertThreshold += this.maxDiffLines;
      this.recordEvent("anomaly_large_diff", {
        totalChangedLines: this.diffStats.totalChangedLines,
        threshold: thresholdHit,
      });
      this._emitAnomaly({
        anomalyType: "large_diff",
        totalChangedLines: this.diffStats.totalChangedLines,
        addedLines: this.diffStats.addedLines,
        removedLines: this.diffStats.removedLines,
        files: this.diffStats.files,
        message: `Turn diff reached ${this.diffStats.totalChangedLines} changed lines across ${this.diffStats.files.length} file(s) (threshold ${thresholdHit}).`,
      });
    }
  }

  _checkDiffSmells(diffText) {
    const smells = analyzeDiffCodeSmells(diffText, {
      harnessDiffGuards: this.harnessGuards?.forbidDiffGuards || [],
    });
    const fresh = smells.filter((s) => !this.alertedSmells.has(s.smell));
    if (fresh.length === 0) return;

    for (const s of fresh) {
      this.alertedSmells.add(s.smell);
      if (s.lessonId) {
        this._notifyGuardHit(s.lessonId, "forbid_diff_regex", {
          pattern: s.pattern,
          samples: s.samples,
        });
      }
    }
    const detail = {
      anomalyType: "code_smell",
      smells: fresh,
      files: this.diffStats.files,
      message: `Detected defensive bloat or code quality smell(s) in live diff: ${fresh.map((s) => s.message).join(" | ")}`,
    };
    this.recordEvent("anomaly_code_smell", detail);
    this.recordFailureSignal("code_smell", detail);
    this._emitAnomaly(detail);
  }

  _checkCommandLoop(cmdEntry) {
    const sig = normalizeCommandSignature(stripShellWrapper(cmdEntry.command));

    // Distinguish normal multi-file read-only exploration from genuinely stuck repetitive checking:
    // - Diverse read-only commands (e.g., reading 8 different files in code review) only record a
    //   non-interrupting hint and NEVER trigger an auto-interrupt.
    // - Repeating the EXACT same read-only command with identical unchanged output >= N times
    //   escalates to `redundant_check_spam` (and auto-brake).
    if (READ_ONLY_CHECK_CMD_RE.test(sig)) {
      this.consecutiveReadOnlyChecks += 1;
      if (
        this.readOnlyHintInterval > 0 &&
        this.consecutiveReadOnlyChecks % this.readOnlyHintInterval === 0
      ) {
        this.recordEvent("readonly_exploration_hint", {
          consecutiveReadOnlyChecks: this.consecutiveReadOnlyChecks,
          latestCommand: sig,
          note: "Diverse read-only checks observed; non-interrupting hint only.",
        });
      }

      const outputHash = crypto
        .createHash("sha256")
        .update(`${cmdEntry.exitCode ?? ""}:${String(cmdEntry.outputTail || "").trim()}`)
        .digest("hex")
        .slice(0, 12);
      const repeatKey = `${sig}::${outputHash}`;
      const repeatCount = (this.readOnlyRepeatCounts.get(repeatKey) || 0) + 1;
      this.readOnlyRepeatCounts.set(repeatKey, repeatCount);

      if (
        repeatCount >= this.maxIdenticalReadOnlyRepeats &&
        repeatCount % this.maxIdenticalReadOnlyRepeats === 0
      ) {
        const detail = {
          anomalyType: "redundant_check_spam",
          command: sig,
          identicalRepeatCount: repeatCount,
          consecutiveReadOnlyChecks: this.consecutiveReadOnlyChecks,
          message: `Codex repeated the exact same read-only check ${repeatCount} times with unchanged output: ${sig}`,
          suggestedCorrection: `对同一目标反复执行了 ${repeatCount} 次相同命令（${sig}）且结果无变化。停止重复检查，直接基于已有信息修改代码或给出结论。`,
        };
        this.recordEvent("anomaly_redundant_check_spam", detail);
        this.recordFailureSignal("redundant_check_spam", detail);
        this._emitAnomaly(detail);
      }
    } else {
      this.consecutiveReadOnlyChecks = 0;
      this.readOnlyRepeatCounts.clear();
    }

    if (cmdEntry.exitCode === 0) {
      this.consecutiveFailures = 0;
      this.lastFailedCommandSig = null;
      this.sameCommandFailStreak = 0;
      return;
    }
    if (cmdEntry.exitCode === null || cmdEntry.exitCode === undefined) {
      return;
    }

    this.consecutiveFailures += 1;
    if (sig === this.lastFailedCommandSig) {
      this.sameCommandFailStreak += 1;
    } else {
      this.lastFailedCommandSig = sig;
      this.sameCommandFailStreak = 1;
    }

    const hitSameCmdLoop =
      this.sameCommandFailStreak >= this.maxConsecutiveCmdFailures;
    const hitGeneralLoop =
      this.consecutiveFailures >= this.maxConsecutiveCmdFailures + 1;

    if (hitSameCmdLoop || hitGeneralLoop) {
      this.alertedLoopCount += 1;
      // Reset streak slightly so we don't spam on every single command after alerting
      const streak = hitSameCmdLoop
        ? this.sameCommandFailStreak
        : this.consecutiveFailures;
      this.sameCommandFailStreak = 0;
      this.consecutiveFailures = 0;

      const detail = {
        anomalyType: "loop_detected",
        command: sig,
        consecutiveFailures: streak,
        lastExitCode: cmdEntry.exitCode,
        outputTail: truncateTail(cmdEntry.outputTail, 500),
        message: hitSameCmdLoop
          ? `Command failed ${streak} times in a row: ${sig}`
          : `${streak} consecutive commands failed (latest: ${sig}, exit ${cmdEntry.exitCode})`,
      };
      this.recordEvent("anomaly_loop_detected", {
        command: sig,
        streak,
        exitCode: cmdEntry.exitCode,
      });
      this.recordFailureSignal("loop_detected", detail);
      this._emitAnomaly(detail);
    }
  }

  shouldCompactContext(tokenUsage = this.tokenUsage) {
    return evaluateContextPressure(tokenUsage, {
      autoCompactPercent: this.autoCompactPercent,
      autoCompactMaxTokens: this.autoCompactMaxTokens,
    });
  }

  _recordCompaction(meta = {}) {
    this.contextPressureAlerted = false;
    if (this.tokenUsage) {
      this.tokenUsage = {
        ...this.tokenUsage,
        staleAfterCompaction: true,
      };
    }

    const now = this._now();
    const prev = this._lastCompactionDedup;
    const sameItem = Boolean(meta.itemId && meta.itemId === prev.itemId);
    const sameCompactionCrossChannel =
      Boolean(meta.source && prev.source && meta.source !== prev.source) &&
      now - prev.ts < 5000 &&
      (!meta.turnId || !prev.turnId || meta.turnId === prev.turnId);
    if (sameItem || sameCompactionCrossChannel) {
      if (meta.itemId && !prev.itemId) prev.itemId = meta.itemId;
      return;
    }

    this._lastCompactionDedup = {
      source: meta.source || null,
      turnId: meta.turnId || null,
      itemId: meta.itemId || null,
      ts: now,
    };
    this.compactionCount += 1;
    this.recordEvent("thread_compacted", {
      ...meta,
      compactionCount: this.compactionCount,
    });
    if (
      this.rotateAfterCompactions > 0 &&
      this.compactionCount >= this.rotateAfterCompactions &&
      !this.rotateRecommendedAlerted
    ) {
      this.rotateRecommendedAlerted = true;
      this.recordEvent("milestone_rotate_recommended", {
        compactionCount: this.compactionCount,
        rotateAfterCompactions: this.rotateAfterCompactions,
        message: `Thread has compacted ${this.compactionCount} times. Once the current milestone finishes, close & archive it via codex_session_close(archive=true) and start a clean thread.`,
      });
    }
    this._emitStateChange("thread_compacted");
  }

  _recordShortPoll(sample, durationMs = null) {
    if (!this.shortPollThresholdMs || this.shortPollThresholdMs <= 0) return;
    const now = this._now();
    this.shortPollCountInTurn += 1;
    this.shortPollsSinceAlert += 1;
    this.shortPollTimestamps.push(now);
    const cutoff = now - this.shortPollWindowMs;
    while (this.shortPollTimestamps.length > 0 && this.shortPollTimestamps[0] < cutoff) {
      this.shortPollTimestamps.shift();
    }

    if (
      this.shortPollTimestamps.length >= this.maxShortPollsInWindow &&
      this.shortPollsSinceAlert >= this.maxShortPollsInWindow
    ) {
      this.shortPollsSinceAlert = 0;
      const windowSec = Math.round(this.shortPollWindowMs / 1000);
      const thresholdSec = Math.round(this.shortPollThresholdMs / 1000);
      const detail = {
        anomalyType: "short_poll_spam",
        recentShortPolls: this.shortPollTimestamps.length,
        totalShortPollsInTurn: this.shortPollCountInTurn,
        windowSec,
        thresholdSec,
        latestSample: sample,
        latestDurationMs: durationMs,
        message: `Codex issued ${this.shortPollTimestamps.length} short sleep/wait polls (<${thresholdSec}s) within ${windowSec}s (latest: ${sample}), burning repeated high-context turns.`,
        suggestedCorrection: `Stop short-interval sleep/wait polling (<${thresholdSec}s). Push waiting into a single blocking wrapper script (e.g., \`while kill -0 $PID; do sleep 60; done\`) or wait >=120-300s per check and truncate logs (\`tail -n 40\`).`,
      };
      this.recordEvent("anomaly_short_poll_spam", detail);
      if (!this.shortPollSignalRecordedInTurn) {
        this.shortPollSignalRecordedInTurn = true;
        this.recordFailureSignal("short_poll_spam", detail);
      }
      this._emitAnomaly(detail);
    }
  }

  _checkEditThrash(paths) {
    for (const p of paths) {
      const next = (this.fileChangeCounts.get(p) || 0) + 1;
      this.fileChangeCounts.set(p, next);
      if (next === 6 || (next > 6 && next % 4 === 0)) {
        const detail = {
          anomalyType: "loop_detected",
          subtype: "edit_thrash",
          path: p,
          editsInTurn: next,
          message: `Codex edited ${p} ${next} times in the same turn — possible thrashing loop.`,
        };
        this.recordEvent("anomaly_edit_thrash", { path: p, editsInTurn: next });
        this.recordFailureSignal("loop_detected", detail);
        this._emitAnomaly(detail);
      }
    }
  }

  /**
   * Shared pending-request wake matcher used by both single-thread and
   * multiplexed `codex_watch` so `wakeOn` filtering behaves identically.
   */
  getReadyPendingReason(wakeSet = null) {
    for (const req of this.pendingRequests.values()) {
      const reason =
        req.kind === "plan_approval"
          ? "plan_approval"
          : req.kind === "ask_supervisor"
            ? "ask_supervisor"
            : req.kind === "user_input"
              ? "user_input"
              : "approval_required";
      const matches =
        !wakeSet ||
        wakeSet.has(reason) ||
        (reason === "plan_approval" && wakeSet.has("plan_ready"));
      if (matches) return reason;
    }
    return null;
  }

  hasReadyWake(wakeOn = null) {
    const wakeSet =
      Array.isArray(wakeOn) && wakeOn.length > 0 ? new Set(wakeOn) : null;
    if (this.getReadyPendingReason(wakeSet)) return true;
    return this.unackedTriggers.some(
      (t) =>
        !wakeSet ||
        wakeSet.has(t.reason) ||
        (t.reason === "plan_approval" && wakeSet.has("plan_ready")),
    );
  }

  /**
   * Wait until a matching trigger fires or waitSeconds elapses (quiet heartbeat).
   * Supports an optional AbortSignal for zero-leak multi-thread Promise.race watching.
   */
  async watch({ waitSeconds, wakeOn, signal } = {}) {
    if (signal?.aborted) {
      return { aborted: true, threadId: this.threadId };
    }
    const effectiveWaitSec = Math.max(
      1,
      Math.min(600, Number(waitSeconds) || this.heartbeatSec || 120),
    );
    const wakeSet =
      Array.isArray(wakeOn) && wakeOn.length > 0 ? new Set(wakeOn) : null;

    // 1. Immediate return if any pending server request matches wakeSet
    const pendingReason = this.getReadyPendingReason(wakeSet);
    if (pendingReason) {
      return this.buildDigest(pendingReason, this._drainMatchingTriggers(wakeSet));
    }

    // 2. Immediate return if unacked high-priority triggers already queued
    const existingIdx = this.unackedTriggers.findIndex(
      (t) => !wakeSet || wakeSet.has(t.reason),
    );
    if (existingIdx !== -1) {
      const drained = this._drainMatchingTriggers(wakeSet);
      const topReason = this._pickPrimaryReason(drained);
      return this.buildDigest(topReason, drained);
    }

    // 3. If no turn is currently running, return immediately as idle
    if (this.turnStatus !== "inProgress") {
      return this.buildDigest(
        this.turnStatus === "idle" ? "idle" : `turn_${this.turnStatus}`,
        [],
      );
    }

    // 4. Block on waiter until a trigger fires, a stall occurs, abort signal fires, or quiet heartbeat expires
    const wokenReason = await new Promise((resolve) => {
      let done = false;
      let stallInterval = null;
      const onAbort = () => finish("__aborted__");
      const finish = (reason) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (stallInterval) clearInterval(stallInterval);
        if (signal) signal.removeEventListener("abort", onAbort);
        this.waiters.delete(waiter);
        resolve(reason);
      };
      const waiter = { wakeOn: wakeSet, wake: finish };
      const timer = setTimeout(() => finish("heartbeat"), effectiveWaitSec * 1000);
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (this.stallSec > 0 && (!wakeSet || wakeSet.has("anomaly"))) {
        const checkIntervalMs = Math.min(5000, Math.max(250, Math.floor((this.stallSec * 1000) / 4)));
        stallInterval = setInterval(() => {
          if (this.turnStatus !== "inProgress" || this.stallAlerted) return;
          const refTime = this.lastActivityAt || this.turnStartedAt || Date.now();
          const silentMs = Date.now() - refTime;
          if (silentMs >= this.stallSec * 1000) {
            this.stallAlerted = true;
            const activeItem = this.activeItemId ? this.itemsById.get(this.activeItemId) : null;
            const detail = {
              anomalyType: "stall_detected",
              silentSec: Math.round(silentMs / 1000),
              activeCommand: activeItem?.command
                ? normalizeCommandSignature(activeItem.command)
                : null,
              message: `No Codex output or progress for ${Math.round(silentMs / 1000)}s (stall threshold ${this.stallSec}s). Possible hung command or prompt.`,
            };
            this.recordEvent("anomaly_stall_detected", detail);
            this.recordFailureSignal("stall_detected", detail);
            this._emitAnomaly(detail);
          }
        }, checkIntervalMs);
      }

      this.waiters.add(waiter);
    });

    if (wokenReason === "__aborted__") {
      return { aborted: true, threadId: this.threadId };
    }

    const drained = this._drainMatchingTriggers(wakeSet);
    const primaryReason =
      wokenReason === "heartbeat"
        ? "heartbeat"
        : this._pickPrimaryReason(drained) || wokenReason;

    return this.buildDigest(primaryReason, drained);
  }

  _drainMatchingTriggers(wakeSet) {
    const matched = [];
    const remaining = [];
    for (const t of this.unackedTriggers) {
      // Keep approval/ask_supervisor triggers visible via pendingRequests; drain trigger notifications
      if (!wakeSet || wakeSet.has(t.reason)) {
        matched.push(t);
      } else {
        remaining.push(t);
      }
    }
    this.unackedTriggers = remaining;
    return matched;
  }

  _pickPrimaryReason(triggers) {
    if (!triggers || triggers.length === 0) return "heartbeat";
    const priority = [
      "plan_approval",
      "ask_supervisor",
      "user_input",
      "approval_required",
      "anomaly",
      "plan_ready",
      "error",
      "turn_failed",
      "turn_interrupted",
      "turn_completed",
    ];
    for (const p of priority) {
      if (triggers.some((t) => t.reason === p)) return p;
    }
    return triggers[0].reason;
  }

  buildDigest(wakeReason, triggers = []) {
    const now = Date.now();
    const elapsedSec = this.turnStartedAt
      ? Math.round(((this.turnCompletedAt || now) - this.turnStartedAt) / 1000)
      : 0;

    const anomalies = triggers
      .filter((t) => t.reason === "anomaly")
      .map((t) => t.detail);

    const activeItem = this.activeItemId
      ? this.itemsById.get(this.activeItemId)
      : null;

    const latestReasoning =
      this.currentReasoningText.trim() ||
      this.reasoningSummaries[this.reasoningSummaries.length - 1]?.text ||
      null;

    const latestAgentMsg =
      this.currentAgentMessage.trim() ||
      this.agentMessages[this.agentMessages.length - 1]?.text ||
      null;

    const isTerminal =
      wakeReason === "turn_completed" ||
      wakeReason === "turn_interrupted" ||
      wakeReason === "turn_failed";

    const recentCommands = this.commands.slice(-5).map((c) => ({
      itemId: c.itemId,
      command: normalizeCommandSignature(c.command),
      status: c.status,
      exitCode: c.exitCode,
      durationMs: c.durationMs,
      outputTail: truncateTail(c.outputTail, 250),
    }));

    const pendingRequests = [...this.pendingRequests.values()].map((r) => ({
      requestId: r.requestId,
      kind: r.kind,
      summary: r.summary,
      riskReasons: r.riskReasons || [],
      details: r.details,
    }));

    const planSummary = this.plan
      ? {
          explanation: this.plan.explanation,
          completedSteps: this.plan.steps.filter((s) => s.status === "completed")
            .length,
          totalSteps: this.plan.steps.length,
          steps: this.plan.steps,
        }
      : null;

    const healthy =
      pendingRequests.length === 0 &&
      anomalies.length === 0 &&
      this.consecutiveFailures === 0 &&
      !this.turnError &&
      wakeReason !== "error" &&
      wakeReason !== "turn_failed";

    const silentSec = this.lastActivityAt
      ? Math.max(0, Math.round((now - this.lastActivityAt) / 1000))
      : 0;

    const learningSummary =
      isTerminal && this.failureSignals.length > 0
        ? {
            failureSignalCount: this.failureSignals.length,
            suggestRecordLesson: true,
            note: "Interventions or anomalies occurred in this session. Call codex_harness_manage(action='candidates', threadId=...) to review failure signals and codex_harness_record to persist reusable rules for future Codex runs.",
          }
        : null;

    const completionGate = this.getCompletionGateStatus();
    const structuredDelivery =
      this.lastStructuredDelivery ||
      (latestAgentMsg ? tryParseStructuredDelivery(latestAgentMsg) : null);

    return {
      wakeReason,
      healthy,
      threadId: this.threadId,
      turnId: this.activeTurnId || this.lastCompletedTurnId,
      turnStatus: this.turnStatus,
      mode: this.mode,
      elapsedSec,
      silentSec,
      pendingRequests,
      anomalies,
      plan: planSummary,
      completionGate,
      structuredDelivery,
      suggestHandoff: this.failureSignals.length >= 3,
      suggestRotate:
        this.rotateAfterCompactions > 0 &&
        this.compactionCount >= this.rotateAfterCompactions,
      activitySummary: {
        activeItem: activeItem
          ? {
              id: activeItem.id,
              type: activeItem.type,
              command: activeItem.command
                ? normalizeCommandSignature(activeItem.command)
                : undefined,
              elapsedSec: this.activeItemStartedAt
                ? Math.max(0, Math.round((now - this.activeItemStartedAt) / 1000))
                : 0,
            }
          : null,
        diffStats: this.diffStats,
        contextUsage: this.tokenUsage,
        recentCommands,
        autoApprovedCount: this.autoApprovedLog.length,
        injectedLessonCount: this.injectedLessonIds.length,
        latestReasoning: latestReasoning
          ? truncateTail(latestReasoning, 600)
          : null,
        latestAgentMessage: latestAgentMsg
          ? truncateTail(latestAgentMsg, isTerminal ? 4000 : 800)
          : null,
        turnError: this.turnError,
      },
      learningSummary,
      nextActionsHint: this._buildHint(wakeReason, pendingRequests, healthy, learningSummary),
    };
  }

  _buildHint(wakeReason, pendingRequests, healthy = true, learningSummary = null) {
    if (pendingRequests.length > 0) {
      if (pendingRequests[0].kind === "plan_approval") {
        return `Codex is FROZEN before editing any file, awaiting blueprint approval (${pendingRequests[0].requestId}). Review steps & filesToModify, then call codex_respond(requestId, decision="accept"|"decline", reply="...").`;
      }
      return `Codex is PAUSED waiting on ${pendingRequests.length} pending request(s). Call codex_respond(requestId, ...) to approve/decline/reply (or codex_interrupt to cancel the turn), then call codex_watch.`;
    }
    switch (wakeReason) {
      case "plan_ready":
        return "Review the plan above. If good, call codex_watch to wait quietly; if minor tweak needed, call codex_steer; if fundamentally wrong, call codex_interrupt.";
      case "anomaly":
        return "Watchdog flagged an anomaly (check autoInterrupted). Send a terse 2-part redo instruction via codex_steer (interrupts immediately by default) or codex_dispatch: (1) what's wrong, (2) what to redo.";
      case "heartbeat":
        return healthy
          ? "Quiet heartbeat: Codex is progressing smoothly with zero anomalies. Do NOT disturb or steer — simply call codex_watch again to continue waiting."
          : "Heartbeat shows recent errors or drift. Inspect carefully and call codex_steer or codex_interrupt if needed.";
      case "turn_completed":
        if (this.rotateAfterCompactions > 0 && this.compactionCount >= this.rotateAfterCompactions) {
          return `Turn completed (${this.compactionCount} compactions). Verify real diff/tests, then retire & archive this thread via codex_session_close(archive=true) before starting the next milestone.`;
        }
        return learningSummary?.suggestRecordLesson
          ? "Turn completed. Verify real diff/tests first; also review failure signals via codex_harness_manage(action='candidates') and record reusable lessons with codex_harness_record."
          : "Turn completed. Inspect real diff/tests (via codex_inspect or git diff), then either accept or send follow-up review via codex_dispatch.";
      case "turn_interrupted":
        return "Turn was interrupted. Send corrected instructions via codex_dispatch or roll back via codex_revert. Consider recording what went wrong via codex_harness_record.";
      case "turn_failed":
      case "error":
        return "Turn encountered an error. Inspect details via codex_inspect, then retry via codex_dispatch or codex_revert.";
      default:
        return "Thread is idle. Use codex_dispatch to send a new task.";
    }
  }

  getInspection(section = "all", maxChars = 12000, itemId = null) {
    const out = {
      threadId: this.threadId,
      turnId: this.activeTurnId || this.lastCompletedTurnId,
      turnStatus: this.turnStatus,
      cwd: this.cwd,
      mode: this.mode,
      allowedPaths: this.allowedPaths,
    };

    if (itemId && this.itemsById.has(itemId)) {
      out.item = this.itemsById.get(itemId);
    }

    if (section === "diff" || section === "all") {
      out.diffStats = this.diffStats;
      out.diff = truncateTail(this.diffText, maxChars);
    }
    if (section === "commands" || section === "all") {
      out.commands = this.commands.slice(-15).map((c) => ({
        ...c,
        outputTail: truncateTail(c.outputTail, Math.min(2500, maxChars)),
      }));
      out.autoApprovedLog = this.autoApprovedLog.slice(-15);
    }
    if (section === "messages" || section === "all") {
      out.agentMessages = this.agentMessages.slice(-10);
      if (this.currentAgentMessage) {
        out.streamingAgentMessage = truncateTail(this.currentAgentMessage, maxChars);
      }
    }
    if (section === "reasoning" || section === "all") {
      out.reasoningSummaries = this.reasoningSummaries.slice(-10);
      if (this.currentReasoningText) {
        out.streamingReasoning = truncateTail(this.currentReasoningText, maxChars);
      }
    }
    if (section === "events" || section === "all") {
      out.events = this.events.slice(-60);
    }
    return out;
  }

  getBriefSummary() {
    return {
      threadId: this.threadId,
      name: this.name,
      cwd: this.cwd,
      model: this.model,
      effort: this.effort,
      serviceTier: this.serviceTier,
      sandbox: this.sandbox,
      mode: this.mode,
      heartbeatSec: this.heartbeatSec,
      stallSec: this.stallSec,
      allowedPaths: this.allowedPaths,
      autoCompact: this.autoCompact,
      autoCompactPercent: this.autoCompactPercent,
      autoCompactMaxTokens: this.autoCompactMaxTokens,
      compactionCount: this.compactionCount,
      suggestRotate:
        this.rotateAfterCompactions > 0 &&
        this.compactionCount >= this.rotateAfterCompactions,
      turnStatus: this.turnStatus,
      activeTurnId: this.activeTurnId,
      pendingRequests: this.pendingRequests.size,
      diffStats: this.diffStats,
      contextUsage: this.tokenUsage,
      injectedLessonCount: this.injectedLessonIds.length,
      failureSignalCount: this.failureSignals.length,
    };
  }
}
