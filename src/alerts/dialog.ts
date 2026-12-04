/**
 * The create / edit alert dialog.
 *
 * Conditions are rows of "<left> <operation> <right>" joined by AND / OR, with one level of
 * groups ("price crosses 21500 AND (RSI > 70 OR delta < -500)"). The operands offered come from
 * the active chart: its indicators' plots and the drawings alerts can follow. A rule can instead
 * follow a Chartscript script's alert() calls or one of its alertcondition()s.
 */
import type { Chart } from "../chart/chart";
import { scripts, SCRIPT_PREFIX } from "../chartscript/scripts";
import { SYMBOLS, TIMEFRAMES, findSymbol } from "../data/symbols";
import { findTool } from "../drawings/registry";
import { drawingStore } from "../drawings/store";
import type { Drawing } from "../drawings/types";
import type { Inputs } from "../indicators/types";
import { ALERT_DRAWINGS, fmtNum, type AlertEngine } from "./engine";
import {
  COUNT_KINDS,
  FREQ_LABEL,
  KIND_LABEL,
  OP_LABEL,
  OPS,
  TEMPLATE_VARS,
  isChannel,
  isCross,
  isMoving,
  whenSummary,
  type AlertRule,
  type DrawingRef,
  type Frequency,
  type Group,
  type IndicatorRef,
  type Leaf,
  type Op,
  type Operand,
  type OperandKind,
  type SessionFilter,
} from "./model";
import { SOUNDS, playSound } from "./sounds";

