/**
 * The AI panel: a chat beside the charts that can read them and act on them through the same
 * tools AI apps get over MCP. Runs on the user's own API key (Claude, Gemini or OpenAI).
 * Also draws the API key part of Settings → AI.
 */
import { renderMarkdown } from "../ui/markdown";
import { toast } from "../ui/toast";
import { inTauri } from "../ui/saveFile";
import { TOOL_DEFS } from "../mcp/tools";
import { AiChat, type ChatHost } from "./chat";
import { PROVIDERS, providerInfo, usableModels, type AssistantMsg, type Attachment, type Msg, type ProviderId, type ToolResultItem } from "./providers";
import { defaultTransport, type KeyInfo, type ModelInfo, type Transport } from "./transport";

const OPEN_KEY = "b3ar-charts:ai-panel";
const WIDTH_KEY = "b3ar-charts:ai-panel-width";
/** Cached model lists (the version changes when the filtering does, so old lists aren't reused). */
const MODELS_KEY = "b3ar-charts:ai-models2:";
const REFRESH = "__refresh";
/** A paste longer than this becomes an attachment instead of filling the message box. */
const PASTE_LINES = 25;
const PASTE_CHARS = 2000;
/** Largest file the panel takes (text). */
const MAX_FILE = 1_000_000;

