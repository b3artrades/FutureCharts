/**
 * The Alerts panel (right side): the rules with their status, and the log of what fired.
 */
import { findSymbol } from "../data/symbols";
import { toast } from "../ui/toast";
import { ruleSummary } from "./dialog";
import { fmtNum, type AlertEngine, type RuleStatus } from "./engine";
import { FREQ_LABEL, sessionLabel, type AlertEvent, type AlertRule } from "./model";

export interface AlertPanelHost {
  engine: AlertEngine;
  /** Opens the dialog on a new rule for the active chart. */
  create(): void;
  edit(rule: AlertRule): void;
  /** Shows a fired alert's symbol (switches the active chart to it). */
  showSymbol?(symbol: string): void;
}

const OPEN_KEY = "b3ar-charts:alerts-panel";

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

const BELL = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></svg>`;

const STATE_TITLE: Record<RuleStatus["state"], string> = {
  ok: "Checking",
  waiting: "Waiting",
  error: "Can't be checked",
  feed: "Connection down",
  paused: "Paused",
  ended: "Stopped",
};

function ago(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
}

export class AlertPanel {
  readonly root = h("aside", "ofp al-panel hidden");
  readonly button = h("button", "tb-icon ofp-toggle al-toggle");
  private readonly badge = h("span", "al-badge hidden");
  private readonly rulesTab = h("button", "ofp-tab active", "Alerts");
  private readonly logTab = h("button", "ofp-tab", "Log");
  private readonly rulesView = h("div", "al-view");
  private readonly logView = h("div", "al-view hidden");
  private tab: "rules" | "log" = "rules";
  private pending = 0;
  /** Log entries opened to show their values. */
  private readonly expanded = new Set<string>();
  /** Fired since the log was last looked at. */
  private unseen = 0;

  constructor(private readonly host: AlertPanelHost) {
    this.button.innerHTML = BELL;
    this.button.append(this.badge);
    this.button.onclick = () => this.toggle();
    this.rulesTab.onclick = () => this.setTab("rules");
    this.logTab.onclick = () => this.setTab("log");
    const tabs = h("div", "ofp-tabs");
    tabs.append(this.rulesTab, this.logTab);
    this.root.append(tabs, this.rulesView, this.logView);
    host.engine.onChange(() => this.schedule());
    host.engine.onFire(() => {
      if (!(this.open && this.tab === "log")) this.unseen++;
      this.schedule();
    });
    // Status lines say "for 2 min": keep them current while visible.
    setInterval(() => this.open && this.schedule(), 15_000);
    if (localStorage.getItem(OPEN_KEY) === "1") this.toggle(true);
    this.render();
  }

  get open(): boolean {
    return !this.root.classList.contains("hidden");
  }

  toggle(on = !this.open): void {
    this.root.classList.toggle("hidden", !on);
    this.button.classList.toggle("active", on);
    localStorage.setItem(OPEN_KEY, on ? "1" : "0");
    if (on && this.tab === "log") this.unseen = 0;
    window.dispatchEvent(new Event("resize"));
    this.render();
  }

  showLog(): void {
    this.toggle(true);
    this.setTab("log");
  }

  private setTab(t: "rules" | "log"): void {
    this.tab = t;
    this.rulesTab.classList.toggle("active", t === "rules");
    this.logTab.classList.toggle("active", t === "log");
    this.rulesView.classList.toggle("hidden", t !== "rules");
    this.logView.classList.toggle("hidden", t !== "log");
    if (t === "log") this.unseen = 0;
    this.render();
  }

  private schedule(): void {
    if (this.pending) return;
    this.pending = requestAnimationFrame(() => {
      this.pending = 0;
      this.render();
    });
  }

  private render(): void {
    const e = this.host.engine;
    const active = e.rules.filter((r) => r.enabled).length;
    const bad = e.unhealthy().length;
    this.badge.textContent = bad ? "!" : String(active);
    this.badge.classList.toggle("hidden", !active && !bad);
    this.badge.classList.toggle("bad", bad > 0);
    this.button.title = `Alerts: ${active} active${bad ? `, ${bad} not being checked` : ""}`;
    this.logTab.textContent = this.unseen ? `Log (${this.unseen})` : "Log";
    if (!this.open) return;
    if (this.tab === "rules") this.renderRules();
    else this.renderLog();
  }

  private renderRules(): void {
    const e = this.host.engine;
    const v = this.rulesView;
    const scroll = v.querySelector(".al-list")?.scrollTop ?? 0;
    v.innerHTML = "";
    const bar = h("div", "ofp-filters");
    const add = h("button", "ofp-btn al-new", "+ New alert");
    add.title = "New alert on the active chart (Alt+A)";
    add.onclick = () => this.host.create();
    bar.append(add);
    v.append(bar);
    const bad = e.unhealthy();
    if (bad.length) {
      const why = e.status(bad[0].id).text;
      v.append(h("div", "al-banner", bad.length === 1 ? `“${bad[0].name}” isn't being checked: ${why}` : `${bad.length} alerts aren't being checked. ${why}`));
    }
    const list = h("div", "al-list");
    if (!e.rules.length) {
      list.append(h("div", "al-empty", "No alerts yet. Right-click a chart and choose “Add alert”, press Alt+A, or use + New alert."));
    }
    for (const r of e.rules) list.append(this.ruleItem(r));
    v.append(list);
    list.scrollTop = scroll;
  }

  private ruleItem(r: AlertRule): HTMLElement {
    const e = this.host.engine;
    const st = e.status(r.id);
    const item = h("div", `al-item st-${st.state}${r.enabled ? "" : " off"}`);
    const dot = h("span", "al-dot");
    dot.title = STATE_TITLE[st.state];
    const main = h("div", "al-main");
    const name = h("div", "al-name", r.name);
    const sub = h("div", "al-sub", `${r.symbol} ${r.tf} · ${ruleSummary(r)}`);
    sub.title = sub.textContent!;
    const meta: string[] = [FREQ_LABEL[r.frequency]];
    if (r.session !== "all") meta.push(sessionLabel(r.session));
    if (r.expires) meta.push(`ends ${new Date(r.expires).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`);
    if (r.fired) meta.push(`fired ${r.fired}× (last ${ago(r.lastFired!)})`);
    const info = h("div", "al-meta", meta.join(" · "));
    main.append(name, sub, info);
    if (st.state !== "ok" && st.state !== "paused") {
      const mins = Math.floor((Date.now() - st.since) / 60_000);
      main.append(h("div", "al-status", st.text + (r.enabled && mins >= 1 ? ` (${mins} min)` : "")));
    }
    const tools = h("div", "al-tools");
    const sw = h("input", "al-switch");
    sw.type = "checkbox";
    sw.checked = r.enabled;
    sw.title = r.enabled ? "Pause" : "Resume";
    sw.onclick = (ev) => ev.stopPropagation();
    sw.onchange = () => e.setEnabled(r.id, sw.checked);
    const edit = h("button", "al-mini", "✎");
    edit.title = "Edit";
    edit.onclick = (ev) => {
      ev.stopPropagation();
      this.host.edit(r);
    };
    const del = h("button", "al-mini", "✕");
    del.title = "Delete";
    del.onclick = (ev) => {
      ev.stopPropagation();
      const gone = e.remove(r.id);
      if (gone) deletedToast(e, gone);
    };
    tools.append(sw, edit, del);
    item.append(dot, main, tools);
    item.onclick = () => this.host.edit(r);
    return item;
  }

  private renderLog(): void {
    const e = this.host.engine;
    const v = this.logView;
    const scroll = v.querySelector(".al-list")?.scrollTop ?? 0;
    v.innerHTML = "";
    const bar = h("div", "ofp-filters");
    bar.append(h("span", "ofp-hint", e.log.length ? `${e.log.length} fired` : ""));
    const sp = h("span", "al-spacer");
    const clear = h("button", "ofp-btn", "Clear");
    clear.disabled = !e.log.length;
    clear.onclick = () => {
      const old = e.log;
      e.clearLog();
      toast("Alert log cleared", "ok", 5000, {
        label: "Undo",
        run: () => e.restoreLog(old),
      });
    };
    bar.append(sp, clear);
    v.append(bar);
    const list = h("div", "al-list");
    if (!e.log.length) list.append(h("div", "al-empty", "Nothing has fired yet."));
    let day = "";
    for (const ev of e.log.slice(0, 300)) {
      const d = new Date(ev.time).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
      if (d !== day) {
        day = d;
        list.append(h("div", "al-day", d));
      }
      list.append(this.eventItem(ev));
    }
    v.append(list);
    list.scrollTop = scroll;
  }

  private eventItem(ev: AlertEvent): HTMLElement {
    const open = this.expanded.has(ev.id);
    const item = h("div", `al-ev${open ? " open" : ""}`);
    const top = h("div", "al-ev-top");
    top.append(h("span", "al-ev-time", new Date(ev.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })), h("span", "al-ev-name", ev.name));
    const sym = h("button", "al-ev-sym", `${ev.symbol} ${ev.tf}`);
    sym.title = `Show ${ev.symbol}`;
    sym.onclick = (e) => {
      e.stopPropagation();
      this.host.showSymbol?.(ev.symbol);
    };
    top.append(sym);
    item.append(top, h("div", "al-ev-msg", ev.message));
    if (open) {
      const vals = h("div", "al-ev-vals");
      const rows: [string, string][] = [
        ["Price", fmtNum(ev.price, findSymbol(ev.symbol)?.tickSize)],
        ["Bar", new Date(ev.bar * 1000).toLocaleString()],
        ...Object.entries(ev.values).map(([k, v]): [string, string] => [k, typeof v === "number" ? fmtNum(v) : v]),
      ];
      for (const [k, val] of rows) {
        const r = h("div", "al-kv");
        r.append(h("span", "", k), h("span", "", val));
        vals.append(r);
      }
      const rule = this.host.engine.get(ev.ruleId);
      if (rule) {
        const edit = h("button", "al-link", "Edit alert");
        edit.onclick = (e) => {
          e.stopPropagation();
          this.host.edit(rule);
        };
        vals.append(edit);
      }
      item.append(vals);
    }
    item.onclick = () => {
      if (open) this.expanded.delete(ev.id);
      else this.expanded.add(ev.id);
      this.render();
    };
    return item;
  }
}

/** "Alert deleted" with Undo. */
export function deletedToast(e: AlertEngine, r: AlertRule): void {
  toast(`Alert “${r.name}” deleted`, "ok", 6000, { label: "Undo", run: () => e.upsert(r) });
}
