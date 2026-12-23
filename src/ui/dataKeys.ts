/**
 * Settings → Data sources: your own keys for data providers that need an account
 * (Alpaca, Massive, Databento, Rithmic, Ironbeam). Keys are stored by the core in the app's data folder
 * and never come back to the window in full: it sees masked versions.
 */
const inDesktopApp = () => "__TAURI_INTERNALS__" in window;

export type DataProvider = "alpaca" | "massive" | "databento" | "rithmic" | "ironbeam";
/** Provider → field → value (secrets masked). */
export type MaskedKeys = Partial<Record<DataProvider, Record<string, string>>>;

interface Field {
  id: string;
  label: string;
  /** Secret: a password box, kept when left empty. */
  secret?: boolean;
  /** A choice instead of text: [value, label]; the first is the default. */
  options?: [string, string][];
}

interface ProviderInfo {
  id: DataProvider;
  name: string;
  fields: Field[];
  /** Fields that must be set for it to work. */
  required: string[];
  hint: string;
}

export const PROVIDERS: ProviderInfo[] = [
  {
    id: "alpaca",
    name: "Alpaca",
    fields: [
      { id: "key_id", label: "API key ID", secret: true },
      { id: "secret", label: "Secret key", secret: true },
      {
        id: "feed",
        label: "Feed",
        options: [
          ["iex", "IEX only (free plan)"],
          ["sip", "All US exchanges, SIP (Algo Trader Plus)"],
          ["delayed_sip", "All US exchanges, 15 minutes delayed"],
        ],
      },
    ],
    required: ["key_id", "secret"],
    hint: "US stocks and ETFs. Get a key at alpaca.markets → your dashboard → API keys (paper or live keys both work for data). The free plan streams the IEX exchange only, a few % of US volume, so volume and footprints show IEX trades only.",
  },
  {
    id: "massive",
    name: "Massive (formerly Polygon.io)",
    fields: [
      { id: "key", label: "API key", secret: true },
      {
        id: "timing",
        label: "Your plan's data",
        options: [
          ["realtime", "Real-time (Stocks Advanced, Futures Advanced)"],
          ["delayed", "Delayed (Stocks Starter / Developer, Futures Developer)"],
          ["eod", "End of day only (free Basic plan: history, no live stream)"],
        ],
      },
    ],
    required: ["key"],
    hint: "US stocks and CME futures. Get a key at massive.com → Dashboard → API keys. Live streams need a paid plan; the free plan gives daily history only, 5 requests a minute.",
  },
  {
    id: "databento",
    name: "Databento",
    fields: [
      { id: "key", label: "API key", secret: true },
      {
        id: "depth",
        label: "Order book",
        options: [
          ["mbo", "Full depth, every order (MBO)"],
          ["mbp-10", "Top 10 levels (MBP-10)"],
          ["mbp-1", "Best bid and ask only (MBP-1)"],
        ],
      },
    ],
    required: ["key"],
    hint: "CME futures (NQ, ES, CL, GC…) with the order book. Get a key at databento.com → Portal → API keys. Live data needs a plan that includes CME live data; if yours doesn't include the order book depth you pick, choose a smaller one.",
  },
  {
    id: "rithmic",
    name: "Rithmic",
    fields: [
      { id: "user", label: "User" },
      { id: "password", label: "Password", secret: true },
      { id: "system", label: "System (e.g. Rithmic Paper Trading, Rithmic 01, your prop firm's)" },
      { id: "gateway", label: "Gateway URL (empty: the test gateway for Rithmic Test, else wss://rprotocol.rithmic.com:443)" },
      { id: "app", label: "App name (empty: FutureCharts)" },
      {
        id: "depth",
        label: "Order book",
        options: [
          ["l2", "Price levels (L2)"],
          ["l1", "Best bid and ask only (L1)"],
        ],
      },
    ],
    required: ["user", "password", "system"],
    hint: "CME futures through the Rithmic login your broker or prop firm gave you (the one R|Trader Pro uses), with CME market data on the account. Rithmic allows one login per user at a time: running R|Trader Pro or another Rithmic app with the same user logs this one out. Rithmic may require apps to be approved (the app name); ask your broker if the login is refused.",
  },
  {
    id: "ironbeam",
    name: "Ironbeam",
    fields: [
      { id: "user", label: "Username (your Ironbeam account number)" },
      { id: "apikey", label: "API key", secret: true },
      { id: "password", label: "Password (Enterprise API keys only; leave empty otherwise)", secret: true },
      {
        id: "env",
        label: "Account",
        options: [
          ["live", "Live (live.ironbeamapi.com)"],
          ["demo", "Demo (demo.ironbeamapi.com)"],
        ],
      },
      {
        id: "depth",
        label: "Order book",
        options: [
          ["l2", "Price levels (L2)"],
          ["l1", "Best bid and ask only (L1)"],
        ],
      },
    ],
    required: ["user", "apikey"],
    hint: "CME futures (NQ, ES, CL, GC…) through your Ironbeam account and API key (Ironbeam → API access), with CME market data on the account. Pick Demo for a demo account's login. Charts load about 5000 bars back: Ironbeam serves no older candles. Up to 10 symbols stream at a time.",
  },
];