export interface AlertDialogHost {
  engine: AlertEngine;
  /** The chart whose indicators and drawings are offered. */
  chart(): Chart | null;
  /** Symbols the data source has (null: all). */
  symbols(): string[] | null;
  /** Display time zone (custom session hours default to it). */
  tz(): string;
  /** After Delete (the panel offers Undo). */
  onDelete?(rule: AlertRule): void;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

function select(options: [string, string][], value: string, cls = "al-in"): HTMLSelectElement {
  const s = h("select", cls);
  for (const [v, label] of options) s.append(new Option(label, v));
  s.value = value;
  return s;
}

function numInput(value: number | undefined, cls = "al-in al-num"): HTMLInputElement {
  const i = h("input", cls);
  i.type = "number";
  i.step = "any";
  i.value = value === undefined || !Number.isFinite(value) ? "" : String(value);
  return i;
}

const BASE_KINDS: OperandKind[] = ["close", "open", "high", "low", "volume", "delta", "buyVolume", "sellVolume", "largestTrade", "stackedBuy", "stackedSell"];
const PRICE_KINDS = new Set<OperandKind>(["close", "open", "high", "low"]);

/** What a drawing looks like to alerts, by tool. */
type DrawingChoice = DrawingRef & { shape: "line" | "band" | "levels" };

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export class AlertDialog {
  private readonly backdrop = h("div", "modal-backdrop hidden");
  private readonly box = h("div", "modal al-dialog");
  private readonly title = h("span", "modal-title");
  private readonly body = h("div", "al-body");
  private readonly err = h("span", "al-err");
  private readonly deleteBtn = h("button", "btn al-delete", "Delete");
  private readonly okBtn = h("button", "btn primary", "Create");
  private rule: AlertRule | null = null;
  private isNew = true;
  /** Indicator plots and drawings offered as operands. */
  private indicators: IndicatorRef[] = [];
  private drawings: DrawingChoice[] = [];
  /** Rebuilds the conditions after the symbol changes (drawings belong to a symbol). */
  private renderWhen: () => void = () => {};

  constructor(private readonly host: AlertDialogHost) {
    const head = h("div", "modal-head");
    const close = h("button", "modal-close", "✕");
    close.title = "Close";
    close.onclick = () => this.close();
    head.append(this.title, close);
    const foot = h("div", "settings-foot");
    const cancel = h("button", "btn", "Cancel");
    cancel.onclick = () => this.close();
    this.deleteBtn.onclick = () => {
      if (!this.rule) return;
      const r = this.host.engine.remove(this.rule.id);
      this.close();
      if (r) this.host.onDelete?.(r);
    };
    this.okBtn.onclick = () => this.save();
    const spacer = h("span", "spacer");
    spacer.append(this.err);
    foot.append(this.deleteBtn, spacer, cancel, this.okBtn);
    this.box.append(head, this.body, foot);
    this.box.setAttribute("role", "dialog");
    this.backdrop.append(this.box);
    this.backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === this.backdrop) this.close();
    });
    this.backdrop.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        this.close();
      } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey || (e.target instanceof HTMLInputElement && e.target.type !== "checkbox"))) {
        e.preventDefault();
        this.save();
      }
    });
    document.body.append(this.backdrop);
  }

  get isOpen(): boolean {
    return !this.backdrop.classList.contains("hidden");
  }

  /** Opens on a rule: a new one (not saved until Create) or a copy of an existing one. */
  open(rule: AlertRule, isNew: boolean): void {
    this.rule = clone(rule);
    this.isNew = isNew;
    this.title.textContent = isNew ? "Create alert" : "Edit alert";
    this.okBtn.textContent = isNew ? "Create" : "Save";
    this.deleteBtn.classList.toggle("hidden", isNew);
    this.err.textContent = "";
    this.collectIndicators();
    this.render();
    this.backdrop.classList.remove("hidden");
    requestAnimationFrame(() => this.body.querySelector<HTMLElement>(".al-focus")?.focus());
  }

  close(): void {
    this.backdrop.classList.add("hidden");
    this.body.innerHTML = "";
    this.rule = null;
  }

  // ---------------------------------------------------------------- operand choices

  /** The active chart's indicator plots, plus any the rule already uses. */
  private collectIndicators(): void {
    const out: IndicatorRef[] = [];
    const chart = this.host.chart();
    if (chart) {
      const titles = new Map(chart.indicatorTitles().map((t) => [t.uid, t.title]));
      for (const inst of chart.engine.instances) {
        if (inst.def.id.startsWith(SCRIPT_PREFIX) && !scripts.get(inst.def.id.slice(SCRIPT_PREFIX.length))) continue;
        for (const p of inst.def.plots ?? []) {
          out.push({ id: inst.def.id, inputs: clone(inst.inputs), plot: p.id, label: `${titles.get(inst.uid) ?? inst.def.name} · ${p.label}` });
        }
      }
    }
    const key = (r: IndicatorRef) => `${r.id}|${JSON.stringify(r.inputs)}|${r.plot}`;
    const have = new Set(out.map(key));
    if (this.rule?.when.kind === "group") {
      const walk = (g: Group) => {
        for (const it of g.items) {
          if (it.kind === "group") walk(it);
          else
            for (const o of [it.left, it.right, it.lower, it.upper])
              if (o?.kind === "indicator" && o.indicator && !have.has(key(o.indicator))) {
                have.add(key(o.indicator));
                out.push(o.indicator);
              }
        }
      };
      walk(this.rule.when);
    }
    this.indicators = out;
  }

  /** Drawings on the rule's symbol that alerts can follow, plus any the rule already uses. */
  private collectDrawings(): void {
    const r = this.rule!;
    const out: DrawingChoice[] = [];
    const fmt = (v: number) => fmtNum(v, findSymbol(r.symbol)?.tickSize);
    for (const d of drawingStore.list(r.symbol)) {
      const shape = ALERT_DRAWINGS[d.tool];
      if (!shape || d.hidden) continue;
      out.push({ id: d.id, tool: d.tool, label: drawingLabel(d, fmt), shape });
    }
    if (r.when.kind === "group") {
      for (const l of allLeaves(r.when)) {
        const d = l.right?.kind === "drawing" ? l.right.drawing : undefined;
        if (d && !out.some((x) => x.id === d.id)) out.push({ ...d, label: `${d.label} (deleted)`, shape: ALERT_DRAWINGS[d.tool] ?? "line" });
      }
    }
    this.drawings = out;
  }

  // ---------------------------------------------------------------- rendering

  private render(): void {
    const r = this.rule!;
    this.body.innerHTML = "";

    // Name, symbol, timeframe.
    const top = h("div", "al-grid");
    const name = h("input", "al-in al-name al-focus");
    name.placeholder = "Name (optional: made from the conditions)";
    name.value = r.name;
    name.oninput = () => (r.name = name.value);
    const avail = this.host.symbols();
    const syms = SYMBOLS.filter((s) => !avail || avail.includes(s.symbol)).map((s): [string, string] => [s.symbol, s.symbol]);
    if (!syms.some(([v]) => v === r.symbol)) syms.unshift([r.symbol, r.symbol]);
    const sym = select(syms, r.symbol);
    sym.onchange = () => {
      r.symbol = sym.value;
      this.renderWhen();
    };
    const tf = select(
      TIMEFRAMES.map((t): [string, string] => [t.id, t.label]),
      r.tf,
    );
    tf.onchange = () => (r.tf = tf.value);
    const where = h("div", "al-inline");
    where.append(sym, tf);
    top.append(label("Name", name), label("Symbol", where));
    this.body.append(top);

    // Conditions or script.
    const modeRow = h("div", "al-seg");
    const condBtn = h("button", "al-seg-btn", "Conditions");
    const scriptBtn = h("button", "al-seg-btn", "Script");
    modeRow.append(condBtn, scriptBtn);
    const whenBox = h("div", "al-when");
    this.body.append(modeRow, whenBox);
    let lastGroup: Group = r.when.kind === "group" ? r.when : { kind: "group", join: "and", items: [defaultLeaf()] };
    const list = scripts.list();
    let lastScript = r.when.kind === "script" ? r.when : list.length ? { kind: "script" as const, scriptId: list[0].id, inputs: this.scriptInputs(list[0].id), condition: null } : null;
    const setMode = (m: "group" | "script") => {
      if (m === "script" && r.when.kind === "group") {
        lastGroup = r.when;
        if (lastScript) r.when = lastScript;
      } else if (m === "group" && r.when.kind === "script") {
        lastScript = r.when;
        r.when = lastGroup;
      }
      if (m === "script" && !lastScript) r.when = { kind: "script", scriptId: "", inputs: {}, condition: null };
      this.renderWhen();
    };
    condBtn.onclick = () => setMode("group");
    scriptBtn.onclick = () => setMode("script");
    this.renderWhen = () => {
      const isScript = r.when.kind === "script";
      condBtn.classList.toggle("active", !isScript);
      scriptBtn.classList.toggle("active", isScript);
      this.collectDrawings();
      whenBox.innerHTML = "";
      if (r.when.kind === "script") whenBox.append(this.scriptEditor(r));
      else whenBox.append(this.groupEditor(r.when, true, () => this.renderWhen()));
    };
    this.renderWhen();

    // Options.
    const opts = h("div", "al-grid");
    const freq = select(
      (Object.keys(FREQ_LABEL) as Frequency[]).map((f): [string, string] => [f, FREQ_LABEL[f]]),
      r.frequency,
    );
    freq.onchange = () => (r.frequency = freq.value as Frequency);
    freq.title = "Only once: fires the first time, then stops.\nOnce per bar: at most once on each bar, as soon as the condition is met.\nOnce per bar close: when a bar closes with the condition met.\nOnce per minute: at most once a minute while it holds.";

    const expWrap = h("div", "al-inline");
    const expOn = h("input");
    expOn.type = "checkbox";
    expOn.checked = r.expires !== null;
    const exp = h("input", "al-in");
    exp.type = "datetime-local";
    exp.value = toLocalInput(r.expires ?? Date.now() + 7 * 86400_000);
    exp.disabled = !expOn.checked;
    const setExp = () => {
      exp.disabled = !expOn.checked;
      const t = new Date(exp.value).getTime();
      r.expires = expOn.checked && Number.isFinite(t) ? t : null;
    };
    expOn.onchange = setExp;
    exp.onchange = setExp;
    const expLabel = h("label", "al-check");
    expLabel.append(expOn, document.createTextNode("Ends"));
    expWrap.append(expLabel, exp);

    const sessWrap = h("div", "al-inline");
    const sessKind = typeof r.session === "object" ? "custom" : r.session;
    const sess = select(
      [
        ["all", "All hours"],
        ["rth", "Regular hours (9:30–16:00 ET)"],
        ["custom", "Custom hours…"],
      ],
      sessKind,
    );
    const custom = typeof r.session === "object" ? r.session : { from: "09:30", to: "16:00", tz: this.host.tz() };
    const from = h("input", "al-in al-time");
    from.type = "time";
    from.value = custom.from;
    const to = h("input", "al-in al-time");
    to.type = "time";
    to.value = custom.to;
    const tzNote = h("span", "al-hint", custom.tz.split("/").pop()?.replace(/_/g, " ") ?? "");
    tzNote.title = custom.tz;
    const setSess = () => {
      const k = sess.value;
      const show = k === "custom";
      from.classList.toggle("hidden", !show);
      to.classList.toggle("hidden", !show);
      tzNote.classList.toggle("hidden", !show);
      r.session = k === "custom" ? ({ from: from.value || "00:00", to: to.value || "23:59", tz: custom.tz } as SessionFilter) : (k as SessionFilter);
    };
    sess.onchange = setSess;
    from.onchange = setSess;
    to.onchange = setSess;
    sessWrap.append(sess, from, to, tzNote);
    setSess();
    opts.append(label("Trigger", freq), label("Expiry", expWrap), label("Hours", sessWrap));
    this.body.append(h("div", "al-sec", "Options"), opts);

    // Message, sound, notification.
    const msg = h("textarea", "al-in al-msg");
    msg.rows = 2;
    msg.placeholder = "Message (optional). Leave empty to describe the conditions.";
    msg.value = r.message;
    msg.oninput = () => (r.message = msg.value);
    const vars = h("div", "al-vars");
    for (const [v, what] of TEMPLATE_VARS) {
      for (const one of v.split(" ")) {
        const b = h("button", "al-var", one);
        b.title = what;
        b.onclick = () => {
          const at = msg.selectionStart ?? msg.value.length;
          msg.setRangeText(one, at, msg.selectionEnd ?? at, "end");
          r.message = msg.value;
          msg.focus();
        };
        vars.append(b);
      }
    }
    const soundWrap = h("div", "al-inline");
    const sound = select(
      SOUNDS.map((s): [string, string] => [s.id, s.name]),
      r.sound,
    );
    sound.onchange = () => {
      r.sound = sound.value;
      if (r.sound !== "none") playSound(r.sound);
    };
    const play = h("button", "al-mini", "▶");
    play.title = "Play";
    play.onclick = () => r.sound !== "none" && playSound(r.sound);
    const notify = h("input");
    notify.type = "checkbox";
    notify.checked = r.notify;
    notify.onchange = () => (r.notify = notify.checked);
    const notifyLabel = h("label", "al-check");
    notifyLabel.append(notify, document.createTextNode("System notification"));
    notifyLabel.title = "A Windows notification, also when FutureCharts is in the background";
    soundWrap.append(sound, play, notifyLabel);
    const msgBox = h("div", "al-msgbox");
    msgBox.append(msg, vars);
    this.body.append(h("div", "al-sec", "When it fires"), label("Message", msgBox), label("Sound", soundWrap));
  }

  /** Script rules: which script, and alert() calls or one alertcondition(). */
  private scriptEditor(r: AlertRule): HTMLElement {
    const w = r.when;
    const box = h("div", "al-script");
    if (w.kind !== "script") return box;
    const list = scripts.list();
    if (!list.length) {
      box.append(h("div", "al-hint", "No scripts yet. Write one in the Chartscript editor (Alt+E) with alert() or alertcondition()."));
      return box;
    }
    if (!w.scriptId || !scripts.get(w.scriptId)) {
      if (w.scriptId && !scripts.get(w.scriptId)) box.append(h("div", "al-warn", `The script this alert used (${scripts.titleOf(w.scriptId)}) no longer exists.`));
      w.scriptId = w.scriptId || list[0].id;
    }
    const opts: [string, string][] = list.map((s) => [s.id, scripts.titleOf(s.id)]);
    if (!opts.some(([v]) => v === w.scriptId)) opts.unshift([w.scriptId, scripts.titleOf(w.scriptId)]);
    const sel = select(opts, w.scriptId);
    const cond = h("select", "al-in");
    const fill = () => {
      cond.innerHTML = "";
      cond.append(new Option("Any alert() call", ""));
      const titles = scripts.alertConditionsOf(w.scriptId);
      if (w.condition && !titles.includes(w.condition)) titles.unshift(w.condition);
      for (const t of titles) cond.append(new Option(`alertcondition: ${t}`, t));
      cond.value = w.condition ?? "";
    };
    fill();
    sel.onchange = () => {
      w.scriptId = sel.value;
      w.inputs = this.scriptInputs(sel.value);
      w.condition = null;
      fill();
      note.textContent = inputsNote();
    };
    cond.onchange = () => (w.condition = cond.value || null);
    const inputsNote = () =>
      this.chartHasScript(w.scriptId) ? "Uses the script's inputs from the active chart." : "The script isn't on the active chart: it runs with its default inputs.";
    const note = h("div", "al-hint", inputsNote());
    const help = h("div", "al-hint", "Conditions show up here after the script has run once on a chart.");
    box.append(label("Script", sel), label("Fires on", cond), note, help);
    return box;
  }

  private chartHasScript(id: string): boolean {
    return !!this.host.chart()?.engine.instances.some((x) => x.def.id === SCRIPT_PREFIX + id);
  }

  private scriptInputs(id: string): Inputs {
    const inst = this.host.chart()?.engine.instances.find((x) => x.def.id === SCRIPT_PREFIX + id);
    return inst ? clone(inst.inputs) : {};
  }

  /** A group: AND / OR, its rows, and (at the top level) sub-groups. */
  private groupEditor(g: Group, top: boolean, rerender: () => void): HTMLElement {
    const box = h("div", top ? "al-group top" : "al-group");
    const head = h("div", "al-group-head");
    const join = select(
      [
        ["and", top ? "All of these (AND)" : "All of (AND)"],
        ["or", top ? "Any of these (OR)" : "Any of (OR)"],
      ],
      g.join,
      "al-in al-join",
    );
    join.onchange = () => (g.join = join.value as "and" | "or");
    head.append(join);
    box.append(head);
    g.items.forEach((item, k) => {
      if (item.kind === "group") {
        const sub = this.groupEditor(item, false, rerender);
        const x = h("button", "al-x", "✕");
        x.title = "Remove group";
        x.onclick = () => {
          g.items.splice(k, 1);
          rerender();
        };
        sub.querySelector(".al-group-head")!.append(x);
        box.append(sub);
      } else {
        box.append(
          this.leafEditor(item, () => {
            g.items.splice(k, 1);
            rerender();
          }),
        );
      }
    });
    const add = h("div", "al-add");
    const addCond = h("button", "al-link", "+ Condition");
    addCond.onclick = () => {
      g.items.push(defaultLeaf(g.items));
      rerender();
    };
    add.append(addCond);
    if (top) {
      const addGroup = h("button", "al-link", "+ Group");
      addGroup.title = "A set of conditions with its own AND / OR";
      addGroup.onclick = () => {
        g.items.push({ kind: "group", join: g.join === "and" ? "or" : "and", items: [defaultLeaf(), defaultLeaf()] });
        rerender();
      };
      add.append(addGroup);
    }
    box.append(add);
    return box;
  }

  /** One "<left> <op> <right>" row. */
  private leafEditor(l: Leaf, remove: () => void): HTMLElement {
    const row = h("div", "al-row");
    const build = () => {
      row.innerHTML = "";
      const left = this.operandPicker(l.left, "left", l.op, (o) => {
        l.left = o;
        if (COUNT_KINDS.has(o.kind)) {
          if (!["gt", "lt", "cross", "crossUp", "crossDown"].includes(l.op)) l.op = "gt";
          if (l.right?.kind !== "value") l.right = { kind: "value", value: o.kind === "largestTrade" ? 25 : 2 };
        }
        build();
      });
      const ops = OPS.filter((op) => !COUNT_KINDS.has(l.left.kind) || op === "gt" || op === "lt" || isCross(op));
      const op = select(
        ops.map((o): [string, string] => [o, OP_LABEL[o]]),
        l.op,
        "al-in al-op",
      );
      op.onchange = () => {
        const was = l.op;
        l.op = op.value as Op;
        fixLeaf(l, was);
        build();
      };
      row.append(left, op);
      if (isMoving(l.op)) {
        const amt = numInput(l.amount ?? 0);
        amt.min = "0";
        amt.oninput = () => (l.amount = Number(amt.value) || 0);
        const bars = numInput(l.bars ?? 1, "al-in al-num al-bars");
        bars.min = "1";
        bars.step = "1";
        bars.oninput = () => (l.bars = Math.max(1, Math.round(Number(bars.value) || 1)));
        row.append(amt, h("span", "al-word", l.op.endsWith("Pct") ? "% in" : "in"), bars, h("span", "al-word", "bars"));
      } else if (isChannel(l.op)) {
        const bands = this.drawings.filter((d) => d.shape === "band");
        const src = select(
          [["values", "Between…"], ...bands.map((d): [string, string] => [`drw:${d.id}`, d.label])],
          l.right?.kind === "drawing" ? `drw:${l.right.drawing?.id}` : "values",
        );
        src.onchange = () => {
          if (src.value === "values") {
            l.right = undefined;
            l.lower ??= { kind: "value", value: 0 };
            l.upper ??= { kind: "value", value: 0 };
          } else {
            const d = bands.find((x) => `drw:${x.id}` === src.value)!;
            l.right = { kind: "drawing", drawing: { id: d.id, tool: d.tool, label: d.label.replace(/ \(deleted\)$/, "") } };
          }
          build();
        };
        row.append(src);
        if (l.right?.kind !== "drawing") {
          row.append(
            this.operandPicker(l.lower ?? { kind: "value", value: 0 }, "bound", l.op, (o) => (l.lower = o)),
            h("span", "al-word", "and"),
            this.operandPicker(l.upper ?? { kind: "value", value: 0 }, "bound", l.op, (o) => (l.upper = o)),
          );
        }
      } else {
        row.append(this.operandPicker(l.right ?? { kind: "value", value: 0 }, COUNT_KINDS.has(l.left.kind) ? "count" : "right", l.op, (o) => (l.right = o)));
      }
      const x = h("button", "al-x", "✕");
      x.title = "Remove condition";
      x.onclick = remove;
      row.append(x);
    };
    build();
    return row;
  }

  /**
   * A select of operands (and a number box for "Value"). Which ones it offers depends on the side:
   * left: data series and indicators; right: a value, indicators, line drawings (and Fibonacci
   * retracements when crossing); bound: a value or an indicator; count: a value.
   */
  private operandPicker(o: Operand, side: "left" | "right" | "bound" | "count", op: Op, set: (o: Operand) => void): HTMLElement {
    const wrap = h("span", "al-operand");
    const opts: [string, string][] = [];
    const groups: { label: string; items: [string, string][] }[] = [];
    if (side === "left") {
      for (const k of BASE_KINDS) opts.push([`k:${k}`, KIND_LABEL[k]]);
    } else {
      opts.push(["k:value", "Value"]);
      if (side === "right") for (const k of ["close", "open", "high", "low"] as OperandKind[]) opts.push([`k:${k}`, KIND_LABEL[k]]);
    }
    if (side !== "count" && this.indicators.length) groups.push({ label: "Indicators", items: this.indicators.map((r, i): [string, string] => [`ind:${i}`, r.label]) });
    if (side === "right") {
      const ok = this.drawings.filter((d) => d.shape === "line" || (d.shape === "levels" && (isCross(op) || op === "gt" || op === "lt")));
      if (ok.length) groups.push({ label: "Drawings", items: ok.map((d): [string, string] => [`drw:${d.id}`, d.label]) });
    }
    const sel = h("select", "al-in al-pick");
    for (const [v, t] of opts) sel.append(new Option(t, v));
    for (const g of groups) {
      const og = h("optgroup");
      og.label = g.label;
      for (const [v, t] of g.items) og.append(new Option(t, v));
      sel.append(og);
    }
    const cur =
      o.kind === "indicator"
        ? `ind:${this.indicators.findIndex((r) => o.indicator && r.id === o.indicator.id && r.plot === o.indicator.plot && JSON.stringify(r.inputs) === JSON.stringify(o.indicator.inputs))}`
        : o.kind === "drawing"
          ? `drw:${o.drawing?.id}`
          : `k:${o.kind}`;
    sel.value = cur;
    if (sel.value !== cur && sel.options.length) {
      // Not offered here (a left-only kind on the right...): fall back to the first choice.
      sel.selectedIndex = 0;
      queueMicrotask(() => sel.dispatchEvent(new Event("change")));
    }
    const num = numInput(o.kind === "value" ? o.value : undefined);
    num.classList.toggle("hidden", o.kind !== "value");
    const ratio = numInput(Math.round((o.ratio ?? 3) * 100), "al-in al-num al-ratio");
    ratio.title = "How much bigger one side must be, in % (300 = 3 times)";
    ratio.min = "101";
    ratio.step = "50";
    const ratioOn = o.kind === "stackedBuy" || o.kind === "stackedSell";
    ratio.classList.toggle("hidden", !ratioOn);
    const pct = h("span", "al-word", "%");
    pct.classList.toggle("hidden", !ratioOn);
    const read = (): Operand => {
      const v = sel.value;
      if (v.startsWith("ind:")) return { kind: "indicator", indicator: clone(this.indicators[Number(v.slice(4))]) };
      if (v.startsWith("drw:")) {
        const d = this.drawings.find((x) => `drw:${x.id}` === v)!;
        return { kind: "drawing", drawing: { id: d.id, tool: d.tool, label: d.label.replace(/ \(deleted\)$/, "") } };
      }
      const kind = v.slice(2) as OperandKind;
      if (kind === "value") return { kind, value: num.value === "" ? NaN : Number(num.value) };
      if (kind === "stackedBuy" || kind === "stackedSell") return { kind, ratio: Math.max(1.01, (Number(ratio.value) || 300) / 100) };
      return { kind };
    };
    sel.onchange = () => {
      const next = read();
      if (next.kind === "value" && o.kind !== "value") {
        // Start from something sensible: the last price for price-like comparisons.
        const last = this.lastPrice();
        if (side !== "count" && last !== null) next.value = last;
        else next.value = 0;
        num.value = String(next.value);
      }
      o = next;
      num.classList.toggle("hidden", next.kind !== "value");
      const showRatio = next.kind === "stackedBuy" || next.kind === "stackedSell";
      ratio.classList.toggle("hidden", !showRatio);
      pct.classList.toggle("hidden", !showRatio);
      set(next);
    };
    num.oninput = () => set((o = read()));
    ratio.oninput = () => set((o = read()));
    wrap.append(sel, num, ratio, pct);
    return wrap;
  }

  private lastPrice(): number | null {
    const ctx = this.host.chart()?.computeContext();
    if (!ctx || !ctx.n || ctx.spec.symbol !== this.rule?.symbol) return null;
    return ctx.bars.close[ctx.n - 1];
  }

  // ---------------------------------------------------------------- saving

  private save(): void {
    const r = this.rule;
    if (!r) return;
    const problem = validate(r);
    if (problem) {
      this.err.textContent = problem;
      return;
    }
    if (r.expires !== null && r.expires <= Date.now()) {
      this.err.textContent = "The end time has already passed.";
      return;
    }
    if (!this.isNew) {
      // Editing starts it afresh.
      r.enabled = true;
      delete r.ended;
    }
    this.host.engine.upsert(r);
    this.close();
  }
}

