/**
 * Chart windows: every window is a peer with its own layout tabs (src/workspace/appState.ts).
 *
 * `WindowLink` is this window's side:
 * - who it is (an id: the key of its saved tabs) and whether it's the primary window, the one
 *   that runs what only one window may run (the shared sample / replay feed, alert checks).
 *   In the desktop app the core decides (the oldest open window, see src-tauri/src/windows.rs);
 *   in a browser, a Web Lock does.
 * - the other open windows (each says who it is on the bridge channel every few seconds), for
 *   the Windows menu and "Move to window".
 * - opening, focusing and closing windows, and moving a tab to another window (the tab leaves
 *   this window only once the other one has it).
 */
import { inTauri } from "./saveFile";
import type { TabState } from "./layoutTabs";
import type { WinBounds } from "../workspace/appState";

type Msg = { t: string; [k: string]: unknown };

/** Another open window, as it describes itself. */
export interface Peer {
  id: string;
  title: string;
  tabs: { id: string; name: string }[];
  primary: boolean;
  seen: number;
}

const HEARTBEAT = 3000;
const GONE_AFTER = 10_000;
const LOCK = "b3ar-charts:primary";

export const myBounds = (): WinBounds => ({ x: window.screenX, y: window.screenY, w: window.innerWidth, h: window.innerHeight });

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

export interface Describe {
  title: string;
  tabs: { id: string; name: string }[];
}

export class WindowLink {
  private readonly peerMap = new Map<string, Peer>();
  private readonly peerSubs = new Set<() => void>();
  private readonly primarySubs = new Set<() => void>();
  private readonly handlers = new Map<string, Set<(m: Msg) => void>>();
  private receiveTab: ((tab: TabState, from: string) => boolean) | null = null;
  private readonly acks = new Map<string, (ok: boolean) => void>();
  private describe: () => Describe = () => ({ title: "", tabs: [] });
  private gone = false;

  private constructor(
    readonly ch: BroadcastChannel,
    readonly id: string,
    private isPrimary: boolean,
  ) {
    ch.addEventListener("message", (e: MessageEvent<Msg>) => this.handle(e.data));
    setInterval(() => {
      this.announce();
      this.prune();
    }, HEARTBEAT);
    window.addEventListener("pagehide", () => this.bye());
  }

  /** This window's id and role. */
  static async init(ch: BroadcastChannel): Promise<WindowLink> {
    if (inTauri()) {
      try {
        const info = await invoke<{ id: string; primary: boolean; ids: string[] }>("window_info");
        const link = new WindowLink(ch, info.id, info.primary);
        const { listen } = await import("@tauri-apps/api/event");
        await listen<string>("primary-changed", (e) => {
          if (e.payload === link.id) link.becomePrimary();
        });
        link.post({ t: "win-hello" });
        return link;
      } catch (e) {
        console.error("window_info failed", e);
      }
    }
    // Browser: "?win=<id>" (windows opened from the app), else the first window.
    const id = new URLSearchParams(location.search).get("win") || "main";
    const link = new WindowLink(ch, id, false);
    await link.browserRole();
    link.post({ t: "win-hello" });
    return link;
  }

  /** Browser: the window holding the lock is primary; the next one takes it when it closes. */
  private async browserRole(): Promise<void> {
    const locks = (navigator as Navigator & { locks?: LockManager }).locks;
    if (!locks) {
      this.isPrimary = this.id === "main";
      return;
    }
    const forever = () => new Promise<void>(() => {});
    const got = await new Promise<boolean>((res) => {
      void locks.request(LOCK, { ifAvailable: true }, (lock) => {
        res(!!lock);
        return lock ? forever() : Promise.resolve();
      });
    });
    this.isPrimary = got;
    if (!got)
      void locks.request(LOCK, () => {
        this.becomePrimary();
        return forever();
      });
  }

  get primary(): boolean {
    return this.isPrimary;
  }

  private becomePrimary(): void {
    if (this.isPrimary || this.gone) return;
    this.isPrimary = true;
    for (const fn of this.primarySubs) fn();
    this.announce();
  }

  /** This window became the primary (the previous one closed). */
  onPrimary(fn: () => void): void {
    this.primarySubs.add(fn);
  }

  // ---------------------------------------------------------------- the bridge

  post(m: Msg): void {
    if (!this.gone) this.ch.postMessage({ ...m, from: this.id });
  }

  /** Messages of one type from other windows. */
  on(t: string, fn: (m: Msg) => void): void {
    let set = this.handlers.get(t);
    if (!set) this.handlers.set(t, (set = new Set()));
    set.add(fn);
  }

  /** What this window tells the others about itself (title, tabs). */
  describeWith(fn: () => Describe): void {
    this.describe = fn;
    this.announce();
  }

  /** Tells the other windows about this one now (after its tabs or title changed). */
  announce(): void {
    if (this.gone) return;
    const d = this.describe();
    this.post({ t: "win-info", title: d.title, tabs: d.tabs, primary: this.isPrimary });
  }

  private bye(): void {
    if (this.gone) return;
    this.post({ t: "win-bye" });
    this.gone = true;
  }

