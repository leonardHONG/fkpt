import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HARNESS_VERSION = 1;
const SEVERITY_WEIGHT = {
  high: 30,
  medium: 15,
  low: 5,
};

export function getGlobalHarnessPath(customPath = null) {
  if (customPath) return path.resolve(customPath);
  if (process.env.CODEX_SUPERVISOR_GLOBAL_HARNESS) {
    return path.resolve(process.env.CODEX_SUPERVISOR_GLOBAL_HARNESS);
  }
  const baseDir =
    process.env.PLUGIN_DATA ||
    path.join(
      os.homedir(),
      ".gemini",
      "antigravity",
      "plugin_data",
      "codex-supervisor",
    );
  return path.join(baseDir, "harness.json");
}

export function getProjectHarnessPath(cwd) {
  if (!cwd) return null;
  return path.join(path.resolve(cwd), ".codex-supervisor", "harness.json");
}

function emptyStore() {
  return {
    version: HARNESS_VERSION,
    updatedAt: new Date().toISOString(),
    lessons: [],
  };
}

export function readHarnessFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return emptyStore();
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!Array.isArray(parsed?.lessons)) throw new Error("Invalid harness lessons in " + filePath);
  const lessons = parsed.lessons.map(lesson => {
    const count = Number(lesson.blockedCount);
    return { ...lesson, blockedCount: Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0 };
  });
  return { version: parsed.version || HARNESS_VERSION, updatedAt: parsed.updatedAt, lessons };
}

export function writeHarnessFile(filePath, store) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    version: HARNESS_VERSION,
    updatedAt: new Date().toISOString(),
    lessons: store.lessons || [],
  };
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
  return payload;
}

