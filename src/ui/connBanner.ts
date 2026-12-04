/**
 * A banner across the top of the charts while a live connection is down: what happened and
 * when it retries (counting down), then a brief "Reconnected" once it's back.
 *
 * Short blips (a resync that reconnects at once) don't show it: it appears after the connection
 * has been down for a moment.
 */

/** Down this long before the banner shows. */
const SHOW_AFTER_MS = 1500;

export class ConnectionBanner {
  private readonly el: HTMLDivElement;
  private readonly text: HTMLSpanElement;
  private downSince = 0;
  private detail = "";
  /** When the next retry is (ms), parsed from "retrying in 4 s". */
  private retryAt = 0;
  private venue = "";
  private shown = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(parent: HTMLElement) {
    this.el = document.createElement("div");
    this.el.className = "conn-banner hidden";
    this.el.setAttribute("role", "status");
    const icon = document.createElement("span");
    icon.className = "conn-banner-icon";
    this.text = document.createElement("span");
    this.el.append(icon, this.text);
    parent.append(this.el);
  }

  /** The active chart's feed state (null: not a live feed). */
  update(state: string | null, detail: string, venue: string): void {
    // "closed" is a venue with nothing to watch, not a failure.
    const down = state === "error";
    if (!down) {
      if (this.downSince) this.recovered();
      this.downSince = 0;
      return;
    }
    this.venue = venue;
    const now = Date.now();
    if (!this.downSince) this.downSince = now;
    // A new reason (each failed attempt sends one) restarts the countdown.
    if (detail !== this.detail) {
      this.detail = detail;
      const m = /retrying in (\d+(?:\.\d+)?) s/.exec(detail);
      this.retryAt = m ? now + Number(m[1]) * 1000 : /under a second/.test(detail) ? now + 800 : 0;
    }
    if (!this.timer) this.timer = setInterval(() => this.tick(), 250);
    this.tick();
  }

  private tick(): void {
    if (!this.downSince) return;
    const now = Date.now();
    if (now - this.downSince < SHOW_AFTER_MS) return;
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    // The reason without the retry note (shown as a countdown instead).
    const why = this.detail
      .split(" · ")[0]
      .replace(/;?\s*retrying in [^·]*/, "")
      .trim();
    const left = Math.ceil((this.retryAt - now) / 1000);
    const retry = this.retryAt ? (left > 0 ? `retrying in ${left} s` : "retrying now") : "reconnecting";
    this.text.textContent = `Connection to ${this.venue || "the data feed"} lost${why ? ` (${why})` : ""}. ${retry[0].toUpperCase()}${retry.slice(1)}… Charts keep what they have.`;
    this.el.className = "conn-banner down";
    this.shown = true;
  }

  private recovered(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.detail = "";
    if (!this.shown) return;
    this.shown = false;
    this.text.textContent = "Reconnected.";
    this.el.className = "conn-banner up";
    this.hideTimer = setTimeout(() => {
      this.el.classList.add("leaving");
      this.hideTimer = setTimeout(() => this.el.classList.add("hidden"), 250);
    }, 1800);
  }
}
