/**
 * AI connections (MCP): the window side of the local MCP server.
 *
 * The Rust core receives calls from AI apps and sends them here as "mcp-request" events; this
 * runs the tool (tools.ts) and answers with `mcp_reply`. It also keeps the on/off setting, a
 * log of recent calls, shows what changes an AI made (with Undo), and draws Settings → AI.
 */
import { history } from "../history";
import { inTauri } from "../ui/saveFile";
import { toast } from "../ui/toast";
import { TOOL_DEFS, alertUndo, isChange, runTool, type ToolHost, type ToolResult } from "./tools";

export interface McpStatus {
  enabled: boolean;
  port: number | null;
  client: string;
  command: string;
  args: string[];
  file: string;
  url: string | null;
  token: string | null;
}

export interface Activity {
  time: number;
  client: string;
  tool: string;
  ok: boolean;
  ms: number;
  note: string;
}

interface Request {
  id: number;
  name: string;
  args: unknown;
  client: string;
}

/** AI apps the Settings page can set up, with how they're named. */
const APPS: { id: string; name: string; note: string }[] = [
  { id: "claude", name: "Claude Desktop", note: "Quit Claude Desktop completely (also from the tray) and open it again." },
  { id: "codex", name: "Codex by ChatGPT", note: "Start a new Codex session." },
  { id: "cursor", name: "Cursor", note: "Reload Cursor, then turn on futurecharts in Settings → MCP." },
  { id: "gemini", name: "Gemini CLI", note: "Start Gemini CLI again (/mcp lists the tools)." },
];

/** A short name for the AI app that sent a call ("Claude", "Codex"...). */
export function clientLabel(raw: string): string {
  const r = raw.toLowerCase();
  if (r.includes("claude")) return "Claude";
  if (r.includes("codex")) return "Codex";
  if (r.includes("chatgpt") || r.includes("openai")) return "ChatGPT";
  if (r.includes("gemini")) return "Gemini";
  if (r.includes("cursor")) return "Cursor";
  return raw ? raw : "An AI app";
}

function firstText(r: ToolResult): string {
  const t = r.content.find((c) => c.type === "text");
  return t && t.type === "text" ? t.text : "";
}

/** What a change tool did, in a few words ("added RSI to chart 1"). */
function describeChange(name: string, r: ToolResult, charts: number): string {
  let o: Record<string, unknown> = {};
  try {
    o = JSON.parse(firstText(r).split("\n\n")[0]) as Record<string, unknown>;
  } catch {
    /* not JSON */
  }
  const on = typeof o.chart === "number" && charts > 1 ? ` on chart ${o.chart + 1}` : "";
  switch (name) {
    case "add_indicator":
      return `added ${o.added ?? "an indicator"}${on}`;
    case "update_indicator":
      return `changed ${o.updated ?? "an indicator"}${on}`;
    case "remove_indicator":
      return `removed ${o.removed ?? "an indicator"}${on}`;
    case "save_script":
      return `saved the script ${o.script_id ?? ""}`.trim();
    case "create_alert":
      return `created the alert “${o.name ?? ""}”`;
    case "delete_alert":
      return `deleted the alert “${o.name ?? ""}”`;
    case "set_chart":
      return `switched ${typeof o.chart === "number" && charts > 1 ? `chart ${o.chart + 1}` : "the chart"} to ${[o.symbol, o.timeframe].filter(Boolean).join(" ")}`;
    default:
      return `used ${name}`;
  }
}

export class McpConnection {
  status: McpStatus | null = null;
  readonly log: Activity[] = [];
  private readonly listeners = new Set<() => void>();
  private error = "";
  private note = "";

  constructor(private readonly host: ToolHost) {}

