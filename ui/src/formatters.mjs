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
 * and intra-line changed-span highlights.
 */
export function renderGitHubDiffTable(lines = []) {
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

  const trs = rows.map((r) => {
    if (r.type === "hunk") {
      return `<tr class="gh-row gh-hunk"><td class="gh-num">…</td><td class="gh-num">…</td><td class="gh-sign"></td><td class="gh-code">${esc(r.text)}</td></tr>`;
    }
    if (r.type === "meta") {
      return `<tr class="gh-row gh-meta"><td class="gh-num"></td><td class="gh-num"></td><td class="gh-sign"></td><td class="gh-code">${esc(r.text)}</td></tr>`;
    }
    const cls =
      r.type === "add" ? "gh-add" : r.type === "del" ? "gh-del" : "gh-ctx";
    const codeHtml = r.html !== null ? r.html : esc(r.text);
    return `<tr class="gh-row ${cls}"><td class="gh-num">${r.oldNum}</td><td class="gh-num">${r.newNum}</td><td class="gh-sign">${r.sign}</td><td class="gh-code">${codeHtml || " "}</td></tr>`;
  });

  return `<table class="gh-diff-table"><tbody>${trs.join("")}</tbody></table>`;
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
