/**
 * Pure formatting helpers for the Codex Live UI:
 *   - HTML escaping
 *   - Stripping noisy `/bin/zsh -lc "..."` shell wrappers for clean command summaries
 *   - Splitting unified diffs into per-file collapsible sections
 *   - Safe, zero-dependency Markdown renderer (tables, fenced code, inline code,
 *     bold, lists, headings, and clickable local file links)
 */

import { isAbsoluteFile } from "./paths.mjs";

export function esc(val) {
  return String(val ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Match only known, non-encoded shell invocations. Keep backslashes in Windows
// paths (e.g. \new) intact when formatting or matching verification commands.
export function unwrapShellCommand(command) {
  const raw = (Array.isArray(command) ? command.join(" ") : String(command || "")).trim();
  const posix = raw.match(/^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+-[a-z]*c\s+([\s\S]+)$/i);
  const match = posix ||
    raw.match(/^"?(?:[A-Z]:[\\/][^"<>|;&\r\n]*?[\\/])?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:(?:-NoProfile|-NoLogo|-NonInteractive|-NoP)\s+)*-C(?:ommand)?\s+([\s\S]+)$/i) ||
    raw.match(/^"?(?:[A-Z]:[\\/][^"<>|;&\r\n]*?[\\/])?cmd(?:\.exe)?"?\s+(?:\/[dsq]\s+)*\/c\s+([\s\S]+)$/i);
  if (!match) return raw;
  const inner = match[1].trim();
  return ((inner[0] === '"' || inner[0] === "'") && inner.endsWith(inner[0]))
    ? inner.slice(1, -1).trim() : inner;
}

