import { clock } from "../clock";
import { tzLabel, tzOffset } from "../time";

const ZONES = ["America/New_York", "America/Chicago", "America/Los_Angeles", "Europe/London", "UTC"];

/** Bottom bar: data note, runtime, clock and display time zone. */
export class StatusBar {
  private readonly note: HTMLSpanElement;
  private readonly runtime: HTMLSpanElement;
  private readonly clock: HTMLSpanElement;
  private readonly tzSelect: HTMLSelectElement;

  constructor(root: HTMLElement, tz: string, onTz: (tz: string) => void) {
    root.innerHTML = "";
    this.note = document.createElement("span");
    this.note.className = "sb-note";
    this.runtime = document.createElement("span");
    this.runtime.className = "sb-runtime";
    const spacer = document.createElement("div");
    spacer.className = "tb-spacer";
    this.clock = document.createElement("span");
    this.clock.className = "sb-clock";
    this.tzSelect = document.createElement("select");
    this.tzSelect.className = "sb-tz";
    for (const z of ZONES) {
      const o = document.createElement("option");
      o.value = z;
      o.textContent = tzLabel(z);
      this.tzSelect.append(o);
    }
    this.showTz(tz);
    this.tzSelect.addEventListener("change", () => {
      onTz(this.tzSelect.value);
      this.tick();
    });
    root.append(this.note, this.runtime, spacer, this.clock, this.tzSelect);
    this.tick();
    setInterval(() => this.tick(), 1000);
  }

  /** Shows another time zone (changed from another window). */
  setTz(tz: string): void {
    this.showTz(tz);
    this.tick();
  }

  /** Selects `tz`, adding it to the list if it isn't one of the usual zones. */
  private showTz(tz: string): void {
    if (![...this.tzSelect.options].some((o) => o.value === tz)) {
      const o = document.createElement("option");
      o.value = tz;
      o.textContent = tzLabel(tz);
      this.tzSelect.append(o);
    }
    this.tzSelect.value = tz;
  }

  setNote(text: string): void {
    this.note.textContent = text;
  }

  setRuntime(text: string): void {
    this.runtime.textContent = text;
  }

  private tick(): void {
    const now = clock.now();
    const tz = this.tzSelect.value;
    const off = tzOffset(now, tz);
    const d = new Date((now + off) * 1000);
    const p = (n: number) => (n < 10 ? "0" + n : String(n));
    const hrs = off / 3600;
    const offLabel = hrs === 0 ? "UTC" : `UTC${hrs > 0 ? "+" : ""}${hrs}`;
    this.clock.textContent = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} (${offLabel})`;
  }
}
