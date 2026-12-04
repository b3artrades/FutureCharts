/**
 * Chart templates menu (toolbar button next to Indicators): save the active
 * chart as a template, apply one, rename or delete them.
 */
import { chartTemplates, type ChartTemplate } from "../workspace/templates";
import { toast } from "./toast";

export interface TemplatesHandlers {
  /** Saves the active chart under a name. */
  save(name: string): void;
  apply(t: ChartTemplate): void;
  /** Opens layout editing (move charts, copy / move indicators). */
  editLayout?(): void;
}

export class TemplatesMenu {
  readonly button: HTMLButtonElement;
  private menu: HTMLDivElement | null = null;

  constructor(private readonly h: TemplatesHandlers) {
    this.button = document.createElement("button");
    this.button.className = "tb-icon";
    this.button.title = "Chart templates";
    this.button.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM16.5 13v7M13 16.5h7"/></svg>`;
    this.button.addEventListener("click", () => (this.menu ? this.close() : this.open()));
  }

  open(): void {
    this.close();
    const m = document.createElement("div");
    m.className = "link-menu tpl-menu";
    m.addEventListener("pointerdown", (e) => e.stopPropagation());
    const head = document.createElement("div");
    head.className = "tpl-head";
    head.textContent = "Chart templates";
    const row = document.createElement("div");
    row.className = "tpl-save";
    const input = document.createElement("input");
    input.className = "tpl-input";
    input.placeholder = "Name for the active chart's setup";
    input.spellcheck = false;
    const saveBtn = document.createElement("button");
    saveBtn.className = "btn primary";
    saveBtn.textContent = "Save";
    const doSave = () => {
      const name = input.value.trim().slice(0, 50);
      if (!name) {
        input.focus();
        return;
      }
      const replacing = chartTemplates.all().some((t) => t.name.toLowerCase() === name.toLowerCase());
      if (replacing && !confirm(`Replace the template "${name}"?`)) return;
      this.h.save(name);
      toast(`Template "${name}" saved`);
      this.open();
    };
    saveBtn.addEventListener("click", doSave);
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") doSave();
      if (e.key === "Escape") this.close();
    });
    row.append(input, saveBtn);
    m.append(head, row);
    if (this.h.editLayout) {
      const edit = document.createElement("button");
      edit.className = "tpl-edit";
      edit.innerHTML = `<span class="tpl-edit-name">Edit layout…</span><span class="tpl-edit-hint">Move charts, copy or move indicators · Ctrl+Shift+E</span>`;
      edit.addEventListener("click", () => {
        this.close();
        this.h.editLayout?.();
      });
      m.append(edit);
    }
    const list = chartTemplates.all();
    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "tpl-empty";
      empty.textContent = "No templates yet. A template keeps the chart's indicators with their settings and its chart type.";
      m.append(empty);
    }
    for (const t of list) {
      const it = document.createElement("div");
      it.className = "tpl-item";
      const name = document.createElement("button");
      name.className = "tpl-name";
      name.textContent = t.name;
      name.title = `Apply to the active chart: ${t.indicators.length} indicator${t.indicators.length === 1 ? "" : "s"}${t.type ? `, ${t.type}` : ""}`;
      name.addEventListener("click", () => {
        this.close();
        this.h.apply(t);
      });
      const ren = document.createElement("button");
      ren.className = "tpl-act";
      ren.title = "Rename";
      ren.textContent = "✎";
      ren.addEventListener("click", () => {
        const inp = document.createElement("input");
        inp.className = "tpl-input";
        inp.value = t.name;
        name.replaceWith(inp);
        inp.focus();
        inp.select();
        const done = (ok: boolean) => {
          const v = inp.value.trim().slice(0, 50);
          if (ok && v && v !== t.name) chartTemplates.rename(t.id, v);
          this.open();
        };
        inp.addEventListener("keydown", (e) => {
          e.stopPropagation();
          if (e.key === "Enter") done(true);
          if (e.key === "Escape") done(false);
        });
        inp.addEventListener("blur", () => done(true));
      });
      const del = document.createElement("button");
      del.className = "tpl-act";
      del.title = "Delete";
      del.textContent = "✕";
      del.addEventListener("click", () => {
        if (!confirm(`Delete the template "${t.name}"?`)) return;
        chartTemplates.remove(t.id);
        this.open();
      });
      it.append(name, ren, del);
      m.append(it);
    }
    const r = this.button.getBoundingClientRect();
    m.style.left = `${Math.max(4, Math.min(window.innerWidth - 300, r.left))}px`;
    m.style.top = `${r.bottom + 4}px`;
    document.body.append(m);
    this.menu = m;
    setTimeout(() => {
      window.addEventListener("pointerdown", this.outside, true);
      input.focus();
    }, 0);
  }

  close(): void {
    this.menu?.remove();
    this.menu = null;
    window.removeEventListener("pointerdown", this.outside, true);
  }

  private readonly outside = (e: PointerEvent) => {
    if (this.menu && !this.menu.contains(e.target as Node) && e.target !== this.button && !this.button.contains(e.target as Node)) this.close();
  };
}
