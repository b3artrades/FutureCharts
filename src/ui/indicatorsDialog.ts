import { CATEGORIES, INDICATORS } from "../indicators/registry";
import { SCRIPT_CATEGORY, SCRIPT_PREFIX, scripts } from "../chartscript/scripts";
import type { IndicatorDef } from "../indicators/types";

const FAV_KEY = "b3ar-charts:favorite-indicators";

/** TradingView-style indicator picker: search, categories, favorites. Clicking a row adds it. */
export class IndicatorsDialog {
  private readonly backdrop: HTMLDivElement;
  private readonly search: HTMLInputElement;
  private readonly nav: HTMLDivElement;
  private readonly list: HTMLDivElement;
  private category = "All";
  private favorites: Set<string>;

  constructor(
    private readonly onAdd: (id: string) => void,
    /** Opens a Chartscript script in the editor (its id without the cs: prefix). */
    private readonly onEditScript?: (scriptId: string) => void,
  ) {
    this.favorites = loadFavorites();
    this.backdrop = document.createElement("div");
    this.backdrop.className = "modal-backdrop hidden";
    this.backdrop.innerHTML = `
      <div class="modal ind-dialog" role="dialog" aria-label="Indicators">
        <div class="modal-head"><span class="modal-title">Indicators</span><button class="modal-close" title="Close">✕</button></div>
        <div class="ind-search-wrap"><input class="ind-search" placeholder="Search" spellcheck="false" /></div>
        <div class="ind-body"><div class="ind-nav"></div><div class="ind-list"></div></div>
      </div>`;
    document.body.append(this.backdrop);
    this.search = this.backdrop.querySelector(".ind-search")!;
    this.nav = this.backdrop.querySelector(".ind-nav")!;
    this.list = this.backdrop.querySelector(".ind-list")!;
    this.backdrop.querySelector(".modal-close")!.addEventListener("click", () => this.close());
    this.backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === this.backdrop) this.close();
    });
    this.backdrop.addEventListener("keydown", (e) => e.stopPropagation());
    // Escape closes even when focus has left the dialog (e.g. after clicking a row).
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.isOpen) this.close();
    });
    this.search.addEventListener("input", () => this.renderList());
    this.renderNav();
    scripts.onListChanged(() => {
      if (!this.isOpen) return;
      this.renderNav();
      this.renderList();
    });
  }

  /** Built-in indicators and the user's scripts. */
  private all(): IndicatorDef[] {
    return [...INDICATORS, ...scripts.defsList()];
  }

  open(): void {
    this.backdrop.classList.remove("hidden");
    this.search.value = "";
    this.renderList();
    this.search.focus();
  }

  close(): void {
    this.backdrop.classList.add("hidden");
  }

  get isOpen(): boolean {
    return !this.backdrop.classList.contains("hidden");
  }

  private renderNav(): void {
    this.nav.innerHTML = "";
    const all = this.all();
    for (const c of ["Favorites", SCRIPT_CATEGORY, "All", ...CATEGORIES]) {
      const b = document.createElement("button");
      b.className = `ind-cat${c === this.category ? " active" : ""}`;
      const count = c === "Favorites" ? this.favorites.size : c === "All" ? all.length : all.filter((d) => d.category === c).length;
      b.innerHTML = `<span>${c === "Favorites" ? "★ " : ""}${c}</span><span class="count">${count}</span>`;
      b.addEventListener("click", () => {
        this.category = c;
        this.search.value = "";
        this.renderNav();
        this.renderList();
      });
      this.nav.append(b);
    }
  }

  private items(): IndicatorDef[] {
    const q = this.search.value.trim().toLowerCase();
    const all = this.all();
    if (q) return all.filter((d) => d.name.toLowerCase().includes(q) || (d.short ?? "").toLowerCase().includes(q) || d.category.toLowerCase().includes(q));
    if (this.category === "Favorites") return all.filter((d) => this.favorites.has(d.id));
    if (this.category === "All") return all;
    return all.filter((d) => d.category === this.category);
  }

  private renderList(): void {
    const items = this.items().slice().sort((a, b) => a.name.localeCompare(b.name));
    this.list.innerHTML = "";
    if (!items.length) {
      const empty = document.createElement("div");
      empty.className = "ind-empty";
      empty.textContent =
        this.category === "Favorites" && !this.search.value
          ? "Star an indicator to add it to favorites."
          : this.category === SCRIPT_CATEGORY && !this.search.value
            ? "No scripts yet. Open the Chartscript editor (the </> button at the bottom left, or Alt+E) to write one."
            : "No indicators match.";
      this.list.append(empty);
      return;
    }
    const showCat = this.category === "All" || this.category === "Favorites" || !!this.search.value.trim();
    for (const d of items) {
      const row = document.createElement("div");
      row.className = "ind-item";
      const star = document.createElement("button");
      star.className = `star${this.favorites.has(d.id) ? " on" : ""}`;
      star.textContent = this.favorites.has(d.id) ? "★" : "☆";
      star.title = "Favorite";
      star.addEventListener("click", (e) => {
        e.stopPropagation();
        if (this.favorites.has(d.id)) this.favorites.delete(d.id);
        else this.favorites.add(d.id);
        saveFavorites(this.favorites);
        this.renderNav();
        this.renderList();
      });
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = d.name;
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = showCat ? d.category : d.placement === "pane" ? "pane" : "overlay";
      row.append(star, name, tag);
      if (d.id.startsWith(SCRIPT_PREFIX) && this.onEditScript) {
        const edit = document.createElement("button");
        edit.className = "edit";
        edit.textContent = "Edit";
        edit.title = "Open in the Chartscript editor";
        edit.addEventListener("click", (e) => {
          e.stopPropagation();
          this.close();
          this.onEditScript!(d.id.slice(SCRIPT_PREFIX.length));
        });
        row.append(edit);
      }
      row.addEventListener("click", () => {
        this.onAdd(d.id);
        row.classList.add("added");
        setTimeout(() => row.classList.remove("added"), 600);
      });
      this.list.append(row);
    }
  }
}

function loadFavorites(): Set<string> {
  try {
    const raw = localStorage.getItem(FAV_KEY);
    if (raw) return new Set(JSON.parse(raw) as string[]);
  } catch {
    /* ignore */
  }
  return new Set();
}

function saveFavorites(s: Set<string>): void {
  try {
    localStorage.setItem(FAV_KEY, JSON.stringify([...s]));
  } catch {
    /* ignore */
  }
}