function normalizeForSimilarity(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenSet(text) {
  const norm = normalizeForSimilarity(text);
  if (!norm) return new Set();
  // Support both whitespace-delimited languages and CJK character bigrams
  const words = norm.split(" ").filter((w) => w.length >= 2);
  const tokens = new Set(words);
  const cjk = norm.replace(/[^\p{Script=Han}]/gu, "");
  for (let i = 0; i < cjk.length - 1; i += 1) {
    tokens.add(cjk.slice(i, i + 2));
  }
  return tokens;
}

export function jaccardSimilarity(a, b) {
  const normA = normalizeForSimilarity(a);
  const normB = normalizeForSimilarity(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const setA = tokenSet(normA);
  const setB = tokenSet(normB);
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const item of setA) {
    if (setB.has(item)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

const MAX_HARNESS_REGEX_LENGTH = 256;
// Reject common catastrophic backtracking structures (nested quantifiers, backreferences)
const UNSAFE_NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*(?:[+*?]|\{\s*\d)/;
const UNSAFE_BACKREF_RE = /\\[1-9]/;

export function validateSafeRegexPattern(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("Regex guard pattern must be a non-empty string.");
  }
  const pattern = raw.trim();
  if (pattern.length > MAX_HARNESS_REGEX_LENGTH) {
    throw new Error(
      `Regex guard pattern too long (${pattern.length} > ${MAX_HARNESS_REGEX_LENGTH} chars).`,
    );
  }
  if (UNSAFE_NESTED_QUANTIFIER_RE.test(pattern) || UNSAFE_BACKREF_RE.test(pattern)) {
    throw new Error(
      `Unsafe regex guard pattern rejected (potential catastrophic backtracking / ReDoS): ${pattern}`,
    );
  }
  // Verify valid JS RegExp syntax
  new RegExp(pattern, "i");
  return pattern;
}

function sanitizeForbidDiffRegex(raw) {
  if (!raw) return null;
  const list = Array.isArray(raw) ? raw : [raw];
  const cleaned = [];
  for (const item of list) {
    if (typeof item !== "string" || !item.trim()) continue;
    cleaned.push(validateSafeRegexPattern(item));
  }
  if (cleaned.length === 0) return null;
  const unique = [...new Set(cleaned)];
  return unique.length === 1 ? unique[0] : unique;
}

function sanitizeGuard(guard) {
  if (!guard || typeof guard !== "object") return null;
  const cleaned = {};

  if (typeof guard.blockCommandRegex === "string" && guard.blockCommandRegex.trim()) {
    cleaned.blockCommandRegex = validateSafeRegexPattern(guard.blockCommandRegex);
  }

  if (Array.isArray(guard.forbidPaths)) {
    const paths = guard.forbidPaths
      .map((p) => String(p || "").trim())
      .filter(Boolean);
    if (paths.length > 0) {
      cleaned.forbidPaths = [...new Set(paths)];
    }
  }

  const diffRegex = sanitizeForbidDiffRegex(guard.forbidDiffRegex);
  if (diffRegex) {
    cleaned.forbidDiffRegex = diffRegex;
  }

  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

function mergeGuard(existingGuard, incomingGuard) {
  const a = existingGuard || {};
  const b = incomingGuard || {};
  const merged = {};
  if (b.blockCommandRegex || a.blockCommandRegex) {
    merged.blockCommandRegex = b.blockCommandRegex || a.blockCommandRegex;
  }
  const paths = [
    ...(Array.isArray(a.forbidPaths) ? a.forbidPaths : []),
    ...(Array.isArray(b.forbidPaths) ? b.forbidPaths : []),
  ];
  if (paths.length > 0) {
    merged.forbidPaths = [...new Set(paths)];
  }
  const diffPatterns = [
    ...(Array.isArray(a.forbidDiffRegex)
      ? a.forbidDiffRegex
      : a.forbidDiffRegex
        ? [a.forbidDiffRegex]
        : []),
    ...(Array.isArray(b.forbidDiffRegex)
      ? b.forbidDiffRegex
      : b.forbidDiffRegex
        ? [b.forbidDiffRegex]
        : []),
  ];
  if (diffPatterns.length > 0) {
    const uniqueDiff = [...new Set(diffPatterns)];
    merged.forbidDiffRegex = uniqueDiff.length === 1 ? uniqueDiff[0] : uniqueDiff;
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

export function detectWorkspaceStackTags(cwd) {
  if (!cwd) return [];
  const resolved = path.resolve(cwd);
  const tags = [];
  const check = (rel, addTags) => {
    if (fs.existsSync(path.join(resolved, rel))) tags.push(...addTags);
  };
  check("package.json", ["node", "javascript", "js", "npm"]);
  check("tsconfig.json", ["typescript", "ts"]);
  check("pyproject.toml", ["python", "py", "pytest"]);
  check("requirements.txt", ["python", "py"]);
  check("Cargo.toml", ["rust", "cargo"]);
  check("go.mod", ["go", "golang"]);
  check("Dockerfile", ["docker"]);
  check("pom.xml", ["java", "maven"]);
  return [...new Set(tags)];
}

export function isLessonStale(lesson, nowMs = Date.now(), staleDays = 30) {
  if (!lesson || lesson.enabled === false) return false;
  if ((lesson.blockedCount || 0) > 0) return false;
  if ((lesson.occurrences || 1) > 1) return false;
  const ts = Date.parse(lesson.lastSeenAt || lesson.createdAt || "") || 0;
  if (!ts) return false;
  const ageDays = (nowMs - ts) / 86400000;
  return ageDays >= staleDays;
}

function higherSeverity(a, b) {
  const wa = SEVERITY_WEIGHT[a] ?? 15;
  const wb = SEVERITY_WEIGHT[b] ?? 15;
  return wb > wa ? b : a;
}

function makeLessonId(rule, scope) {
  const hash = crypto
    .createHash("sha256")
    .update(`${scope}:${Date.now()}:${rule}:${Math.random()}`)
    .digest("hex")
    .slice(0, 10);
  return `les_${hash}`;
}

export class HarnessStore {
  constructor(options = {}) {
    this.globalPath = getGlobalHarnessPath(options.globalPath);
  }

  resolveTargetPath(scope, cwd) {
    if (scope === "global") return this.globalPath;
    if (!cwd) {
      throw new Error("cwd is required for project-scoped harness operations");
    }
    return getProjectHarnessPath(cwd);
  }

  recordLesson({
    scope = "project",
    cwd = null,
    category = "pitfall",
    mistake,
    rule,
    trigger = null,
    guard = null,
    severity = "medium",
    tags = [],
    source = "supervisor",
  }) {
    if (!rule || !String(rule).trim()) {
      throw new Error("rule is required when recording a harness lesson");
    }
    const cleanRule = String(rule).trim();
    const cleanMistake = mistake ? String(mistake).trim() : null;
    const cleanTrigger = trigger ? String(trigger).trim() : null;
    const cleanSeverity = ["low", "medium", "high"].includes(severity)
      ? severity
      : "medium";
    const cleanGuard = sanitizeGuard(guard);
    const cleanTags = Array.isArray(tags)
      ? [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))]
      : [];

    const filePath = this.resolveTargetPath(scope, cwd);
    const store = readHarnessFile(filePath);
    const now = new Date().toISOString();

    // Deduplicate against existing lessons in the same store
    const existing = store.lessons.find(
      (l) =>
        l.category === category &&
        jaccardSimilarity(l.rule, cleanRule) >= 0.72,
    );

    if (existing) {
      existing.occurrences = (existing.occurrences || 1) + 1;
      existing.lastSeenAt = now;
      existing.enabled = true;
      existing.severity = higherSeverity(existing.severity, cleanSeverity);
      if (cleanMistake) existing.mistake = cleanMistake;
      if (cleanTrigger) existing.trigger = cleanTrigger;
      existing.rule = cleanRule;
      existing.guard = mergeGuard(existing.guard, cleanGuard);
      existing.tags = [...new Set([...(existing.tags || []), ...cleanTags])];
      writeHarnessFile(filePath, store);
      return {
        action: "merged",
        filePath,
        lesson: existing,
      };
    }

    const lesson = {
      id: makeLessonId(cleanRule, scope),
      scope,
      category,
      trigger: cleanTrigger,
      mistake: cleanMistake,
      rule: cleanRule,
      guard: cleanGuard,
      severity: cleanSeverity,
      occurrences: 1,
      blockedCount: 0,
      lastBlockedAt: null,
      enabled: true,
      tags: cleanTags,
      source,
      createdAt: now,
      lastSeenAt: now,
    };

    store.lessons.push(lesson);
    writeHarnessFile(filePath, store);
    return {
      action: "created",
      filePath,
      lesson,
    };
  }

  listLessons({ cwd = null, scope = "all", includeDisabled = false, category = null } = {}) {
    const results = [];

    if (scope === "all" || scope === "global") {
      const globalStore = readHarnessFile(this.globalPath);
      for (const l of globalStore.lessons) {
        results.push({ ...l, scope: "global", _filePath: this.globalPath });
      }
    }

    if ((scope === "all" || scope === "project") && cwd) {
      const projectPath = getProjectHarnessPath(cwd);
      const projectStore = readHarnessFile(projectPath);
      for (const l of projectStore.lessons) {
        results.push({ ...l, scope: "project", _filePath: projectPath });
      }
    }

    return results
      .filter((l) => (includeDisabled ? true : l.enabled !== false))
      .filter((l) => (category ? l.category === category : true))
      .sort((a, b) => this._scoreLesson(b) - this._scoreLesson(a));
  }

  deleteLesson({ lessonId, cwd = null }) {
    if (!lessonId) throw new Error("lessonId is required");
    const targets = [this.globalPath];
    if (cwd) targets.push(getProjectHarnessPath(cwd));

    for (const filePath of targets) {
      if (!filePath || !fs.existsSync(filePath)) continue;
      const store = readHarnessFile(filePath);
      const before = store.lessons.length;
      store.lessons = store.lessons.filter((l) => l.id !== lessonId);
      if (store.lessons.length !== before) {
        writeHarnessFile(filePath, store);
        return { deleted: true, lessonId, filePath };
      }
    }
    return { deleted: false, lessonId };
  }

  setLessonEnabled({ lessonId, enabled, cwd = null }) {
    if (!lessonId) throw new Error("lessonId is required");
    const targets = [this.globalPath];
    if (cwd) targets.push(getProjectHarnessPath(cwd));

    for (const filePath of targets) {
      if (!filePath || !fs.existsSync(filePath)) continue;
      const store = readHarnessFile(filePath);
      const lesson = store.lessons.find((l) => l.id === lessonId);
      if (lesson) {
        lesson.enabled = Boolean(enabled);
        writeHarnessFile(filePath, store);
        return { updated: true, lesson, filePath };
      }
    }
    return { updated: false, lessonId };
  }

  promoteLesson({ lessonId, cwd }) {
    if (!lessonId) throw new Error("lessonId is required");
    if (!cwd) throw new Error("cwd is required to promote a project lesson");
    const projectPath = getProjectHarnessPath(cwd);
    const projectStore = readHarnessFile(projectPath);
    const lesson = projectStore.lessons.find((l) => l.id === lessonId);
    if (!lesson) {
      throw new Error(`Lesson ${lessonId} not found in project harness ${projectPath}`);
    }

    const promoted = this.recordLesson({
      scope: "global",
      category: lesson.category,
      trigger: lesson.trigger,
      mistake: lesson.mistake,
      rule: lesson.rule,
      guard: lesson.guard,
      severity: lesson.severity,
      tags: lesson.tags,
      source: "promoted_from_project",
    });

    // Remove duplicate from project store
    projectStore.lessons = projectStore.lessons.filter((l) => l.id !== lessonId);
    writeHarnessFile(projectPath, projectStore);

    return {
      promoted: true,
      fromFilePath: projectPath,
      toFilePath: this.globalPath,
      lesson: promoted.lesson,
    };
  }

  recordGuardHit({ lessonId, cwd = null }) {
    if (!lessonId) return { updated: false, lessonId: null };
    const targets = [];
    if (cwd) targets.push(getProjectHarnessPath(cwd));
    targets.push(this.globalPath);

    for (const filePath of targets) {
      if (!filePath || !fs.existsSync(filePath)) continue;
      const store = readHarnessFile(filePath);
      const lesson = store.lessons.find((l) => l.id === lessonId);
      if (lesson) {
        lesson.blockedCount = (lesson.blockedCount || 0) + 1;
        lesson.lastBlockedAt = new Date().toISOString();
        writeHarnessFile(filePath, store);
        return {
          updated: true,
          lessonId,
          blockedCount: lesson.blockedCount,
          filePath,
        };
      }
    }
    return { updated: false, lessonId };
  }

  getRoiSummary({ cwd = null } = {}) {
    const all = this.listLessons({ cwd, scope: "all", includeDisabled: true });
    let totalBlocked = 0;
    let enabledCount = 0;
    let guardRuleCount = 0;
    const staleLessonIds = [];

    for (const l of all) {
      totalBlocked += l.blockedCount || 0;
      if (l.enabled !== false) {
        enabledCount += 1;
        if (l.guard) guardRuleCount += 1;
        if (isLessonStale(l)) staleLessonIds.push(l.id);
      }
    }

    return {
      totalLessons: all.length,
      enabledLessons: enabledCount,
      guardRuleCount,
      totalBlocked,
      staleLessonIds,
    };
  }

  syncToAgentsMd({
    cwd,
    minSeverity = "medium",
    minOccurrences = 1,
    includeGlobal = false,
  } = {}) {
    if (!cwd) throw new Error("cwd is required to sync lessons to AGENTS.md");
    const minWeight = SEVERITY_WEIGHT[minSeverity] ?? 15;
    const lessons = this.listLessons({
      cwd,
      scope: includeGlobal ? "all" : "project",
      includeDisabled: false,
    }).filter((l) => {
      const w = SEVERITY_WEIGHT[l.severity] ?? 15;
      const occ = l.occurrences || 1;
      return w >= minWeight || occ >= Math.max(2, minOccurrences);
    });

    const START = "<!-- codex-supervisor:start -->";
    const END = "<!-- codex-supervisor:end -->";
    const agentsPath = path.join(path.resolve(cwd), "AGENTS.md");
    const existed = fs.existsSync(agentsPath);
    const existingText = existed ? fs.readFileSync(agentsPath, "utf8") : "";

    const bodyLines = [
      START,
      "## Codex Supervisor Guardrails (Auto-Synced)",
      "",
      lessons.length > 0
        ? "Verified project pitfalls & runtime guardrails (managed by `codex-supervisor`):"
        : "_No high-confidence project rules synced yet._",
      "",
    ];
    for (const l of lessons) {
      const sev = String(l.severity || "medium").toUpperCase();
      const cat = l.category || "pitfall";
      const trig = l.trigger ? ` _(${l.trigger})_` : "";
      const hits =
        (l.blockedCount || 0) > 0 ? ` · blocked ${l.blockedCount}x` : "";
      bodyLines.push(`- **[${sev}][${cat}]** ${l.rule}${trig}${hits}`);
    }
    bodyLines.push("", END);
    const managedBlock = bodyLines.join("\n");

    let nextContent;
    const startIdx = existingText.indexOf(START);
    const endIdx = existingText.indexOf(END);
    if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
      nextContent =
        existingText.slice(0, startIdx) +
        managedBlock +
        existingText.slice(endIdx + END.length);
    } else if (existingText.trim().length > 0) {
      nextContent = `${existingText.trimEnd()}\n\n${managedBlock}\n`;
    } else {
      nextContent = `${managedBlock}\n`;
    }

    fs.writeFileSync(agentsPath, nextContent, "utf8");
    return {
      filePath: agentsPath,
      created: !existed,
      syncedCount: lessons.length,
      lessonIds: lessons.map((l) => l.id),
    };
  }

  _scoreLesson(lesson, context = null) {
    const sev = SEVERITY_WEIGHT[lesson.severity] ?? 15;
    const occ = Math.min(lesson.occurrences || 1, 10) * 4;
    const blocked = Math.min(lesson.blockedCount || 0, 10) * 3;
    const scopeBonus = lesson.scope === "project" ? 12 : 0;
    const guardBonus = lesson.guard ? 6 : 0;
    const ts = Date.parse(lesson.lastSeenAt || lesson.createdAt || "") || 0;
    const ageDays = ts > 0 ? Math.max(0, (Date.now() - ts) / 86400000) : 30;
    const recencyBonus = Math.max(0, 10 - Math.floor(ageDays / 7));

    let contextBonus = 0;
    if (context) {
      const allowed = context.allowedPaths || [];
      const forbidPaths = lesson.guard?.forbidPaths || [];
      if (allowed.length > 0 && forbidPaths.length > 0) {
        const pathMatch = forbidPaths.some((fp) => {
          const normFp = String(fp).replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "").toLowerCase();
          return allowed.some((ap) => {
            const normAp = String(ap).replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "").toLowerCase();
            return (
              normFp === normAp ||
              normFp.startsWith(normAp + "/") ||
              normAp.startsWith(normFp + "/")
            );
          });
        });
        if (pathMatch) contextBonus += 18;
      }

      const lessonTags = new Set(
        (lesson.tags || []).map((t) => String(t).toLowerCase()),
      );
      if (context.stackTags?.length > 0 && lessonTags.size > 0) {
        for (const st of context.stackTags) {
          if (lessonTags.has(st)) {
            contextBonus += 10;
            break;
          }
        }
      }

      if (context.queryTokens && context.queryTokens.size > 0) {
        const lessonBlob = `${lesson.trigger || ""} ${lesson.rule || ""} ${lesson.category || ""} ${(lesson.tags || []).join(" ")} ${(forbidPaths || []).join(" ")}`;
        const lessonTokens = tokenSet(lessonBlob);
        let hits = 0;
        for (const tok of context.queryTokens) {
          if (lessonTokens.has(tok) || lessonTags.has(tok)) hits += 1;
        }
        contextBonus += Math.min(24, hits * 6);
      }
    }

    return sev + occ + blocked + scopeBonus + guardBonus + recencyBonus + contextBonus;
  }

  /**
   * Compile top-ranked project + global lessons into:
   *   1. A tight, token-budgeted developerInstructions block for Codex
   *   2. Executable runtime guards enforced directly by Watchdog
   * Supports contextual routing by allowedPaths, prompt keywords, tags, and workspace stack.
   */
  compileForSession(
    cwd,
    {
      maxRules = 15,
      maxChars = 2400,
      allowedPaths = [],
      prompt = "",
      tags = [],
    } = {},
  ) {
    const stackTags = detectWorkspaceStackTags(cwd);
    const queryText = [
      prompt || "",
      ...(Array.isArray(allowedPaths) ? allowedPaths : []),
      ...(Array.isArray(tags) ? tags : []),
    ]
      .join(" ")
      .trim();
    const queryTokens = queryText ? tokenSet(queryText) : new Set();
    for (const st of stackTags) queryTokens.add(st);

    const routingContext =
      queryTokens.size > 0 || (allowedPaths && allowedPaths.length > 0)
        ? { allowedPaths, stackTags, queryTokens }
        : null;

    const allEnabled = this.listLessons({ cwd, scope: "all", includeDisabled: false }).sort(
      (a, b) => this._scoreLesson(b, routingContext) - this._scoreLesson(a, routingContext),
    );
    const selected = [];
    const lines = [
      "## Learned Guardrails & Past Pitfalls (Auto-Loaded Harness)",
      "Avoid repeating these verified pitfalls from earlier runs:",
    ];
    let charCount = lines.join("\n").length;

    const commandGuards = [];
    const forbidPathGuards = [];
    const forbidDiffGuards = [];
    const rejectedGuards = [];

    // 1. Prompt guardrails (budgeted by maxRules & maxChars)
    for (const lesson of allEnabled) {
      if (selected.length >= maxRules) break;
      const sevTag = String(lesson.severity || "medium").toUpperCase();
      const catTag = lesson.category || "pitfall";
      const occTag = (lesson.occurrences || 1) > 1 ? ` (seen ${lesson.occurrences}x)` : "";
      const mistakeNote = lesson.mistake ? ` — past mistake: ${lesson.mistake}` : "";
      const triggerNote = lesson.trigger ? `[When: ${lesson.trigger}] ` : "";
      const line = `${selected.length + 1}. [${sevTag}][${catTag}] ${triggerNote}${lesson.rule}${mistakeNote}${occTag}`;

      if (charCount + line.length + 1 > maxChars && selected.length > 0) {
        break;
      }
      lines.push(line);
      charCount += line.length + 1;
      selected.push(lesson);
    }

    // 2. Runtime hard guards — compiled independently from ALL enabled lessons
    //    so prompt display budgets NEVER silently disable active enforcement!
    for (const lesson of allEnabled) {
      if (lesson.guard?.blockCommandRegex) {
        try {
          const safePattern = validateSafeRegexPattern(lesson.guard.blockCommandRegex);
          commandGuards.push({
            lessonId: lesson.id,
            rule: lesson.rule,
            pattern: safePattern,
          });
        } catch (err) {
          rejectedGuards.push({
            lessonId: lesson.id,
            kind: "blockCommandRegex",
            error: err?.message || String(err),
          });
        }
      }
      if (Array.isArray(lesson.guard?.forbidPaths)) {
        for (const p of lesson.guard.forbidPaths) {
          forbidPathGuards.push({
            lessonId: lesson.id,
            rule: lesson.rule,
            pattern: p,
          });
        }
      }
      if (lesson.guard?.forbidDiffRegex) {
        const pats = Array.isArray(lesson.guard.forbidDiffRegex)
          ? lesson.guard.forbidDiffRegex
          : [lesson.guard.forbidDiffRegex];
        for (const pat of pats) {
          try {
            const safePattern = validateSafeRegexPattern(pat);
            forbidDiffGuards.push({
              lessonId: lesson.id,
              rule: lesson.rule,
              pattern: safePattern,
            });
          } catch (err) {
            rejectedGuards.push({
              lessonId: lesson.id,
              kind: "forbidDiffRegex",
              error: err?.message || String(err),
            });
          }
        }
      }
    }

    return {
      selectedLessons: selected.map(({ _filePath, ...rest }) => rest),
      promptBlock: selected.length > 0 ? lines.join("\n") : "",
      runtimeGuards: {
        commandGuards,
        forbidPathGuards,
        forbidDiffGuards,
      },
      rejectedGuards,
      routing: {
        stackTags,
        routedByContext: Boolean(routingContext),
      },
      paths: {
        globalHarnessPath: this.globalPath,
        projectHarnessPath: cwd ? getProjectHarnessPath(cwd) : null,
      },
    };
  }
}

/**
 * Convert raw failure/intervention signals recorded during a Codex thread
 * into structured lesson candidates for supervisor review and distillation.
 */
export function buildCandidateLessonsFromSignals(signals = []) {
  const candidates = [];
  const seenKeys = new Set();

  for (const sig of signals) {
    let candidate = null;

    if (sig.kind === "loop_detected") {
      const cmd = sig.detail?.command || sig.detail?.path || "repeated operation";
      candidate = {
        category: sig.detail?.command ? "command" : "pitfall",
        severity: "high",
        trigger: sig.detail?.command
          ? `Running command matching: ${cmd}`
          : `Editing ${cmd}`,
        mistake: sig.detail?.message || `Looped repeatedly on ${cmd}`,
        suggestedRule: `Before retrying ${cmd}, diagnose the root error or ask_supervisor instead of repeating the same failing step.`,
        suggestedGuard: null,
        evidence: sig.detail,
      };
    } else if (sig.kind === "scope_violation") {
      const paths = (sig.detail?.violations || []).map((v) => v.path);
      candidate = {
        category: "scope",
        severity: "high",
        trigger: "Editing files in this repository",
        mistake: `Touched out-of-scope or sensitive path(s): ${paths.join(", ")}`,
        suggestedRule: `Never modify ${paths.join(", ")} unless explicitly authorized.`,
        suggestedGuard: paths.length > 0 ? { forbidPaths: paths } : null,
        evidence: sig.detail,
      };
    } else if (sig.kind === "approval_declined") {
      candidate = {
        category: sig.detail?.approvalKind === "command_approval" ? "command" : "scope",
        severity: "high",
        trigger: sig.detail?.summary || "Gated action",
        mistake: `Attempted disallowed action: ${sig.detail?.summary || "unknown"}`,
        suggestedRule: sig.detail?.steerAfter
          ? sig.detail.steerAfter
          : `Do not execute ${sig.detail?.summary || "this action"} without explicit approval.`,
        suggestedGuard: null,
        evidence: sig.detail,
      };
    } else if (sig.kind === "supervisor_steered") {
      candidate = {
        category: "architecture",
        severity: "medium",
        trigger: "Mid-turn correction by supervisor",
        mistake: "Initial approach drifted from supervisor expectations",
        suggestedRule: sig.detail?.message || "",
        suggestedGuard: null,
        evidence: sig.detail,
      };
    } else if (sig.kind === "supervisor_interrupted" || sig.kind === "supervisor_reverted") {
      candidate = {
        category: "architecture",
        severity: "high",
        trigger: sig.kind === "supervisor_reverted" ? "Reverted bad turn" : "Hard-interrupted turn",
        mistake: sig.detail?.reason || "Went down the wrong trajectory requiring hard interruption",
        suggestedRule: sig.detail?.followUpPrompt
          ? `Follow this approach instead: ${String(sig.detail.followUpPrompt).slice(0, 220)}`
          : "Verify architecture/plan before broad edits.",
        suggestedGuard: null,
        evidence: sig.detail,
      };
    } else if (sig.kind === "code_smell") {
      const smellNames = (sig.detail?.smells || []).map((s) => s.smell).join(", ");
      candidate = {
        category: "style",
        severity: "high",
        trigger: "Writing implementation or test code",
        mistake: sig.detail?.message || `Code smell detected: ${smellNames}`,
        suggestedRule:
          "Avoid defensive bloat (no empty catch/except-pass, no redundant null/typeof guards), never add @ts-ignore/eslint-disable/as any, and never skip tests. Fail fast and write clean code.",
        suggestedGuard: null,
        evidence: sig.detail,
      };
    } else if (sig.kind === "redundant_check_spam") {
      candidate = {
        category: "pitfall",
        severity: "medium",
        trigger: "Exploring or verifying before coding",
        mistake: sig.detail?.message || "Ran too many redundant read-only checks without making changes",
        suggestedRule:
          "Stop over-checking once you have enough context; implement the change directly and run one targeted verification command.",
        suggestedGuard: null,
        evidence: sig.detail,
      };
    } else if (sig.kind === "short_poll_spam") {
      candidate = {
        category: "command",
        severity: "high",
        trigger: "Waiting on long-running jobs, builds, or remote commands",
        mistake:
          sig.detail?.message ||
          "Polled long-running tasks with rapid short sleep/wait tool calls inside a large context",
        suggestedRule:
          "Never poll long-running commands with short sleep(<60s)/wait loops. Push waiting into a single blocking wrapper script (`while kill -0 $PID; do sleep 60; done`) or use coarse waits >=120-300s and truncate verbose logs.",
        suggestedGuard: null,
        evidence: sig.detail,
      };
    } else if (sig.kind === "stall_detected") {
      candidate = {
        category: "command",
        severity: "medium",
        trigger: sig.detail?.activeCommand || "Long-running command",
        mistake: sig.detail?.message || "Command stalled with no output",
        suggestedRule: "Always pass non-interactive flags / timeouts when running commands that may hang or prompt.",
        suggestedGuard: null,
        evidence: sig.detail,
      };
    }

    if (candidate && candidate.suggestedRule) {
      const key = `${candidate.category}:${normalizeForSimilarity(candidate.suggestedRule).slice(0, 80)}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        candidates.push(candidate);
      }
    }
  }

  return candidates;
}