/** A name for pasted text: the Pine Script title when it is one. */
export function nameForText(text: string): string {
  const title = /^\s*(?:indicator|strategy|library)\s*\(\s*(?:title\s*=\s*)?["']([^"']{1,60})["']/m.exec(text)?.[1];
  if (title) return `${title}.pine`;
  if (/^\s*\/\/\s*@version\s*=/m.test(text)) return "Pine Script.pine";
  return "Pasted text.txt";
}

const lineCount = (t: string) => t.split("\n").length;

const EXAMPLES = [
  "What's on my chart right now?",
  "Write an indicator that marks bars where delta flips positive on above-average volume. Test it, then add it to my chart.",
  "Convert this Pine Script to Chartscript and add it:\n\n",
  "Compare my last 20 bars' delta with their price change. Anything stand out?",
];

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

const fmtTokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

export interface AiPanelHost extends ChatHost {
  openSettings(): void;
}

export class AiPanel {
  readonly root = h("aside", "ofp ai-panel hidden");
  readonly button = h("button", "tb-icon ofp-toggle");
  readonly chat: AiChat;
  private readonly head = h("div", "ai-head");
  private readonly providerSel = h("select", "ai-sel");
  private readonly modelSel = h("select", "ai-sel ai-model");
  private readonly list = h("div", "ai-msgs");
  private readonly foot = h("div", "ai-foot");
  private readonly input = h("textarea", "ai-input");
  private readonly sendBtn = h("button", "ai-send");
  private readonly usage = h("div", "ai-usage");
  private readonly chips = h("div", "ai-chips");
  private readonly fileInput = h("input");
  private attachments: Attachment[] = [];
  private keys: KeyInfo[] = [];
  private models = new Map<ProviderId, ModelInfo[]>();
  private readonly settingsListeners = new Set<() => void>();
  private settingsNote: Partial<Record<ProviderId, { ok: boolean; text: string }>> = {};
  private rendered = 0;
  private raf = 0;

  constructor(
    private readonly host: AiPanelHost,
    private transport: Transport = defaultTransport(),
  ) {
    this.chat = new AiChat(transport, host);
    this.button.title = "AI panel";
    this.button.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8z"/><path d="M18.5 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/></svg>`;
    this.button.onclick = () => this.toggle();

    const resize = h("div", "ai-resize");
    resize.title = "Drag to resize";
    resize.addEventListener("pointerdown", (e) => this.dragWidth(e));
    const newBtn = h("button", "ai-icon", "New chat");
    newBtn.title = "Start a new chat";
    newBtn.onclick = () => {
      this.chat.clear();
      this.input.focus();
    };
    const gear = h("button", "ai-icon ai-gear");
    gear.title = "API keys (Settings → AI)";
    gear.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>`;
    gear.onclick = () => this.host.openSettings();
    const close = h("button", "ai-icon", "✕");
    close.title = "Close";
    close.onclick = () => this.toggle(false);
    this.providerSel.title = "AI provider";
    this.modelSel.title = "Model";
    this.providerSel.onchange = () => void this.pickProvider(this.providerSel.value as ProviderId);
    this.modelSel.onchange = () => {
      if (this.modelSel.value === REFRESH) void this.refreshModels();
      else this.chat.setModel(this.chat.provider, this.modelSel.value);
    };
    this.head.append(this.providerSel, this.modelSel, h("span", "ai-spacer"), newBtn, gear, close);

    this.input.rows = 1;
    this.input.placeholder = "Ask anything, or attach a Pine Script…";
    this.input.addEventListener("input", () => this.autosize());
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.submit();
      }
    });
    this.sendBtn.onclick = () => (this.chat.busy ? this.chat.cancel() : this.submit());
    // Long pastes and files go in as attachments (the message box stays small).
    this.input.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (text.length > PASTE_CHARS || lineCount(text) > PASTE_LINES) {
        e.preventDefault();
        this.attach({ name: nameForText(text), text });
      }
    });
    const clip = h("button", "ai-attach");
    clip.title = "Attach a file (Pine Script, .txt, …) — or drop it here";
    clip.innerHTML = `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9"/></svg>`;
    this.fileInput.type = "file";
    this.fileInput.multiple = true;
    this.fileInput.accept = ".pine,.txt,.ts,.js,.md,.csv,.json,.log,text/*";
    this.fileInput.style.display = "none";
    this.fileInput.onchange = () => {
      void this.attachFiles([...(this.fileInput.files ?? [])]);
      this.fileInput.value = "";
    };
    clip.onclick = () => this.fileInput.click();
    this.root.addEventListener("dragover", (e) => {
      if (e.dataTransfer?.types.includes("Files")) {
        e.preventDefault();
        this.root.classList.add("drop");
      }
    });
    this.root.addEventListener("dragleave", (e) => {
      if (e.target === this.root || !this.root.contains(e.relatedTarget as Node)) this.root.classList.remove("drop");
    });
    this.root.addEventListener("drop", (e) => {
      this.root.classList.remove("drop");
      const files = [...(e.dataTransfer?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      void this.attachFiles(files);
    });
    const row = h("div", "ai-compose");
    row.append(clip, this.input, this.sendBtn, this.fileInput);
    this.foot.append(this.chips, row, this.usage);
    this.root.append(resize, this.head, this.list, this.foot);

    const w = Number(localStorage.getItem(WIDTH_KEY));
    if (w >= 280 && w <= 900) this.root.style.width = `${w}px`;
    this.chat.onChange(() => this.schedule());
    if (localStorage.getItem(OPEN_KEY) === "1") this.toggle(true);
    void this.refreshKeys();
  }

  /** Swaps how requests are sent (tests use a fake provider). */
  useTransport(t: Transport): Promise<void> {
    this.transport = t;
    this.chat.transport = t;
    return this.refreshKeys();
  }

  get open(): boolean {
    return !this.root.classList.contains("hidden");
  }

  toggle(on = !this.open): void {
    this.root.classList.toggle("hidden", !on);
    this.button.classList.toggle("active", on);
    localStorage.setItem(OPEN_KEY, on ? "1" : "0");
    if (on) {
      this.rendered = 0;
      this.render();
      this.input.focus();
      setTimeout(() => this.input.focus(), 50);
    }
    window.dispatchEvent(new Event("resize"));
  }

  /** Puts text in the composer (e.g. "Explain this indicator"). */
  prompt(text: string, send = false): void {
    this.toggle(true);
    this.input.value = text;
    this.autosize();
    if (send) this.submit();
    else this.input.focus();
  }

  /** Adds text to send with the next message. */
  attach(a: Attachment): void {
    this.attachments.push(a);
    this.drawChips();
    this.input.focus();
  }

  private async attachFiles(files: File[]): Promise<void> {
    for (const f of files) {
      if (f.size > MAX_FILE) {
        toast(`${f.name} is too large (over 1 MB).`, "error");
        continue;
      }
      const text = await f.text();
      // Binary files read as text are full of replacement characters.
      if ((text.match(/\uFFFD/g)?.length ?? 0) > 20) {
        toast(`${f.name} doesn't look like a text file.`, "error");
        continue;
      }
      this.attach({ name: f.name, text });
    }
  }

  private drawChips(): void {
    this.chips.innerHTML = "";
    this.attachments.forEach((a, i) => {
      const chip = h("span", "ai-chip");
      chip.title = a.text.slice(0, 400);
      chip.append(h("span", "ai-chip-name", a.name), h("span", "ai-chip-size", `${lineCount(a.text)} lines`));
      const x = h("button", "ai-chip-x", "✕");
      x.title = "Remove";
      x.onclick = () => {
        this.attachments.splice(i, 1);
        this.drawChips();
      };
      chip.append(x);
      this.chips.append(chip);
    });
  }

  private submit(): void {
    const text = this.input.value;
    if ((!text.trim() && !this.attachments.length) || this.chat.busy) return;
    if (!this.ready()) {
      toast("Add an API key first (Settings → AI).", "error");
      this.host.openSettings();
      return;
    }
    const files = this.attachments;
    // A file on its own: say what to do with it.
    const ask = text.trim() || (files.some((a) => a.name.endsWith(".pine")) ? "Convert this Pine Script to Chartscript, test it, then add it to my chart." : "Here's a file.");
    this.input.value = "";
    this.attachments = [];
    this.drawChips();
    this.autosize();
    void this.chat.send(ask, files);
  }

  private ready(): boolean {
    return this.keys.some((k) => k.key) && !!this.keys.find((k) => k.provider === this.chat.provider)?.key && !!this.chat.model;
  }

  private autosize(): void {
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(220, this.input.scrollHeight)}px`;
  }

  private dragWidth(e: PointerEvent): void {
    e.preventDefault();
    const startX = e.clientX;
    const startW = this.root.getBoundingClientRect().width;
    const move = (ev: PointerEvent) => {
      const w = Math.max(280, Math.min(900, startW + (startX - ev.clientX)));
      this.root.style.width = `${w}px`;
      window.dispatchEvent(new Event("resize"));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      localStorage.setItem(WIDTH_KEY, String(Math.round(this.root.getBoundingClientRect().width)));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  // ---------------------------------------------------------------- keys and models

  async refreshKeys(): Promise<void> {
    try {
      this.keys = await this.transport.keys();
    } catch {
      this.keys = [];
    }
    const have = this.keys.filter((k) => k.key).map((k) => k.provider);
    // Keep the chosen provider if it has a key, else the first one that does.
    if (have.length && !have.includes(this.chat.provider)) await this.pickProvider(have[0]);
    // Load its model list too (the saved model alone isn't a list to choose from).
    else if (have.includes(this.chat.provider)) await this.pickProvider(this.chat.provider);
    this.fillSelects();
    this.schedule();
    for (const fn of this.settingsListeners) fn();
  }

  private cachedModels(p: ProviderId): ModelInfo[] | null {
    try {
      const v = JSON.parse(localStorage.getItem(MODELS_KEY + p) ?? "null") as { at: number; models: ModelInfo[] } | null;
      return v && Date.now() - v.at < 86400_000 ? v.models : null;
    } catch {
      return null;
    }
  }

  /** The provider's models (cached for a day; `fresh` asks again). */
  async loadModels(p: ProviderId, fresh = false): Promise<ModelInfo[]> {
    const cached = fresh ? null : this.cachedModels(p);
    const list = usableModels(p, cached ?? (await this.transport.models(p)));
    if (!cached) localStorage.setItem(MODELS_KEY + p, JSON.stringify({ at: Date.now(), models: list }));
    this.models.set(p, list);
    return list;
  }

  /** Asks the provider for its models again (new ones show up without waiting a day). */
  private async refreshModels(): Promise<void> {
    const p = this.chat.provider;
    try {
      const list = await this.loadModels(p, true);
      toast(`${providerInfo(p).name}: ${list.length} models`);
    } catch (e) {
      toast(`Couldn't load the model list: ${String(e)}`, "error");
    }
    this.fillSelects();
  }

  private async pickProvider(p: ProviderId): Promise<void> {
    const info = providerInfo(p);
    let model = this.chat.provider === p && this.chat.model ? this.chat.model : "";
    try {
      const list = await this.loadModels(p);
      if (!model || !list.some((m) => m.id === model)) model = info.pickModel(list) ?? info.fallbackModel;
    } catch {
      model ||= info.fallbackModel;
    }
    this.chat.setModel(p, model);
    this.fillSelects();
  }

  private fillSelects(): void {
    const have = this.keys.filter((k) => k.key).map((k) => k.provider);
    this.providerSel.innerHTML = "";
    for (const p of PROVIDERS.filter((x) => have.includes(x.id))) this.providerSel.append(new Option(p.name, p.id, false, p.id === this.chat.provider));
    this.providerSel.disabled = this.chat.busy || have.length < 2;
    this.modelSel.innerHTML = "";
    const list = this.models.get(this.chat.provider) ?? [];
    const opts = list.some((m) => m.id === this.chat.model) || !this.chat.model ? list : [{ id: this.chat.model, name: this.chat.model }, ...list];
    for (const m of opts) this.modelSel.append(new Option(m.name, m.id, false, m.id === this.chat.model));
    if (this.keys.some((k) => k.provider === this.chat.provider && k.key)) {
      const sep = new Option("──────────", "");
      sep.disabled = true;
      this.modelSel.append(sep, new Option("Refresh the model list", REFRESH));
    }
    this.modelSel.disabled = this.chat.busy;
    this.head.classList.toggle("nokeys", !have.length);
  }

  // ---------------------------------------------------------------- drawing

  private schedule(): void {
    if (!this.open || this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.render();
    });
  }

  private render(): void {
    const c = this.chat;
    const atBottom = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 40;
    const msgs: (Msg | AssistantMsg)[] = c.streaming ? [...c.msgs, c.streaming] : c.msgs;
    // Messages before the last two don't change: keep their elements.
    const keep = Math.min(this.rendered, Math.max(0, msgs.length - 3));
    while (this.list.children.length > keep) this.list.lastElementChild!.remove();
    if (!msgs.length) this.list.append(this.emptyState());
    for (let i = keep; i < msgs.length; i++) this.list.append(this.messageEl(msgs, i));
    this.rendered = msgs.length;
    if (c.error) this.list.append(this.errorBox(c.error));
    if (c.waiting) this.list.append(h("div", "ai-thinking ai-waiting", c.waiting.text));
    else if (c.busy && !c.running && !(c.streaming?.parts.length ?? 0)) this.list.append(h("div", "ai-thinking", "Thinking…"));
    if (atBottom || c.busy) this.list.scrollTop = this.list.scrollHeight;
    this.sendBtn.textContent = c.busy ? "Stop" : "Send";
    this.sendBtn.classList.toggle("stop", c.busy);
    const t = c.totals;
    const info = this.keys.length ? providerInfo(c.provider) : null;
    this.usage.textContent = t.input || t.output ? `This chat: ${fmtTokens(t.input)} tokens in, ${fmtTokens(t.output)} out${info ? ` · ${info.name}` : ""}` : "";
    this.providerSel.disabled = c.busy || this.providerSel.options.length < 2;
    this.modelSel.disabled = c.busy;
  }

  /** The error, with Try again and a way to carry on with another model. */
  private errorBox(error: string): HTMLElement {
    const c = this.chat;
    const box = h("div", "ai-error");
    box.append(h("div", "ai-error-text", error));
    const row = h("div", "ai-error-actions");
    const retry = h("button", "btn", "Try again");
    retry.onclick = () => void c.retry();
    row.append(retry);
    const have = PROVIDERS.filter((p) => this.keys.find((k) => k.provider === p.id)?.key);
    const sel = h("select", "ai-sel ai-switch");
    sel.title = "Switch to another model and try again";
    sel.append(new Option("Switch model and try again…", ""));
    let missing = false;
    for (const p of have) {
      const list = this.models.get(p.id);
      if (!list) {
        missing = true;
        continue;
      }
      const g = document.createElement("optgroup");
      g.label = p.name;
      // The provider's suggested model first, then the rest.
      const pick = p.pickModel(list);
      const ordered = [...list].sort((a, b) => Number(b.id === pick) - Number(a.id === pick));
      for (const m of ordered) if (!(p.id === c.provider && m.id === c.model)) g.append(new Option(m.id === pick ? `${m.name} (suggested)` : m.name, `${p.id}|${m.id}`));
      if (g.children.length) sel.append(g);
    }
    if (missing) void this.loadAllModels();
    sel.onchange = () => {
      const [p, m] = sel.value.split("|") as [ProviderId, string];
      if (!p || !m) return;
      c.setModel(p, m);
      this.fillSelects();
      void c.retry();
    };
    row.append(sel);
    box.append(row);
    return box;
  }

  private loadingModels = false;

  /** Model lists of every provider with a key (for the switch menu). */
  private async loadAllModels(): Promise<void> {
    if (this.loadingModels) return;
    this.loadingModels = true;
    for (const k of this.keys) {
      if (!k.key || this.models.has(k.provider)) continue;
      try {
        await this.loadModels(k.provider);
      } catch {
        this.models.set(k.provider, []);
      }
    }
    this.loadingModels = false;
    this.rendered = Math.max(0, this.rendered - 1);
    this.schedule();
  }

  private emptyState(): HTMLElement {
    const box = h("div", "ai-empty");
    if (!inTauri()) {
      box.append(h("p", "", "The AI panel works in the desktop app."));
      return box;
    }
    if (!this.keys.some((k) => k.key)) {
      box.append(h("p", "", "Chat with Claude, Gemini or ChatGPT about your charts. It can read your bars and indicators, write and test Chartscript, convert Pine Script, and add indicators."));
      box.append(h("p", "", "It uses your own API key. Gemini has a free tier."));
      const b = h("button", "btn primary", "Add an API key");
      b.onclick = () => this.host.openSettings();
      box.append(b);
      return box;
    }
    box.append(h("p", "", "Ask about your charts, or describe an indicator to build. Try:"));
    for (const ex of EXAMPLES) {
      const b = h("button", "ai-example", ex.trim());
      b.onclick = () => {
        this.input.value = ex;
        this.autosize();
        this.input.focus();
        if (!ex.endsWith("\n")) this.submit();
      };
      box.append(b);
    }
    return box;
  }

  private messageEl(msgs: Msg[], i: number): HTMLElement {
    const m = msgs[i];
    if (m.role === "user") {
      const d = h("div", "ai-msg ai-user");
      if (m.text) d.append(h("div", "", m.text));
      for (const a of m.attachments ?? []) {
        const f = h("details", "ai-file");
        const s = h("summary");
        s.append(h("span", "ai-chip-name", a.name), h("span", "ai-chip-size", `${lineCount(a.text)} lines`));
        f.append(s, h("pre", "", a.text));
        d.append(f);
      }
      return d;
    }
    if (m.role === "tool") return h("div", "ai-hidden");
    const results = new Map<string, ToolResultItem>();
    const next = msgs[i + 1];
    if (next?.role === "tool") for (const r of next.results) results.set(r.id, r);
    const d = h("div", "ai-msg ai-bot");
    for (const p of m.parts) {
      if (p.type === "text") {
        if (!p.text.trim()) continue;
        const t = h("div", "ai-text");
        t.innerHTML = renderMarkdown(p.text);
        for (const pre of t.querySelectorAll("pre")) {
          const copy = h("button", "ai-copy", "Copy");
          copy.onclick = () => void navigator.clipboard?.writeText(pre.textContent ?? "").then(() => toast("Copied"));
          pre.append(copy);
        }
        d.append(t);
      } else d.append(this.toolCard(p.id, p.name, p.args, results.get(p.id)));
    }
    if (m.stop === "stopped") d.append(h("div", "ai-note", "Stopped."));
    else if (m.stop === "max_tokens" || m.stop === "MAX_TOKENS" || m.stop === "length") d.append(h("div", "ai-note", "The reply hit the length limit."));
    return d;
  }

  private toolCard(id: string, name: string, args: Record<string, unknown>, r: ToolResultItem | undefined): HTMLElement {
    const def = TOOL_DEFS.find((t) => t.name === name);
    const card = h("details", "ai-tool");
    const sum = h("summary");
    const state = !r ? (this.chat.running === id ? "run" : this.chat.busy ? "wait" : "none") : r.isError ? "err" : "ok";
    sum.append(h("span", `ai-dot ${state}`), h("span", "ai-tool-name", def?.title ?? name));
    const brief = this.briefArgs(name, args);
    if (brief) sum.append(h("span", "ai-tool-arg", brief));
    if (r?.ms !== undefined) sum.append(h("span", "ai-tool-ms", `${Math.round(r.ms)} ms`));
    card.append(sum);
    const body = h("div", "ai-tool-body");
    const a = { ...args };
    const src = typeof a.source === "string" ? (a.source as string) : null;
    delete a.source;
    if (Object.keys(a).length) body.append(h("pre", "ai-args", JSON.stringify(a, null, 1)));
    if (src) body.append(h("pre", "ai-src", src));
    if (r) for (const c of r.content) if (c.type === "text") body.append(h("pre", `ai-out${r.isError ? " err" : ""}`, c.text.length > 4000 ? `${c.text.slice(0, 4000)}\n…` : c.text));
    card.append(body);
    const wrap = h("div", "ai-tool-wrap");
    wrap.append(card);
    // Chart pictures show without opening the card.
    if (r) for (const c of r.content) if (c.type === "image") {
      const img = h("img", "ai-img");
      img.src = `data:${c.mimeType};base64,${c.data}`;
      img.alt = "Chart picture";
      wrap.append(img);
    }
    return wrap;
  }

  private briefArgs(name: string, a: Record<string, unknown>): string {
    if (name === "add_indicator" || name === "list_indicators") return String(a.id ?? a.query ?? "");
    if (name === "save_script") return String(a.script_id ?? a.name ?? "");
    if (name === "set_chart") return [a.symbol, a.timeframe, a.chart_type].filter(Boolean).join(" ");
    if (name === "get_bars" && a.count) return `${a.count} bars`;
    if (name === "run_script" && a.script_id) return String(a.script_id);
    if (name === "search_symbols") return String(a.query ?? "");
    return "";
  }

  // ---------------------------------------------------------------- Settings → AI (keys)

  onSettingsChange(fn: () => void): () => void {
    this.settingsListeners.add(fn);
    return () => this.settingsListeners.delete(fn);
  }

  renderSettings(el: HTMLElement): void {
    const group = h("div", "settings-group", "AI panel");
    el.append(group);
    el.append(
      h(
        "div",
        "settings-note",
        "Chat with an AI beside your charts (the ✦ button in the top bar, or Alt+I). It uses the same tools as AI apps, on your own API key: requests go from this computer straight to the provider, and the key is kept in the app's data folder, not in the window.",
      ),
    );
    if (!inTauri()) {
      el.append(h("div", "settings-note", "API keys work in the desktop app."));
      return;
    }
    for (const p of PROVIDERS) {
      const have = this.keys.find((k) => k.provider === p.id)?.key ?? null;
      const row = h("div", "ai-key-row");
      const name = h("div", "ai-key-name");
      name.append(h("b", "", p.name), h("span", have ? "ai-key-on" : "ai-key-off", have ? ` ${have}` : " No key"));
      const field = h("input", "ai-key-input");
      field.type = "password";
      field.placeholder = have ? "Paste a new key to replace it" : "Paste API key";
      field.autocomplete = "off";
      field.spellcheck = false;
      const save = h("button", "btn", "Save");
      save.onclick = () => void this.saveKey(p.id, field.value);
      field.addEventListener("keydown", (e) => {
        if (e.key === "Enter") void this.saveKey(p.id, field.value);
      });
      const ctl = h("div", "ai-key-ctl");
      ctl.append(field, save);
      if (have) {
        const rm = h("button", "btn", "Remove");
        rm.onclick = () => void this.saveKey(p.id, null);
        ctl.append(rm);
      }
      row.append(name, ctl, h("div", "settings-note ai-key-hint", `Get a key: ${p.keyUrl}. ${p.keyHint}`));
      const note = this.settingsNote[p.id];
      if (note) row.append(h("div", `settings-note ${note.ok ? "mcp-ok" : "mcp-error"}`, note.text));
      el.append(row);
    }
    el.append(h("div", "settings-note", "Sign in with ChatGPT (using your ChatGPT plan instead of a key) needs OpenAI to approve FutureCharts first. Until then, ChatGPT works with an OpenAI API key."));
  }

  private async saveKey(p: ProviderId, key: string | null): Promise<void> {
    try {
      if (key !== null && !key.trim()) return;
      await this.transport.setKey(p, key);
      if (key === null) {
        this.settingsNote[p] = { ok: true, text: "Key removed." };
        localStorage.removeItem(MODELS_KEY + p);
      } else {
        // Check it works by listing the models.
        try {
          const list = await this.loadModels(p, true);
          this.settingsNote[p] = { ok: true, text: `Key works: ${list.length} models available.` };
          if (!this.keys.some((k) => k.key) || this.chat.provider === p) await this.pickProvider(p);
        } catch (e) {
          this.settingsNote[p] = { ok: false, text: `Saved, but checking it failed: ${String(e)}` };
        }
      }
    } catch (e) {
      this.settingsNote[p] = { ok: false, text: String(e) };
    }
    await this.refreshKeys();
  }
}
