/**
 * Pop-out windows: a layout tab shown in its own window (for another monitor).
 *
 * The main window keeps the data feed and the list of tabs. A pop-out loads
 * the same app, announces itself on the bridge channel, gets its tab's saved
 * state, shows the charts with a RemoteFeed (src/data/remoteFeed.ts), and
 * sends its state back whenever it changes. Closing a pop-out puts its tab
 * back in the main window's tab bar.
 */
import type { WorkspaceState } from "../workspace/workspace";
import { inTauri } from "./saveFile";
import type { TabState } from "./layoutTabs";

type Msg = { t: string; [k: string]: unknown };
type Bounds = TabState["bounds"];

const bounds = (): Bounds => ({ x: window.screenX, y: window.screenY, w: window.innerWidth, h: window.innerHeight });

/** The tab this window shows when it's a pop-out, else null. */
export async function popoutTabId(): Promise<string | null> {
  const q = new URLSearchParams(location.search).get("popout");
  if (q) return q;
  if (!inTauri()) return null;
  try {
    const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
    const label = getCurrentWebviewWindow().label;
    return label.startsWith("popout-") ? label.slice(7) : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------ main window

export interface PopoutHandlers {
  tab(id: string): TabState | undefined;
  tz(): string;
  onState(id: string, ws: WorkspaceState, b: Bounds): void;
  onClosed(id: string): void;
  onTz(tz: string): void;
}

export class PopoutManager {
  private lastSeen = new Map<string, number>();
  private openedAt = new Map<string, number>();

  constructor(
    private readonly ch: BroadcastChannel,
    private readonly h: PopoutHandlers,
  ) {
    ch.addEventListener("message", (e: MessageEvent<Msg>) => this.handle(e.data));
    setInterval(() => this.checkAlive(), 2000);
    window.addEventListener("pagehide", () => this.ch.postMessage({ t: "main-closing" }));
  }

  /** Opens a tab in a new window. */
  async open(tab: TabState): Promise<boolean> {
    const b = tab.bounds;
    const w = b?.w ?? 1400;
    const hgt = b?.h ?? 820;
    this.openedAt.set(tab.id, Date.now());
    this.lastSeen.set(tab.id, Date.now());
    if (inTauri()) {
      try {
        const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
        const label = `popout-${tab.id}`;
        const existing = await WebviewWindow.getByLabel(label);
        if (existing) {
          await existing.setFocus();
          return true;
        }
        new WebviewWindow(label, {
          url: "index.html",
          title: `${tab.name} · FutureCharts`,
          width: w,
          height: hgt,
          ...(b ? { x: b.x, y: b.y } : { center: true }),
        });
        return true;
      } catch (e) {
        console.error(e);
        this.openedAt.delete(tab.id);
        this.lastSeen.delete(tab.id);
        return false;
      }
    }
    const url = `${location.pathname}?popout=${encodeURIComponent(tab.id)}`;
    const win = window.open(url, `b3ar-${tab.id}`, `popup,width=${w},height=${hgt}${b ? `,left=${b.x},top=${b.y}` : ""}`);
    if (!win) {
      this.openedAt.delete(tab.id);
      this.lastSeen.delete(tab.id);
    }
    return !!win;
  }

  async focus(id: string): Promise<void> {
    this.ch.postMessage({ t: "pop-focus", tab: id });
    if (!inTauri()) return;
    try {
      const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      const w = await WebviewWindow.getByLabel(`popout-${id}`);
      if (w) {
        await w.unminimize();
        await w.setFocus();
      }
    } catch {
      /* the window will focus itself on the message */
    }
  }

  close(id: string): void {
    this.ch.postMessage({ t: "pop-close", tab: id });
  }

  rename(id: string, name: string): void {
    this.ch.postMessage({ t: "pop-rename", tab: id, name });
  }

  sendTz(tz: string): void {
    this.ch.postMessage({ t: "pop-tz", tz });
  }

  private handle(m: Msg): void {
    if (!m || typeof m.t !== "string" || !m.t.startsWith("pop-")) return;
    const id = String(m.tab ?? "");
    switch (m.t) {
      case "pop-hello": {
        const tab = this.h.tab(id);
        this.lastSeen.set(id, Date.now());
        if (!this.openedAt.has(id)) this.openedAt.set(id, Date.now());
        this.ch.postMessage({ t: "pop-init", tab: id, state: tab ?? null, tz: this.h.tz() });
        return;
      }
      case "pop-ping":
        this.lastSeen.set(id, Date.now());
        return;
      case "pop-state":
        this.lastSeen.set(id, Date.now());
        this.h.onState(id, m.workspace as WorkspaceState, m.bounds as Bounds);
        return;
      case "pop-closed":
        if (m.workspace) this.h.onState(id, m.workspace as WorkspaceState, m.bounds as Bounds);
        this.lastSeen.delete(id);
        this.openedAt.delete(id);
        this.h.onClosed(id);
        return;
      case "pop-settz":
        this.h.onTz(String(m.tz));
        return;
    }
  }

  /** A pop-out that stopped answering (closed without saying so) gives its tab back. */
  private checkAlive(): void {
    const now = Date.now();
    for (const [id, seen] of this.lastSeen) {
      if (now - seen > 7000 && now - (this.openedAt.get(id) ?? 0) > 15000) {
        this.lastSeen.delete(id);
        this.openedAt.delete(id);
        this.h.onClosed(id);
      }
    }
  }
}

// --------------------------------------------------------------- pop-out

export interface PopoutClientHandlers {
  onTz(tz: string): void;
  onRename(name: string): void;
}

/** A pop-out window's link to the main window. */
export class PopoutClient {
  private closedSent = false;

  constructor(
    private readonly ch: BroadcastChannel,
    readonly tabId: string,
    private readonly state: () => WorkspaceState,
    h: PopoutClientHandlers,
  ) {
    ch.addEventListener("message", (e: MessageEvent<Msg>) => {
      const m = e.data;
      if (!m) return;
      if (m.t === "main-closing" || (m.t === "pop-close" && m.tab === tabId)) void this.closeWindow(false);
      else if (m.t === "pop-focus" && m.tab === tabId) void this.focusWindow();
      else if (m.t === "pop-tz") h.onTz(String(m.tz));
      else if (m.t === "pop-rename" && m.tab === tabId) h.onRename(String(m.name));
    });
    setInterval(() => ch.postMessage({ t: "pop-ping", tab: tabId }), 2000);
    window.addEventListener("pagehide", () => this.sendClosed());
    window.addEventListener("beforeunload", () => this.sendClosed());
  }

  /** Waits for the main window to send this tab's state. */
  static join(ch: BroadcastChannel, tabId: string): Promise<{ state: TabState | null; tz: string }> {
    return new Promise((res, rej) => {
      const hello = () => ch.postMessage({ t: "pop-hello", tab: tabId });
      const timer = setInterval(hello, 700);
      const give = setTimeout(() => {
        clearInterval(timer);
        ch.removeEventListener("message", on);
        rej(new Error("The main FutureCharts window isn't open."));
      }, 15000);
      const on = (e: MessageEvent<Msg>) => {
        if (e.data?.t !== "pop-init" || e.data.tab !== tabId) return;
        clearInterval(timer);
        clearTimeout(give);
        ch.removeEventListener("message", on);
        res({ state: (e.data.state as TabState | null) ?? null, tz: String(e.data.tz) });
      };
      ch.addEventListener("message", on);
      hello();
    });
  }

  sendState(): void {
    if (this.closedSent) return;
    this.ch.postMessage({ t: "pop-state", tab: this.tabId, workspace: this.state(), bounds: bounds() });
  }

  setTz(tz: string): void {
    this.ch.postMessage({ t: "pop-settz", tz });
  }

  private sendClosed(): void {
    if (this.closedSent) return;
    this.closedSent = true;
    this.ch.postMessage({ t: "pop-closed", tab: this.tabId, workspace: this.state(), bounds: bounds() });
  }

  /** Closes this window (the main window closed, or the tab was closed there). */
  async closeWindow(tellMain = true): Promise<void> {
    if (tellMain) this.sendClosed();
    else this.closedSent = true;
    if (inTauri()) {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        await getCurrentWindow().close();
        return;
      } catch {
        /* fall through */
      }
    }
    window.close();
  }

  private async focusWindow(): Promise<void> {
    if (inTauri()) {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        await getCurrentWindow().unminimize();
        await getCurrentWindow().setFocus();
        return;
      } catch {
        /* fall through */
      }
    }
    window.focus();
  }

  async setTitle(name: string): Promise<void> {
    document.title = `${name} · FutureCharts`;
    if (!inTauri()) return;
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().setTitle(document.title);
    } catch {
      /* ignore */
    }
  }
}
