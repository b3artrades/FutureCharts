// Keeps every popup menu inside the window. When a menu would run past the
// bottom edge it is capped at the space that's left and scrolls; if there is
// little room below but more above, it is moved up first. Runs off a single
// MutationObserver so each menu doesn't have to remember to call it.

const POPUPS = [
  ".ct-menu",
  ".link-menu",
  ".layout-panel",
  ".custom-pop",
  ".dt-flyout",
  ".dd-list",
  ".ds-menu",
].join(",");

const MARGIN = 6;
const MIN_ROWS = 160;

function fit(el: HTMLElement): void {
  if (!el.isConnected || el.getClientRects().length === 0) return;
  const r = el.getBoundingClientRect();
  // Natural height, even if a cap from an earlier pass is in place.
  const natural = el.scrollHeight + (el.offsetHeight - el.clientHeight);
  const vh = window.innerHeight;
  let top = r.top;
  if (top + natural > vh - MARGIN && vh - MARGIN - top < Math.min(natural, MIN_ROWS)) {
    // Little room below: move up as far as needed, never past the top edge.
    top = Math.max(MARGIN, vh - MARGIN - natural);
    const want = `${top}px`;
    if (el.style.top !== want) {
      el.style.top = want;
      el.style.bottom = "auto";
    }
  }
  const max = Math.floor(vh - MARGIN - top);
  const want = natural > max ? `${max}px` : "";
  if (el.style.maxHeight !== want && (want || el.dataset.fitMax)) {
    el.style.maxHeight = want;
    if (want) {
      el.style.overflowY = "auto";
      el.dataset.fitMax = String(max);
    } else delete el.dataset.fitMax;
  }
}

let queued = new Set<HTMLElement>();
let raf = 0;
function schedule(el: HTMLElement): void {
  queued.add(el);
  if (raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    const els = queued;
    queued = new Set();
    for (const e of els) fit(e);
  });
}

function scan(node: Node): void {
  if (!(node instanceof HTMLElement)) return;
  if (node.matches(POPUPS)) schedule(node);
  for (const el of node.querySelectorAll<HTMLElement>(POPUPS)) schedule(el);
}

export function installMenuFit(): void {
  const obs = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === "childList") {
        m.addedNodes.forEach(scan);
        // Items added inside an open menu change its height.
        const host = (m.target as HTMLElement).closest?.(POPUPS);
        if (host instanceof HTMLElement) schedule(host);
      } else if (m.target instanceof HTMLElement && m.target.matches(POPUPS)) {
        schedule(m.target);
      }
    }
  });
  obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"] });
  window.addEventListener("resize", () => {
    for (const el of document.querySelectorAll<HTMLElement>(POPUPS)) schedule(el);
  });
}