  /**
   * Starts answering calls. The server itself is in the Rust core, which turns it back on at
   * startup when it was on (the setting is kept in mcp.json).
   */
  async init(): Promise<void> {
    if (!inTauri()) return;
    const { listen } = await import("@tauri-apps/api/event");
    const { invoke } = await import("@tauri-apps/api/core");
    await listen<Request>("mcp-request", (e) => void this.handle(e.payload));
    await invoke("mcp_ready");
    await this.refresh();
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  async refresh(): Promise<void> {
    if (!inTauri()) return;
    const { invoke } = await import("@tauri-apps/api/core");
    this.status = await invoke<McpStatus>("mcp_status");
    this.emit();
  }

  async setEnabled(on: boolean): Promise<void> {
    if (!inTauri()) return;
    const { invoke } = await import("@tauri-apps/api/core");
    try {
      this.status = await invoke<McpStatus>("mcp_set_enabled", { on });
      this.error = "";
    } catch (e) {
      this.error = String(e);
    }
    this.emit();
  }

  /** Adds FutureCharts to an AI app's settings (turning connections on). */
  async install(appId: string): Promise<void> {
    const app = APPS.find((a) => a.id === appId);
    const { invoke } = await import("@tauri-apps/api/core");
    try {
      if (!this.status?.enabled) await this.setEnabled(true);
      const files = await invoke<string[]>("mcp_install", { client: appId });
      this.error = "";
      this.note = `Added to ${app?.name ?? appId}: ${files.join(", ")}. ${app?.note ?? ""}`;
    } catch (e) {
      this.note = "";
      this.error = String(e);
    }
    this.emit();
  }

  /** Runs one call from an AI app (also used by tests in the browser). */
  async call(name: string, args: unknown, client = ""): Promise<ToolResult> {
    const t0 = performance.now();
    // Undo steps the tool records (adding, changing or removing an indicator).
    let step = 0;
    const off = history.onRecord((_label, id) => (step = id));
    let r: ToolResult;
    try {
      r = await runTool(this.host, name, args);
    } finally {
      off();
    }
    const ms = performance.now() - t0;
    const who = clientLabel(client || this.status?.client || "");
    this.log.unshift({ time: Date.now(), client: who, tool: name, ok: !r.isError, ms, note: r.isError ? firstText(r).slice(0, 160) : "" });
    if (this.log.length > 100) this.log.length = 100;
    if (isChange(name) && !r.isError) {
      const s = step;
      const own = alertUndo(this.host, name, r);
      const undo = own ? { label: "Undo", run: own } : s ? { label: "Undo", run: () => void (history.undoStep(s) || toast("Can't undo that now: something else changed since.", "error")) } : undefined;
      toast(`${who} ${describeChange(name, r, this.host.workspace.charts.length)}`, "ok", 6000, undo);
    }
    this.emit();
    return r;
  }

  private async handle(req: Request): Promise<void> {
    const { invoke } = await import("@tauri-apps/api/core");
    try {
      const result = await this.call(req.name, req.args, req.client);
      await invoke("mcp_reply", { id: req.id, result, error: null });
    } catch (e) {
      await invoke("mcp_reply", { id: req.id, result: null, error: String(e) });
    }
  }

  // ---------------------------------------------------------------- Settings → AI

  render(el: HTMLElement): void {
    el.innerHTML = "";
    const add = (html: string, cls = "settings-note"): HTMLDivElement => {
      const d = document.createElement("div");
      d.className = cls;
      d.innerHTML = html;
      el.append(d);
      return d;
    };
    const group = (t: string) => add(t, "settings-group");
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

    group("AI apps (MCP)");
    add(
      "Lets an AI app you already use (Claude Desktop, Codex by ChatGPT, Cursor, Gemini CLI) work with FutureCharts on your own plan: read your charts and bars, write and test Chartscript, convert Pine Script, and add indicators. It only connects from this computer, it can only do what the tools allow (no trading), and changes it makes show here with Undo.",
    );
    if (!inTauri()) {
      add("AI connections work in the desktop app.");
      return;
    }
    const st = this.status;
    const row = document.createElement("label");
    row.className = "ai-check";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = !!st?.enabled;
    cb.addEventListener("change", () => void this.setEnabled(cb.checked));
    const name = document.createElement("span");
    name.textContent = "Allow AI apps to connect";
    row.append(cb, name);
    el.append(row);
    add(st?.enabled ? `On: listening on 127.0.0.1:${st.port}${st.client ? `. Last connected: ${esc(clientLabel(st.client))}.` : "."}` : "Off: AI apps see the tools but can't use them.", "settings-note mcp-state");
    if (this.error) add(esc(this.error), "settings-note mcp-error");

    group("Set up an AI app");
    const apps = document.createElement("div");
    apps.className = "mcp-apps";
    for (const a of APPS) {
      const b = document.createElement("button");
      b.className = "btn";
      b.textContent = `Add to ${a.name}`;
      b.addEventListener("click", () => void this.install(a.id));
      apps.append(b);
    }
    el.append(apps);
    if (this.note) add(esc(this.note), "settings-note mcp-ok");
    add("This adds an entry named <b>futurecharts</b> to the app's MCP settings (a backup of the file is kept next to it). For other apps, add a local (stdio) MCP server with this command:");
    const cmd = st ? `"${st.command}" ${st.args.join(" ")}` : "";
    const pre = add(esc(cmd), "mcp-code");
    pre.title = "Click to copy";
    pre.addEventListener("click", () => void navigator.clipboard?.writeText(cmd).then(() => toast("Copied")));
    if (st?.url && st.token) {
      const details = document.createElement("details");
      details.className = "mcp-advanced";
      details.innerHTML = `<summary>HTTP address (for apps that connect by URL)</summary><div class="settings-note">URL <code>${esc(st.url)}</code> with the header <code>Authorization: Bearer &lt;token&gt;</code>. The token is in <code>${esc(st.file)}</code>.</div>`;
      el.append(details);
    }

    group("Recent activity");
    if (!this.log.length) add("No calls yet.");
    else {
      const list = document.createElement("div");
      list.className = "mcp-log";
      for (const a of this.log.slice(0, 20)) {
        const r = document.createElement("div");
        r.className = `mcp-log-row${a.ok ? "" : " err"}`;
        const tool = TOOL_DEFS.find((d) => d.name === a.tool)?.title ?? a.tool;
        r.innerHTML = `<span class="t">${new Date(a.time).toLocaleTimeString()}</span><span>${esc(a.client)}</span><span>${esc(tool)}</span><span class="ms">${Math.round(a.ms)} ms</span>`;
        if (a.note) r.title = a.note;
        list.append(r);
      }
      el.append(list);
    }
  }
}