let cache: MaskedKeys = {};
const listeners = new Set<() => void>();

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

/** Loads the masked keys from the core (desktop app only). */
export async function loadDataKeys(): Promise<MaskedKeys> {
  if (!inDesktopApp()) return cache;
  try {
    cache = await invoke<MaskedKeys>("data_keys");
  } catch {
    /* keep */
  }
  return cache;
}

/** True when the provider's required fields are set (as of the last load). */
export function hasDataKey(p: DataProvider): boolean {
  const m = cache[p];
  const info = PROVIDERS.find((x) => x.id === p)!;
  return !!m && info.required.every((f) => !!m[f]);
}

/** A saved setting (non-secret fields only are readable). */
export function dataSetting(p: DataProvider, field: string): string {
  return cache[p]?.[field] ?? "";
}

/** Another window saved keys: load them again and tell this window's listeners. */
export async function reloadDataKeys(): Promise<void> {
  await loadDataKeys();
  for (const fn of listeners) fn();
}

export function onDataKeysChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Saves a provider's settings (empty values remove them) and tells listeners. */
export async function saveDataKeys(p: DataProvider, values: Record<string, string>): Promise<void> {
  await invoke("data_set_keys", { provider: p, values });
  await loadDataKeys();
  for (const fn of listeners) fn();
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** Notes after saving, by provider. */
const notes: Partial<Record<DataProvider, { ok: boolean; text: string }>> = {};

/** Renders the Data sources settings page into `el`. */
export function renderDataKeys(el: HTMLElement, rerender: () => void): void {
  el.innerHTML = "";
  el.append(h("div", "settings-group", "Data sources"));
  el.append(
    h(
      "div",
      "settings-note",
      "Data providers that need your own account. Keys are kept by the app in its data folder on this computer (not in the window, not in backups) and only sent to the provider they belong to. Pick the source in the Connection menu at the top left.",
    ),
  );
  if (!inDesktopApp()) {
    el.append(h("div", "settings-note", "Data source keys work in the desktop app."));
    return;
  }
  for (const p of PROVIDERS) {
    const saved = cache[p.id] ?? {};
    const have = p.required.every((f) => !!saved[f]);
    const row = h("div", "ai-key-row dk-row");
    const name = h("div", "ai-key-name");
    name.append(h("b", "", p.name), h("span", have ? "ai-key-on" : "ai-key-off", have ? ` Key saved (${saved[p.fields[0].id]})` : " No key"));
    row.append(name);
    const inputs = new Map<string, HTMLInputElement | HTMLSelectElement>();
    const grid = h("div", "dk-grid");
    for (const f of p.fields) {
      const label = h("label", "dk-label", f.label);
      let input: HTMLInputElement | HTMLSelectElement;
      if (f.options) {
        const sel = h("select", "ai-key-input dk-select");
        for (const [v, t] of f.options) sel.append(new Option(t, v));
        sel.value = saved[f.id] || f.options[0][0];
        input = sel;
      } else {
        const inp = h("input", "ai-key-input");
        inp.type = f.secret ? "password" : "text";
        inp.autocomplete = "off";
        inp.spellcheck = false;
        inp.placeholder = saved[f.id] ? `${saved[f.id]} (leave empty to keep)` : `Paste your ${f.label.replace(/^API/, "API")}`;
        input = inp;
      }
      inputs.set(f.id, input);
      grid.append(label, input);
    }
    row.append(grid);
    const ctl = h("div", "ai-key-ctl dk-ctl");
    const save = h("button", "btn primary", "Save");
    const collect = (): Record<string, string> => {
      const v: Record<string, string> = {};
      for (const f of p.fields) {
        const val = inputs.get(f.id)!.value.trim();
        // Empty secret boxes keep what's saved.
        if (f.secret && !val) continue;
        v[f.id] = val;
      }
      return v;
    };
    save.onclick = async () => {
      const v = collect();
      const missing = p.required.filter((f) => !v[f] && !saved[f]);
      if (missing.length) {
        notes[p.id] = { ok: false, text: `Enter the ${missing.map((m) => p.fields.find((f) => f.id === m)!.label.toLowerCase()).join(" and ")}.` };
        return rerender();
      }
      try {
        await saveDataKeys(p.id, v);
        notes[p.id] = { ok: true, text: "Saved. Open the source from the Connection menu; a connection already open reconnects with it now." };
      } catch (e) {
        notes[p.id] = { ok: false, text: String(e) };
      }
      rerender();
    };
    ctl.append(save);
    if (have) {
      const rm = h("button", "btn", "Remove");
      rm.onclick = async () => {
        const v: Record<string, string> = {};
        for (const f of p.fields) v[f.id] = "";
        try {
          await saveDataKeys(p.id, v);
          notes[p.id] = { ok: true, text: "Removed." };
        } catch (e) {
          notes[p.id] = { ok: false, text: String(e) };
        }
        rerender();
      };
      ctl.append(rm);
    }
    row.append(ctl, h("div", "settings-note ai-key-hint", p.hint));
    const note = notes[p.id];
    if (note) row.append(h("div", `settings-note ${note.ok ? "mcp-ok" : "mcp-error"}`, note.text));
    el.append(row);
  }
}
