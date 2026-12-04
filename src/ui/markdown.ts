/** Markdown to HTML: the subset the README and AI replies use (headings, lists, code, tables, bold, italics, links). */

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function inline(s: string): string {
  const codes: string[] = [];
  let t = s.replace(/`([^`]+)`/g, (_, c: string) => `\u0000${codes.push(c) - 1}\u0000`);
  t = esc(t)
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, "$1<i>$2</i>")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1");
  return t.replace(/\u0000(\d+)\u0000/g, (_, i: string) => `<code>${esc(codes[+i])}</code>`);
}

export function renderMarkdown(md: string): string {
  const lines = md.split("\n");
  const html: string[] = [];
  // Open lists: indent and tag per level.
  const lists: { indent: number; tag: "ul" | "ol" }[] = [];
  let para: string[] = [];
  let liOpen = false;
  const closePara = () => {
    if (para.length) html.push(`<p>${inline(para.join(" "))}</p>`);
    para = [];
  };
  const closeLists = (toIndent = -1) => {
    while (lists.length && lists[lists.length - 1].indent > toIndent) {
      if (liOpen) html.push("</li>");
      html.push(`</${lists.pop()!.tag}>`);
      liOpen = lists.length > 0;
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trimStart().startsWith("```")) {
      closePara();
      closeLists();
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i].trimStart().startsWith("```"); i++) code.push(lines[i]);
      html.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
      continue;
    }
    if (line.trimStart().startsWith("|")) {
      closePara();
      closeLists();
      const rows: string[][] = [];
      for (; i < lines.length && lines[i].trimStart().startsWith("|"); i++) {
        const cells = lines[i].trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
        if (!cells.every((c) => /^:?-+:?$/.test(c))) rows.push(cells);
      }
      i--;
      const [head, ...rest] = rows;
      html.push(
        `<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${rest.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`,
      );
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      closePara();
      closeLists();
      html.push(`<h4>${inline(h[2])}</h4>`);
      continue;
    }
    const li = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line);
    if (li) {
      closePara();
      const indent = li[1].length;
      const tag = /\d/.test(li[2]) ? "ol" : "ul";
      closeLists(indent);
      const top = lists[lists.length - 1];
      if (!top || top.indent < indent) {
        lists.push({ indent, tag });
        html.push(`<${tag}>`);
      } else if (liOpen) html.push("</li>");
      html.push(`<li>${inline(li[3])}`);
      liOpen = true;
      continue;
    }
    if (!line.trim()) {
      closePara();
      continue;
    }
    // A line under a list item that's indented continues it.
    if (lists.length && /^\s+/.test(line)) {
      html.push(" " + inline(line.trim()));
      continue;
    }
    closeLists();
    para.push(line.trim());
  }
  closePara();
  closeLists();
  return html.join("");
}