// ---------------------------------------------------------------- helpers

function label(text: string, control: HTMLElement): HTMLElement {
  const row = h("div", "al-field");
  row.append(h("span", "al-label", text), control);
  return row;
}

function allLeaves(g: Group): Leaf[] {
  return g.items.flatMap((x) => (x.kind === "group" ? allLeaves(x) : [x]));
}

function defaultLeaf(siblings?: (Leaf | Group)[]): Leaf {
  const prev = siblings?.filter((x): x is Leaf => x.kind === "cond").pop();
  if (prev) return clone({ ...prev, right: prev.right?.kind === "drawing" ? { kind: "value", value: 0 } : prev.right });
  return { kind: "cond", left: { kind: "close" }, op: "cross", right: { kind: "value", value: 0 } };
}

/** Keeps a row's fields consistent after its operation changed. */
function fixLeaf(l: Leaf, was: Op): void {
  if (isMoving(l.op)) {
    l.amount ??= l.op.endsWith("Pct") ? 0.5 : 10;
    l.bars ??= 1;
    if (isMoving(was) && was.endsWith("Pct") !== l.op.endsWith("Pct")) l.amount = l.op.endsWith("Pct") ? 0.5 : 10;
    delete l.right;
    delete l.lower;
    delete l.upper;
  } else if (isChannel(l.op)) {
    if (!isChannel(was)) {
      const base = l.right?.kind === "value" ? l.right.value ?? 0 : 0;
      l.right = undefined;
      l.lower = { kind: "value", value: base };
      l.upper = { kind: "value", value: base };
    }
  } else {
    if (isChannel(was) || isMoving(was) || !l.right) {
      const base = l.lower?.kind === "value" ? l.lower.value ?? 0 : 0;
      l.right = { kind: "value", value: base };
      delete l.lower;
      delete l.upper;
    }
    if (l.right?.kind === "drawing" && ALERT_DRAWINGS[l.right.drawing?.tool ?? ""] === "band") l.right = { kind: "value", value: 0 };
  }
}

