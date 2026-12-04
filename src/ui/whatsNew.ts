/**
 * "What's new" after an update. The notes are the README's version sections
 * ("## Title (v1.28.0)"); the README title line carries the current version.
 * The first run only stores the version; later runs show what's newer than the stored one.
 */
import README from "../../README.md?raw";
import { esc, inline, renderMarkdown } from "./markdown";

const KEY = "b3ar-charts:seen-version";
const MAX_SECTIONS = 8;

export interface NoteSection {
  title: string;
  version: string;
  body: string;
}

/** "1.27.1" → [1, 27, 1]; compares part by part (missing parts are 0). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

export function currentVersion(md = README): string | null {
  return /^# .*?\bv(\d+(?:\.\d+)*)\s*$/m.exec(md)?.[1] ?? null;
}

/** Every "## … (vX.Y.Z)" section, newest first. */
export function parseSections(md = README): NoteSection[] {
  const out: NoteSection[] = [];
  const lines = md.split(/\r?\n/);
  let cur: NoteSection | null = null;
  let body: string[] = [];
  let fence = false;
  const flush = () => {
    if (cur) out.push({ ...cur, body: body.join("\n").trim() });
    cur = null;
    body = [];
  };
  for (const line of lines) {
    if (line.startsWith("```")) fence = !fence;
    if (!fence && line.startsWith("## ")) {
      flush();
      const m = /^## (.*?)\s*\(v(\d+(?:\.\d+)*)[^)]*\)\s*$/.exec(line);
      if (m) cur = { title: m[1], version: m[2], body: "" };
      continue;
    }
    if (cur) body.push(line);
  }
  flush();
  return out.sort((a, b) => compareVersions(b.version, a.version));
}

/** Sections newer than `seen`, up to and including `current`. */
export function notesSince(seen: string, current: string, md = README): NoteSection[] {
  return parseSections(md).filter((s) => compareVersions(s.version, seen) > 0 && compareVersions(s.version, current) <= 0);
}

// ---------------------------------------------------------------- dialog

export class WhatsNew {
  private backdrop: HTMLDivElement | null = null;

  /** On startup: the first run stores the version; an update shows the new notes once. */
  checkOnStart(): void {
    const cur = currentVersion();
    if (!cur) return;
    let seen: string | null = null;
    try {
      seen = localStorage.getItem(KEY);
      localStorage.setItem(KEY, cur);
    } catch {
      return;
    }
    if (!seen || compareVersions(cur, seen) <= 0) return;
    const notes = notesSince(seen, cur);
    if (notes.length) this.open(notes, `Updated to v${cur}`);
  }

  /** The notes since `seen` (default: the latest few versions). */
  open(notes = parseSections().slice(0, 3), title = "What's new"): void {
    this.close();
    const shown = notes.slice(0, MAX_SECTIONS);
    const b = document.createElement("div");
    b.className = "modal-backdrop";
    b.innerHTML = `
      <div class="modal whats-new" role="dialog">
        <div class="modal-head"><span class="modal-title"></span><button class="modal-close" title="Close">✕</button></div>
        <div class="wn-body"></div>
        <div class="settings-foot"><span class="wn-more"></span><span class="spacer"></span><button class="btn primary wn-ok">Ok</button></div>
      </div>`;
    b.querySelector(".modal-title")!.textContent = title;
    b.querySelector(".wn-body")!.innerHTML = shown.map((s) => `<section><h3>${inline(s.title)} <span class="wn-ver">v${esc(s.version)}</span></h3>${renderMarkdown(s.body)}</section>`).join("");
    if (notes.length > shown.length) b.querySelector(".wn-more")!.textContent = `${notes.length - shown.length} older version${notes.length - shown.length === 1 ? "" : "s"} not shown; the README has them all.`;
    const close = () => this.close();
    b.querySelector(".modal-close")!.addEventListener("click", close);
    b.querySelector(".wn-ok")!.addEventListener("click", close);
    b.addEventListener("pointerdown", (e) => {
      if (e.target === b) close();
    });
    b.addEventListener("keydown", (e) => {
      if (e.key === "Escape") close();
    });
    document.body.append(b);
    this.backdrop = b;
    (b.querySelector(".wn-ok") as HTMLButtonElement).focus();
  }

  close(): void {
    this.backdrop?.remove();
    this.backdrop = null;
  }

  get isOpen(): boolean {
    return !!this.backdrop;
  }
}