export function cleanCommandSummary(cmd) {
  return unwrapShellCommand(cmd).replace(/\\"/g, '"').replace(/\s+/g, " ").trim();
}

/**
 * Split a unified diff into per-file blocks with added/removed counts for collapsible UI.
 */
export function unquoteGitPath(raw) {
  const path = raw.startsWith('"') ? raw.slice(1, -1).replace(
    /(?:\\[0-7]{3})+|\\(.)/g,
    (escape, letter) => letter ? ({ t: "\t", n: "\n", r: "\r", b: "\b", f: "\f", v: "\v", a: "\x07" }[letter] ?? letter) :
      new TextDecoder().decode(Uint8Array.from(escape.match(/[0-7]{3}/g), n => parseInt(n, 8))),
  ) : raw;
  return path.replace(/^[ab]\//, "");
}

export function* diffLines(lines) {
  let oldRemaining = 0;
  let newRemaining = 0;
  for (const text of lines) {
    const header = text.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (header) {
      oldRemaining = Number(header[2] ?? 1);
      newRemaining = Number(header[4] ?? 1);
      yield { text, type: "hunk" };
    } else if ((oldRemaining || newRemaining) && /^[ +\-]/.test(text)) {
      if (!text.startsWith("+")) oldRemaining = Math.max(0, oldRemaining - 1);
      if (!text.startsWith("-")) newRemaining = Math.max(0, newRemaining - 1);
      yield { text, type: "body" };
    } else {
      const body = /^[+-]/.test(text) && !/^(---|\+\+\+) /.test(text);
      yield { text, type: body ? "body" : "header" };
    }
  }
}

export function splitUnifiedDiffByFile(diffText) {
  const sections = [];
  let current;
  for (const { text, type } of diffLines(String(diffText || "").split(/\r?\n/))) {
    if (!text && !current) continue;
    const newFile = type === "header" && text.startsWith("diff --git ");
    if (!current || newFile || (type === "header" && text.startsWith("--- ") && current.lines.some(l => l.startsWith("@@")))) {
      const match = newFile && text.match(/^diff --git (?:"(?:\\.|[^"\\])*"|a\/.*?) ("(?:\\.|[^"\\])*"|b\/.*)$/);
      current = { file: match ? unquoteGitPath(match[1]) : "changes.diff", paths: match ? [unquoteGitPath(match[1])] : [], status: "modified", added: 0, removed: 0, lines: [] };
      sections.push(current);
    }
    if (type === "header" && /^(---|\+\+\+) /.test(text)) {
      const name = text.slice(4).split("\t")[0];
      if (name === "/dev/null") current.status = text.startsWith("---") ? "added" : "deleted";
      else {
        current.file = unquoteGitPath(name);
        if (!current.paths.includes(current.file)) current.paths.push(current.file);
      }
    }
    if (type === "header" && text.startsWith("new file mode")) current.status = "added";
    if (type === "header" && text.startsWith("deleted file mode")) current.status = "deleted";
    if (type === "body" && text.startsWith("+")) current.added++;
    if (type === "body" && text.startsWith("-")) current.removed++;
    current.lines.push(text);
  }
  return sections;
}

function highlightInlineChangePair(oldText, newText) {
  const a = String(oldText ?? "");
  const b = String(newText ?? "");
  if (!a || !b || a === b || a.length > 600 || b.length > 600) {
    return { oldHtml: esc(a), newHtml: esc(b) };
  }
  let p = 0;
  const minLen = Math.min(a.length, b.length);
  while (p < minLen && a[p] === b[p]) p += 1;

  let s = 0;
  while (
    s < minLen - p &&
    a[a.length - 1 - s] === b[b.length - 1 - s]
  ) {
    s += 1;
  }

  // Only highlight when there is meaningful shared context so whole-line rewrites stay clean
  if (p + s < 2) {
    return { oldHtml: esc(a), newHtml: esc(b) };
  }

  const aMid = a.slice(p, a.length - s);
  const bMid = b.slice(p, b.length - s);
  const oldHtml =
    esc(a.slice(0, p)) +
    (aMid ? `<mark class="gh-mark-del">${esc(aMid)}</mark>` : "") +
    esc(a.slice(a.length - s));
  const newHtml =
    esc(b.slice(0, p)) +
    (bMid ? `<mark class="gh-mark-add">${esc(bMid)}</mark>` : "") +
    esc(b.slice(b.length - s));
  return { oldHtml, newHtml };
}

/**
 * Format a line or multi-line range label, e.g. "L12" or "L12-L18" (or "" for file-level).
 */
export function formatCommentLineRange(c) {
  if (!c) return "";
  if (c.segments?.length) return c.segments.map(formatCommentLineRange).join(", ");
  const start = Number(c.startLine ?? c.line ?? 0);
  const end = Number(c.endLine ?? c.line ?? 0);
  if (!start && !end) return "";
  const lo = Math.min(start || end, end || start);
  const hi = Math.max(start || end, end || start);
  return lo === hi ? `L${lo}` : `L${lo}-L${hi}`;
}

/**
 * Render a single file's diff lines as a GitHub-style unified diff table
 * with old/new line-number gutters, +/- markers, red/green line shading,
 * intra-line changed-span highlights, and single/multi-line inline PR comments.
 */
export function renderGitHubDiffTable(lines = [], options = {}) {
  const {
    file = "",
    sectionIndex = 0,
    comments = [],
    activeAnchor = null,
    draftText = "",
    locked = false,
  } = options || {};

  // Drop trailing empty string artifact caused by trailing newline in unified diffs
  const cleanLines = [...lines];
  while (cleanLines.length > 0 && cleanLines[cleanLines.length - 1] === "") {
    cleanLines.pop();
  }

  const rows = [];
  let oldLine = 1;
  let newLine = 1;
  let codeRowIdx = 0;

  let hunkIndex = -1;
  for (const { text: rawLine, type } of diffLines(cleanLines)) {
    if (type === "header" && !rawLine.startsWith("\\ No newline")) continue;
    if (rawLine.startsWith("@@")) {
      const m = rawLine.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      hunkIndex++;
      rows.push({ type: "hunk", text: rawLine });
      continue;
    }

    if (rawLine.startsWith("+")) {
      const num = newLine++;
      rows.push({
        type: "add",
        hunkIndex,
        rowIdx: codeRowIdx++,
        oldNum: "",
        newNum: num,
        lineNum: num,
        sign: "+",
        text: rawLine.slice(1),
        html: null,
      });
    } else if (rawLine.startsWith("-")) {
      const num = oldLine++;
      rows.push({
        type: "del",
        hunkIndex,
        rowIdx: codeRowIdx++,
        oldNum: num,
        newNum: "",
        lineNum: num,
        sign: "-",
        text: rawLine.slice(1),
        html: null,
      });
    } else if (rawLine.startsWith("\\ No newline")) {
      rows.push({ type: "meta", text: rawLine });
    } else {
      const oNum = oldLine++;
      const nNum = newLine++;
      const body = rawLine.startsWith(" ") ? rawLine.slice(1) : rawLine;
      rows.push({
        type: "ctx",
        hunkIndex,
        rowIdx: codeRowIdx++,
        oldNum: oNum,
        newNum: nNum,
        lineNum: nNum,
        sign: " ",
        text: body,
        html: null,
      });
    }
  }

  // Pair adjacent del + add blocks for GitHub-style intra-line word highlight
  for (let i = 0; i < rows.length; ) {
    if (rows[i].type !== "del") {
      i += 1;
      continue;
    }
    let delEnd = i;
    while (delEnd < rows.length && rows[delEnd].type === "del") delEnd += 1;
    let addEnd = delEnd;
    while (addEnd < rows.length && rows[addEnd].type === "add") addEnd += 1;

    const delCount = delEnd - i;
    const addCount = addEnd - delEnd;
    const pairCount = Math.min(delCount, addCount);
    for (let k = 0; k < pairCount; k += 1) {
      const delRow = rows[i + k];
      const addRow = rows[delEnd + k];
      const { oldHtml, newHtml } = highlightInlineChangePair(delRow.text, addRow.text);
      delRow.html = oldHtml;
      addRow.html = newHtml;
    }
    i = addEnd > delEnd ? addEnd : delEnd;
  }

  // Index saved comments strictly by (sectionIndex, endRowIdx) with fallback for legacy single-line anchors
  const sectionComments = comments.filter((c) => {
    if (!c || c.file !== file || c.diffHash !== options.diffHash) return false;
    if (c.sectionIndex !== undefined && c.sectionIndex !== null) {
      return Number(c.sectionIndex) === Number(sectionIndex);
    }
    return !file || c.file === file;
  });

  const commentsByRowIdx = new Map();
  const fileLevelComments = [];
  for (const c of sectionComments) {
    if (c.side === "file" || (!c.line && !c.endLine && c.endRowIdx == null)) {
      fileLevelComments.push(c);
      continue;
    }
    let targetIdx = c.endRowIdx;
    if (targetIdx == null) {
      const matchRow = rows.find(
        (r) => r.rowIdx != null && r.type === (c.side || "add") && r.lineNum === Number(c.endLine ?? c.line),
      );
      targetIdx = matchRow ? matchRow.rowIdx : null;
    }
    if (targetIdx != null) {
      const list = commentsByRowIdx.get(targetIdx) || [];
      list.push(c);
      commentsByRowIdx.set(targetIdx, list);
    } else {
      fileLevelComments.push(c);
    }
  }

  // Match active editor strictly to this sectionIndex
  const isActiveInThisSection = Boolean(
    activeAnchor && activeAnchor.file === file && activeAnchor.diffHash === options.diffHash &&
      (activeAnchor.sectionIndex != null
        ? Number(activeAnchor.sectionIndex) === Number(sectionIndex)
        : !file || activeAnchor.file === file),
  );

  let activeStartIdx = null;
  let activeEndIdx = null;
  let activeIsFileLevel = false;
  if (isActiveInThisSection) {
    if (activeAnchor.side === "file" || activeAnchor.endRowIdx === -1) {
      activeIsFileLevel = true;
    } else if (activeAnchor.startRowIdx != null && activeAnchor.endRowIdx != null) {
      activeStartIdx = Math.min(activeAnchor.startRowIdx, activeAnchor.endRowIdx);
      activeEndIdx = Math.max(activeAnchor.startRowIdx, activeAnchor.endRowIdx);
    } else {
      const matchRow = rows.find(
        (r) =>
          r.rowIdx != null &&
          r.type === (activeAnchor.side || "add") &&
          r.lineNum === Number(activeAnchor.endLine ?? activeAnchor.line),
      );
      if (matchRow) {
        activeStartIdx = matchRow.rowIdx;
        activeEndIdx = matchRow.rowIdx;
      }
    }
  }

  const renderSavedCommentRow = (c) => {
    const rangeLbl = formatCommentLineRange(c);
    const rowCount =
      Number(c.rowCount || 0) ||
      (c.startRowIdx != null && c.endRowIdx != null && c.startRowIdx >= 0 && c.endRowIdx >= 0
        ? Math.abs(c.endRowIdx - c.startRowIdx) + 1
        : 0);
    const sideHint =
      c.side === "file"
        ? " (整文件)"
        : c.side === "del"
          ? rowCount > 1
            ? ` (旧 · ${rowCount} 行)`
            : " (旧)"
          : rowCount > 1
            ? ` (${rowCount} 行)`
            : "";
    return `
      <tr class="gh-cmt-row">
        <td colspan="4">
          <div class="gh-cmt-card">
            <div class="gh-cmt-card-head">
              <span class="mono gh-cmt-loc">${esc(c.file)}${rangeLbl ? ` · ${esc(rangeLbl)}` : ""}${sideHint}</span>
              <button type="button" class="btn-ghost btn-xs" data-diff-comment-delete="${esc(c.id)}" title="删除评论">删除</button>
            </div>
            <div class="gh-cmt-card-body">${esc(c.body)}</div>
          </div>
        </td>
      </tr>
    `;
  };

  const renderEditorRow = (anchor) => {
    const rangeLbl = formatCommentLineRange(anchor);
    const lineCount =
      Number(anchor.rowCount || 0) ||
      (anchor.startRowIdx != null && anchor.endRowIdx != null && anchor.startRowIdx >= 0 && anchor.endRowIdx >= 0
        ? Math.abs(anchor.endRowIdx - anchor.startRowIdx) + 1
        : anchor.line
          ? 1
          : 0);
    const isMulti = lineCount > 1;
    const sideHint =
      anchor.side === "file"
        ? " (整文件)"
        : isMulti
          ? anchor.side === "del"
            ? ` (已选 ${lineCount} 行 · 删除)`
            : ` (已选 ${lineCount} 行)`
          : anchor.side === "del"
            ? " (删除行)"
            : anchor.side === "add"
              ? " (新增行)"
              : "";
    const firstSnippetLine = String(anchor.code || "").split("\n")[0] || "";
    return `
      <tr class="gh-cmt-editor-row">
        <td colspan="4">
          <div class="gh-cmt-editor">
            <div class="gh-cmt-editor-head">
              <span class="mono gh-cmt-loc">${esc(anchor.file)}${rangeLbl ? ` · ${esc(rangeLbl)}` : ""}${sideHint}</span>
              ${
                !isMulti && anchor.side !== "file"
                  ? `<span class="gh-cmt-tip">拖拽行号或 Shift+点击可选多行</span>`
                  : firstSnippetLine
                    ? `<span class="mono gh-cmt-snippet" title="${esc(anchor.code)}">${esc(firstSnippetLine.slice(0, 64))}</span>`
                    : ""
              }
            </div>
            <textarea id="diff-comment-input" class="gh-cmt-textarea" rows="2" placeholder="输入评审或修改意见…（⌘↵ 加入待发，Esc 取消）">${esc(draftText)}</textarea>
            <div class="gh-cmt-editor-foot">
              <button type="button" class="btn-ghost btn-xs" data-diff-comment-cancel="1">取消</button>
              <div class="gh-cmt-editor-actions">
                <button type="button" class="btn-outline btn-xs" data-diff-comment-add="1">加入待发</button>
                <button type="button" class="btn-outline btn-xs" data-diff-comment-send="antigravity">发给 Antigravity</button>
                <button type="button" class="btn-primary btn-xs" data-diff-comment-send="codex">${locked ? "Fork 发给 Codex" : "发给 Codex"}</button>
              </div>
            </div>
          </div>
        </td>
      </tr>
    `;
  };

  const trs = [];
  for (const c of fileLevelComments) trs.push(renderSavedCommentRow(c));
  if (activeIsFileLevel) trs.push(renderEditorRow(activeAnchor));

  for (const r of rows) {
    if (r.type === "hunk") {
      trs.push(`<tr class="gh-row gh-hunk"><td class="gh-num gh-num-old">…</td><td class="gh-num gh-num-new">…</td><td class="gh-sign"></td><td class="gh-code">${esc(r.text)}</td></tr>`);
      continue;
    }
    if (r.type === "meta") {
      trs.push(`<tr class="gh-row gh-meta"><td class="gh-num gh-num-old"></td><td class="gh-num gh-num-new"></td><td class="gh-sign"></td><td class="gh-code">${esc(r.text)}</td></tr>`);
      continue;
    }
    const cls =
      r.type === "add" ? "gh-add" : r.type === "del" ? "gh-del" : "gh-ctx";
    const hasComments = commentsByRowIdx.has(r.rowIdx);
    const inSelectedRange =
      activeStartIdx != null &&
      activeEndIdx != null &&
      r.rowIdx >= activeStartIdx &&
      r.rowIdx <= activeEndIdx;
    const isRangeEnd = activeEndIdx != null && r.rowIdx === activeEndIdx;
    const codeHtml = r.html !== null ? r.html : esc(r.text);
    const snippet = r.text;
    const rowDataAttrs = file
      ? `data-diff-sec="${sectionIndex}" data-hunk="${r.hunkIndex}" data-diff-row="${r.rowIdx}" data-file="${esc(file)}" data-line="${esc(r.lineNum)}" data-old-line="${esc(r.oldNum)}" data-new-line="${esc(r.newNum)}" data-side="${esc(r.type)}" data-sign="${esc(r.sign.trim())}" data-code="${esc(snippet)}"`
      : "";
    const addBtn = file
      ? `<span class="gh-add-cmt-btn" aria-hidden="true">+</span>`
      : "";

    trs.push(
      `<tr class="gh-row ${cls}${hasComments ? " has-cmt" : ""}${inSelectedRange ? " is-cmt-target" : ""}" ${rowDataAttrs}><td class="gh-num gh-num-old" data-diff-gutter="1" title="点击或拖拽选择行添加评论">${addBtn}<span>${r.oldNum}</span></td><td class="gh-num gh-num-new" data-diff-gutter="1" title="点击或拖拽选择行添加评论">${r.newNum}</td><td class="gh-sign">${r.sign}</td><td class="gh-code">${codeHtml || " "}</td></tr>`,
    );

    const lineComments = commentsByRowIdx.get(r.rowIdx) || [];
    for (const c of lineComments) {
      trs.push(renderSavedCommentRow(c));
    }
    if (isRangeEnd) {
      trs.push(renderEditorRow(activeAnchor));
    }
  }

  return `<table class="gh-diff-table" data-diff-table-sec="${sectionIndex}"><tbody>${trs.join("")}</tbody></table>`;
}

/**
 * Format one or more inline Diff review comments (single-line, multi-line range, or file-level)
 * into a structured prompt targeted at either Codex or Antigravity.
 */
export function formatDiffCommentsPrompt(
  comments = [],
  { target = "codex", threadId = "", threadName = "", cwd = "" } = {},
) {
  const valid = (comments || []).filter((c) => c && String(c.body || "").trim());
  if (valid.length === 0) return "";

  const header =
    target === "antigravity"
      ? `以下是我在 Codex Live（会话 ${threadName || threadId || "当前会话"}${cwd ? `，目录 ${cwd}` : ""}）Diff 中标注的 ${valid.length} 条代码评审意见，请结合上下文帮我审查并决定下一步处理：`
      : `请根据以下 ${valid.length} 条 Diff 评审意见逐条修改代码（修改后请验证通过）：`;

  const lines = [header, ""];
  valid.forEach((c, idx) => {
    const start = Number(c.startLine ?? c.line ?? 0);
    const end = Number(c.endLine ?? c.line ?? 0);
    const lo = start && end ? Math.min(start, end) : start || end;
    const hi = start && end ? Math.max(start, end) : start || end;
    const rawCode = String(c.code || "").trim();
    const rowCount =
      Number(c.rowCount || 0) ||
      (c.startRowIdx != null && c.endRowIdx != null && c.startRowIdx >= 0 && c.endRowIdx >= 0
        ? Math.abs(c.endRowIdx - c.startRowIdx) + 1
        : 0);
    const isMultiRange = lo > 0 && hi > lo;
    const isMulti = isMultiRange || rowCount > 1 || rawCode.includes("\n");
    const countNum = rowCount > 1 ? rowCount : isMultiRange ? hi - lo + 1 : 1;
    const loc = c.segments?.length > 1 ? c.file + ":" + formatCommentLineRange(c) : lo > 0 ? (isMultiRange ? `${c.file}:${lo}-${hi}` : `${c.file}:${lo}`) : c.file;
    const sideLabel =
      c.side === "file"
        ? "整文件"
        : isMulti
          ? c.side === "del"
            ? `共 ${countNum} 行，删除行`
            : `共 ${countNum} 行`
          : c.side === "add"
            ? "新增行"
            : c.side === "del"
              ? "删除行"
              : "上下文行";
    if (isMulti && rawCode) {
      lines.push(`${idx + 1}. \`${loc}\`（${sideLabel}）`);
      lines.push("```");
      lines.push(rawCode);
      lines.push("```");
      lines.push(`   意见：${String(c.body).trim()}`);
    } else {
      const codeHint = rawCode ? ` \`${rawCode.replaceAll("`", "'")}\`` : "";
      lines.push(`${idx + 1}. \`${loc}\`（${sideLabel}${codeHint}）`);
      lines.push(`   意见：${String(c.body).trim()}`);
    }
  });

  return lines.join("\n");
}

/**
 * GitHub-style 5-square proportional diffstat bar (+ green / - red).
 */
export function renderDiffStatBlocks(added = 0, removed = 0) {
  const total = Math.max(0, Number(added) || 0) + Math.max(0, Number(removed) || 0);
  if (total === 0) return "";
  const slots = 5;
  let addBlocks = Math.round((added / total) * slots);
  let delBlocks = Math.round((removed / total) * slots);
  if (added > 0 && addBlocks === 0) addBlocks = 1;
  if (removed > 0 && delBlocks === 0) delBlocks = 1;
  while (addBlocks + delBlocks > slots) {
    if (addBlocks >= delBlocks && addBlocks > 1) addBlocks -= 1;
    else if (delBlocks > 1) delBlocks -= 1;
    else break;
  }
  const neuBlocks = Math.max(0, slots - addBlocks - delBlocks);
  return `<span class="gh-stat-bars" aria-hidden="true">${'<i class="gh-blk add"></i>'.repeat(addBlocks)}${'<i class="gh-blk del"></i>'.repeat(delBlocks)}${'<i class="gh-blk neu"></i>'.repeat(neuBlocks)}</span>`;
}

function renderInlineMarkdown(raw) {
  // First protect inline code spans with placeholders
  const codeSpans = [];
  let text = String(raw || "").replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${esc(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Escape remaining text completely before applying safe inline tags
  text = esc(text);

  // Links: [label](target)
  text = text.replace(/\[([^\]]+)\]\(([^)\r\n]+)\)/g, (_, label, href) => {
    const rawHref = href.replaceAll("&amp;", "&");
    if (isAbsoluteFile(rawHref)) {
      const filePath = rawHref
        .replace(/:\d+(?::\d+)?$/, "")
        .replace(/#L\d+(?:-L?\d+)?$/, "");
      return `<button type="button" class="md-file-link" data-open-file="${esc(filePath)}" title="${esc(rawHref)}">${label}</button>`;
    }
    return `<span class="md-link-text">${label}</span>`;
  });

  // Bold **...**
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");

  // Restore inline code placeholders
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSpans[Number(idx)] || "");
  return text;
}

function isTableSeparatorLine(line) {
  return /^\s*\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(line);
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

/**
 * Lightweight, XSS-safe Markdown renderer tailored for Codex agent messages.
 */
export function renderSafeMarkdown(md) {
  if (!md) return "";
  const lines = String(md).replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block ```
    if (/^\s*```/.test(line)) {
      const lang = line.trim().slice(3).trim();
      const buf = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        buf.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing ```
      out.push(
        `<pre class="md-pre">${lang ? `<div class="md-pre-lang">${esc(lang)}</div>` : ""}<code>${esc(buf.join("\n"))}</code></pre>`,
      );
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Markdown table
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join("")}</tr></thead>`;
      const tbody = `<tbody>${rows
        .map(
          (r) =>
            `<tr>${headers.map((_, ci) => `<td>${renderInlineMarkdown(r[ci] || "")}</td>`).join("")}</tr>`,
        )
        .join("")}</tbody>`;
      out.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    // Headings
    const hMatch = line.match(/^\s*(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const lvl = Math.min(4, hMatch[1].length);
      out.push(`<h${lvl} class="md-h md-h${lvl}">${renderInlineMarkdown(hMatch[2])}</h${lvl}>`);
      i += 1;
      continue;
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*•]\s+/, ""));
        i += 1;
      }
      out.push(
        `<ul class="md-list">${items.map((it) => `<li>${renderInlineMarkdown(it)}</li>`).join("")}</ul>`,
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      out.push(
        `<ol class="md-list">${items.map((it) => `<li>${renderInlineMarkdown(it)}</li>`).join("")}</ol>`,
      );
      continue;
    }

    // Paragraph (coalesce consecutive plain text lines)
    const para = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(```|#{1,4}\s|[-*•]\s|\d+\.\s)/.test(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
    ) {
      para.push(lines[i]);
      i += 1;
    }
    out.push(`<p class="md-p">${para.map((l) => renderInlineMarkdown(l)).join("<br>")}</p>`);
  }

  return out.join("");
}