  private handle(m: Msg): void {
    if (!m || typeof m.t !== "string" || this.gone) return;
    const from = String(m.from ?? "");
    if (from === this.id) return;
    switch (m.t) {
      case "win-hello":
        this.announce();
        break;
      case "win-info": {
        const had = this.peerMap.get(from);
        const p: Peer = { id: from, title: String(m.title ?? ""), tabs: (m.tabs as Peer["tabs"]) ?? [], primary: !!m.primary, seen: Date.now() };
        this.peerMap.set(from, p);
        if (!had || had.title !== p.title || had.primary !== p.primary || JSON.stringify(had.tabs) !== JSON.stringify(p.tabs)) this.peersChanged();
        break;
      }
      case "win-bye":
        if (this.peerMap.delete(from)) this.peersChanged();
        break;
      case "win-focus":
        if (m.to === this.id) void this.focusSelf();
        break;
      case "win-tab":
        if (m.to === this.id) {
          const ok = !!this.receiveTab?.(m.tab as TabState, from);
          this.post({ t: "win-tab-ack", to: from, nonce: m.nonce, ok });
          if (ok) void this.focusSelf();
        }
        break;
      case "win-tab-ack":
        if (m.to === this.id) {
          const done = this.acks.get(String(m.nonce));
          this.acks.delete(String(m.nonce));
          done?.(!!m.ok);
        }
        break;
    }
    for (const fn of this.handlers.get(m.t) ?? []) fn(m);
  }

  private prune(): void {
    const now = Date.now();
    let changed = false;
    for (const [id, p] of this.peerMap)
      if (now - p.seen > GONE_AFTER) {
        this.peerMap.delete(id);
        changed = true;
      }
    if (changed) this.peersChanged();
  }

  private peersChanged(): void {
    for (const fn of this.peerSubs) fn();
  }

  /** The other open windows, in the order they said hello. */
  peers(): Peer[] {
    return [...this.peerMap.values()];
  }

  onPeers(fn: () => void): () => void {
    this.peerSubs.add(fn);
    return () => this.peerSubs.delete(fn);
  }

  // ---------------------------------------------------------------- moving tabs

  /** Takes tabs other windows send here (return false to refuse). */
  acceptTabs(fn: (tab: TabState, from: string) => boolean): void {
    this.receiveTab = fn;
  }

  /** Sends a tab to another window. True once that window has it. */
  sendTab(to: string, tab: TabState): Promise<boolean> {
    const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((res) => {
      const timer = setTimeout(() => {
        this.acks.delete(nonce);
        res(false);
      }, 4000);
      this.acks.set(nonce, (ok) => {
        clearTimeout(timer);
        res(ok);
      });
      this.post({ t: "win-tab", to, nonce, tab });
    });
  }

  // ---------------------------------------------------------------- windows

  /** Opens the window whose tabs are saved under `id` (or brings it to the front). */
  async open(id: string, bounds?: WinBounds): Promise<boolean> {
    if (inTauri()) {
      try {
        await invoke("window_open", { id, bounds: bounds ?? null });
        return true;
      } catch (e) {
        console.error(e);
        return false;
      }
    }
    const b = bounds;
    const url = `${location.pathname}?win=${encodeURIComponent(id)}`;
    const win = window.open(url, `b3ar-${id}`, `popup,width=${b?.w ?? 1400},height=${b?.h ?? 820}${b ? `,left=${b.x},top=${b.y}` : ""}`);
    return !!win;
  }

  async focus(id: string): Promise<void> {
    if (inTauri()) {
      try {
        await invoke("window_focus", { id });
        return;
      } catch {
        /* fall back to asking it */
      }
    }
    this.post({ t: "win-focus", to: id });
  }

  private async focusSelf(): Promise<void> {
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

  /**
   * Runs `fn` when this window closes, with whether that quits the app (the last window, or
   * Quit). It must save synchronously. In the desktop app the close waits for it.
   */
  async onClosing(fn: (last: boolean) => void): Promise<void> {
    let done = false;
    const run = (last: boolean) => {
      if (done) return;
      done = true;
      try {
        fn(last);
      } catch (e) {
        console.error(e);
      }
      this.bye();
    };
    if (inTauri()) {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        await getCurrentWindow().onCloseRequested(async () => {
          let last = true;
          try {
            last = (await invoke<{ last: boolean }>("window_closing")).last;
          } catch {
            /* keep everything */
          }
          run(last);
        });
        // A reload (not a close): keep everything as it is.
        window.addEventListener("pagehide", () => run(true));
        return;
      } catch (e) {
        console.error(e);
      }
    }
    // Browser: only the first window's close counts as quitting.
    window.addEventListener("pagehide", () => run(this.id === "main"));
  }

  /** Closes this window (its close handler runs). */
  async close(): Promise<void> {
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

  /** Quits: every window closes, and they all open again next time. */
  async quit(): Promise<void> {
    if (inTauri()) {
      await invoke("app_quit");
      return;
    }
    window.close();
  }

  async setTitle(title: string): Promise<void> {
    document.title = title;
    if (!inTauri()) return;
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().setTitle(title);
    } catch {
      /* ignore */
    }
  }
}
