/**
 * App-drawn popup for every <select>. The desktop app's WebView2 has known bugs with the
 * native dropdown popup (it may not close when you click elsewhere), so the native popup is
 * never opened: a mousedown on a <select> opens this list instead. The <select> stays in
 * place and keeps its value, so existing code (value, change / input events) is unchanged.
 *
 * - Clicking anywhere else closes it, and that click doesn't also act on what's underneath.
 * - Escape closes it (without closing the dialog behind it); arrows, Home / End, Enter, and
 *   typing a letter to jump work while it's open.
 */

let open: { sel: HTMLSelectElement; list: HTMLDivElement; active: number; cleanup: () => void } | null = null;

export function installDropdowns(): void {
  window.addEventListener(
    "mousedown",
    (e) => {
      const sel = (e.target as Element | null)?.closest?.("select");
      if (!(sel instanceof HTMLSelectElement) || sel.multiple || sel.disabled || e.button !== 0) return;
      e.preventDefault(); // no native popup
      if (open?.sel === sel) {
        close();
        return;
      }
      sel.focus();
      show(sel);
    },
    true,
  );
  // Keyboard openers on a focused select (Alt+Down, F4, Space, Enter) also use the app list.
  window.addEventListener(
    "keydown",
    (e) => {
      if (open) return;
      const sel = document.activeElement;
      if (!(sel instanceof HTMLSelectElement) || sel.multiple || sel.disabled) return;
      if ((e.altKey && e.key === "ArrowDown") || e.key === "F4" || e.key === " " || e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        show(sel);
      }
    },
    true,
  );
}

function show(sel: HTMLSelectElement): void {
  close();
  const list = document.createElement("div");
  list.className = "dd-list";
  list.setAttribute("role", "listbox");
  const opts = [...sel.options];
  opts.forEach((o, k) => {
    const item = document.createElement("div");
    item.className = "dd-item" + (o.disabled ? " disabled" : "") + (k === sel.selectedIndex ? " selected" : "");
    item.textContent = o.textContent;
    item.setAttribute("role", "option");
    item.addEventListener("mouseenter", () => setActive(k));
    item.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!o.disabled) choose(k);
    });
    list.append(item);
  });
  document.body.append(list);
  place(sel, list);

  // Outside clicks close the list and are swallowed (pointerdown and the click it makes).
  const outside = (e: Event) => {
    const t = e.target as Node;
    if (list.contains(t) || t === sel) return;
    e.preventDefault();
    e.stopPropagation();
    close();
    const eat = (ev: Event) => {
      ev.preventDefault();
      ev.stopPropagation();
    };
    for (const type of ["mousedown", "mouseup", "click"]) window.addEventListener(type, eat, { capture: true, once: true });
    // If no click follows (e.g. a drag), stop eating after this gesture.
    setTimeout(() => ["mousedown", "mouseup", "click"].forEach((type) => window.removeEventListener(type, eat, true)), 400);
  };
  let typed = "";
  let typedAt = 0;
  const key = (e: KeyboardEvent) => {
    const n = opts.length;
    const st = open!;
    const step = (from: number, d: number) => {
      for (let k = from + d, guard = 0; guard < n; k += d, guard++) {
        const j = ((k % n) + n) % n;
        if (!opts[j].disabled) return j;
      }
      return from;
    };
    if (e.key === "Escape" || e.key === "Tab") close();
    else if (e.key === "ArrowDown") setActive(step(st.active, 1));
    else if (e.key === "ArrowUp") setActive(step(st.active, -1));
    else if (e.key === "Home") setActive(step(-1, 1));
    else if (e.key === "End") setActive(step(n, -1));
    else if (e.key === "Enter" || e.key === " ") choose(st.active);
    else if (e.key.length === 1) {
      const now = performance.now();
      typed = now - typedAt < 700 ? typed + e.key.toLowerCase() : e.key.toLowerCase();
      typedAt = now;
      const j = opts.findIndex((o) => !o.disabled && (o.textContent ?? "").toLowerCase().startsWith(typed));
      if (j >= 0) setActive(j);
    } else return;
    if (e.key !== "Tab") e.preventDefault();
    e.stopPropagation();
  };
  const away = () => close();
  const scroll = (e: Event) => {
    if (!list.contains(e.target as Node)) close();
  };
  window.addEventListener("pointerdown", outside, true);
  window.addEventListener("keydown", key, true);
  window.addEventListener("resize", away);
  window.addEventListener("blur", away);
  window.addEventListener("scroll", scroll, true);
  open = {
    sel,
    list,
    active: Math.max(0, sel.selectedIndex),
    cleanup: () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", away);
      window.removeEventListener("blur", away);
      window.removeEventListener("scroll", scroll, true);
      list.remove();
    },
  };
  setActive(open.active);
}

function setActive(k: number): void {
  if (!open) return;
  const items = open.list.children;
  items[open.active]?.classList.remove("active");
  open.active = k;
  const it = items[k] as HTMLElement | undefined;
  it?.classList.add("active");
  it?.scrollIntoView({ block: "nearest" });
}

function choose(k: number): void {
  if (!open) return;
  const sel = open.sel;
  close();
  if (sel.selectedIndex !== k) {
    sel.selectedIndex = k;
    sel.dispatchEvent(new Event("input", { bubbles: true }));
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  }
  sel.focus();
}

function close(): void {
  if (!open) return;
  const o = open;
  open = null;
  o.cleanup();
}

/** Below the select (above it if there's no room), at least as wide, inside the window. */
function place(sel: HTMLSelectElement, list: HTMLDivElement): void {
  const r = sel.getBoundingClientRect();
  list.style.minWidth = `${Math.round(r.width)}px`;
  list.style.left = "0px";
  list.style.top = "0px";
  const h = list.offsetHeight;
  const w = list.offsetWidth;
  const below = window.innerHeight - r.bottom - 6;
  const above = r.top - 6;
  const up = h > below && above > below;
  const maxH = Math.max(80, up ? above : below);
  list.style.maxHeight = `${Math.floor(maxH)}px`;
  const top = up ? r.top - Math.min(h, maxH) - 2 : r.bottom + 2;
  const left = Math.min(Math.max(4, r.left), window.innerWidth - w - 4);
  list.style.left = `${Math.round(left)}px`;
  list.style.top = `${Math.round(top)}px`;
}