/** Why a rule can't be saved, or null. */
export function validate(r: AlertRule): string | null {
  if (!r.symbol) return "Pick a symbol.";
  if (r.when.kind === "script") {
    if (!r.when.scriptId || !scripts.get(r.when.scriptId)) return "Pick a script.";
    return null;
  }
  const ls = allLeaves(r.when);
  if (!ls.length) return "Add at least one condition.";
  for (const g of [r.when, ...r.when.items.filter((x): x is Group => x.kind === "group")]) if (!g.items.length) return "A group has no conditions.";
  const bad = (o: Operand | undefined) => !o || (o.kind === "value" && !Number.isFinite(o.value ?? NaN));
  for (const l of ls) {
    if (isMoving(l.op)) {
      if (!Number.isFinite(l.amount ?? NaN) || (l.amount ?? 0) < 0) return "Enter how much it should move.";
      continue;
    }
    if (isChannel(l.op)) {
      if (l.right?.kind === "drawing") continue;
      if (bad(l.lower) || bad(l.upper)) return "Enter both channel bounds.";
      continue;
    }
    if (bad(l.right)) return `Enter a value to compare ${KIND_LABEL[l.left.kind].toLowerCase()} with.`;
    if (PRICE_KINDS.has(l.left.kind) && l.right?.kind === l.left.kind) return "A condition compares a value with itself.";
  }
  return null;
}

function drawingLabel(d: Drawing, fmt: (v: number) => string): string {
  const name = findTool(d.tool)?.name ?? d.tool;
  const text = typeof d.props.text === "string" && d.props.text.trim() ? ` “${d.props.text.trim().slice(0, 24)}”` : "";
  const p = d.points.map((a) => a.p);
  if (!p.length) return name + text;
  if (d.tool === "hline" || d.tool === "hray") return `${name} ${fmt(p[0])}${text}`;
  const lo = Math.min(...p);
  const hi = Math.max(...p);
  return `${name} ${fmt(lo)}–${fmt(hi)}${text}`;
}

function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const z = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}`;
}

/** The summary line for a rule (panel, toasts). */
export function ruleSummary(r: AlertRule): string {
  return whenSummary(r.when, (v) => fmtNum(v, findSymbol(r.symbol)?.tickSize), (id) => scripts.titleOf(id));
}
