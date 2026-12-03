/**
 * Pure formatting helpers for the Codex Live UI:
 *   - HTML escaping
 *   - Stripping noisy `/bin/zsh -lc "..."` shell wrappers for clean command summaries
 *   - Splitting unified diffs into per-file collapsible sections
 *   - Safe, zero-dependency Markdown renderer (tables, fenced code, inline code,
 *     bold, lists, headings, and clickable local file links)
 */

export function esc(val) {
  return String(val ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Strip `/bin/zsh -lc "..."` or `/bin/bash -lc '...'` wrapper for cleaner 1-line previews.
 */
export function cleanCommandSummary(cmd) {
  let s = String(cmd || "").trim();
  const match = s.match(
    /^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+-[a-zA-Z]*c\s+([\s\S]+)$/,
  );
  if (match) {
    let inner = match[1].trim();
    if (
      (inner.startsWith('"') && inner.endsWith('"')) ||
      (inner.startsWith("'") && inner.endsWith("'"))
    ) {
      inner = inner.slice(1, -1);
    }
    s = inner.replace(/\\"/g, '"').replace(/\\n/g, " ");
  }
  return s.replace(/\s+/g, " ").trim();
}

/**
 * Split a unified diff into per-file blocks with added/removed counts for collapsible UI.
 */
export function splitUnifiedDiffByFile(diffText) {
  if (!diffText || !String(diffText).trim()) return [];
  const sections = [];
  let current = null;

  const ensureCurrent = (file) => {
    current = {
      file: file || "changes.diff",
      status: "modified", // modified | added | deleted
      added: 0,
      removed: 0,
      lines: [],
    };
    sections.push(current);
  };

  for (const line of String(diffText).split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/);
      ensureCurrent(m ? m[2] : line.slice(11).trim());
      current.lines.push(line);
      continue;
    }
    if (!current) {
      const m = line.match(/^\+\+\+\s+b\/(.+)$/);
      ensureCurrent(m ? m[1].trim() : "changes.diff");
    } else if (current.file === "changes.diff" && line.startsWith("+++ b/")) {
      current.file = line.slice(6).trim();
    }
    if (line === "--- /dev/null" || line.startsWith("new file mode")) {
      current.status = "added";
    } else if (line === "+++ /dev/null" || line.startsWith("deleted file mode")) {
      current.status = "deleted";
    }
    if (line.startsWith("+") && !line.startsWith("+++")) current.added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) current.removed += 1;
    current.lines.push(line);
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
 * Render a single file's diff lines as a GitHub-style unified diff table
 * with old/new line-number gutters, +/- markers, red/green line shading,
 * intra-line changed-span highlights, and optional inline PR review comments.
 */
export function renderGitHubDiffTable(lines = [], options = {}) {
  const {
    file = "",
    comments = [],
    activeAnchor = null,
    draftText = "",
    locked = false,
  } = options || {};
  const rows = [];
  let oldLine = 1;
  let newLine = 1;

  for (const rawLine of lines) {
    if (
      rawLine.startsWith("diff --git ") ||
      rawLine.startsWith("index ") ||
      rawLine.startsWith("new file mode") ||
      rawLine.startsWith("deleted file mode") ||
      rawLine.startsWith("--- ") ||
      rawLine.startsWith("+++ ")
    ) {
      continue;
    }

    if (rawLine.startsWith("@@")) {
      const m = rawLine.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      rows.push({ type: "hunk", text: rawLine });
      continue;
    }

    if (rawLine.startsWith("+")) {
      rows.push({
        type: "add",
        oldNum: "",
        newNum: newLine++,
        sign: "+",
        text: rawLine.slice(1),
        html: null,
      });
    } else if (rawLine.startsWith("-")) {
      rows.push({
        type: "del",
        oldNum: oldLine++,
        newNum: "",
        sign: "-",
        text: rawLine.slice(1),
        html: null,
      });
    } else if (rawLine.startsWith("\\ No newline")) {
      rows.push({ type: "meta", text: rawLine });
    } else {
      const body = rawLine.startsWith(" ") ? rawLine.slice(1) : rawLine;
      rows.push({
        type: "ctx",
        oldNum: oldLine++,
        newNum: newLine++,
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

  const commentsByAnchor = new Map();
  for (const c of comments) {
    if (!c || (file && c.file !== file)) continue;
    const key = `${c.side || "add"}:${c.line ?? ""}`;
    const list = commentsByAnchor.get(key) || [];
    list.push(c);
    commentsByAnchor.set(key, list);
  }

  const activeKey =
    activeAnchor && (!file || activeAnchor.file === file)
      ? `${activeAnchor.side || "add"}:${activeAnchor.line ?? ""}`
      : null;

  const renderSavedCommentRow = (c) => `
    <tr class="gh-cmt-row">
      <td colspan="4">
        <div class="gh-cmt-card">
          <div class="gh-cmt-card-head">
            <span class="mono gh-cmt-loc">${esc(c.file)}${c.line ? `:${c.line}` : ""}${c.side === "del" ? " (旧)" : ""}</span>
            <button type="button" class="btn-ghost btn-xs" data-diff-comment-delete="${esc(c.id)}" title="删除评论">删除</button>
          </div>
          <div class="gh-cmt-card-body">${esc(c.body)}</div>
        </div>
      </td>
    </tr>
  `;

  const renderEditorRow = (anchor) => `
    <tr class="gh-cmt-editor-row">
      <td colspan="4">
        <div class="gh-cmt-editor">
          <div class="gh-cmt-editor-head">
            <span class="mono gh-cmt-loc">${esc(anchor.file)}${anchor.line ? `:${anchor.line}` : ""}${anchor.side === "del" ? " (删除行)" : anchor.side === "add" ? " (新增行)" : ""}</span>
            ${anchor.code ? `<span class="mono gh-cmt-snippet" title="${esc(anchor.code)}">${esc(anchor.code.slice(0, 72))}</span>` : ""}
          </div>
          <textarea id="diff-comment-input" class="gh-cmt-textarea" rows="2" placeholder="输入对这一行的评审或修改意见…（⌘↵ 加入待发）">${esc(draftText)}</textarea>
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

  const trs = [];
  // File-level comments (line === 0 or null) appear cleanly at top of file diff
  const fileLevelComments = commentsByAnchor.get("file:0") || [];
  for (const c of fileLevelComments) trs.push(renderSavedCommentRow(c));
  if (activeKey === "file:0") trs.push(renderEditorRow(activeAnchor));

  for (const r of rows) {
    if (r.type === "hunk") {
      trs.push(`<tr class="gh-row gh-hunk"><td class="gh-num">…</td><td class="gh-num">…</td><td class="gh-sign"></td><td class="gh-code">${esc(r.text)}</td></tr>`);
      continue;
    }
    if (r.type === "meta") {
      trs.push(`<tr class="gh-row gh-meta"><td class="gh-num"></td><td class="gh-num"></td><td class="gh-sign"></td><td class="gh-code">${esc(r.text)}</td></tr>`);
      continue;
    }
    const cls =
      r.type === "add" ? "gh-add" : r.type === "del" ? "gh-del" : "gh-ctx";
    const lineNum = r.type === "del" ? r.oldNum : r.newNum || r.oldNum;
    const anchorKey = `${r.type}:${lineNum}`;
    const hasComments = commentsByAnchor.has(anchorKey);
    const isEditing = activeKey === anchorKey;
    const codeHtml = r.html !== null ? r.html : esc(r.text);
    const snippet = String(r.text || "").trim().slice(0, 140);
    const addBtn = file
      ? `<button type="button" class="gh-add-cmt-btn" data-diff-comment-open="1" data-file="${esc(file)}" data-line="${esc(lineNum)}" data-side="${esc(r.type)}" data-code="${esc(snippet)}" title="对此行添加评论">+</button>`
      : "";

    trs.push(
      `<tr class="gh-row ${cls}${hasComments ? " has-cmt" : ""}${isEditing ? " is-cmt-target" : ""}"><td class="gh-num">${addBtn}<span>${r.oldNum}</span></td><td class="gh-num">${r.newNum}</td><td class="gh-sign">${r.sign}</td><td class="gh-code">${codeHtml || " "}</td></tr>`,
    );

    const lineComments = commentsByAnchor.get(anchorKey) || [];
    for (const c of lineComments) {
      trs.push(renderSavedCommentRow(c));
    }
    if (isEditing) {
      trs.push(renderEditorRow(activeAnchor));
    }
  }

  return `<table class="gh-diff-table"><tbody>${trs.join("")}</tbody></table>`;
}

/**
 * Format one or more inline Diff review comments into a structured prompt
 * targeted at either Codex (for direct code modification) or Antigravity (for review/decision).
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
      : `请根据以下 ${valid.length} 条 Diff 行级评审意见逐条修改代码（修改后请验证通过）：`;

  const lines = [header, ""];
  valid.forEach((c, idx) => {
    const loc = c.line ? `${c.file}:${c.line}` : c.file;
    const sideLabel =
      c.side === "add"
        ? "新增行"
        : c.side === "del"
          ? "删除行"
          : c.side === "file"
            ? "整文件"
            : "上下文行";
    const codeHint = c.code ? ` \`${String(c.code).replaceAll("`", "'").slice(0, 100)}\`` : "";
    lines.push(`${idx + 1}. \`${loc}\`（${sideLabel}${codeHint}）`);
    lines.push(`   意见：${String(c.body).trim()}`);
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
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
    const rawHref = href.replaceAll("&amp;", "&");
    if (
      rawHref.startsWith("/") ||
      rawHref.startsWith("file://")
    ) {
      const filePath = rawHref
        .replace(/^file:\/\//, "")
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
