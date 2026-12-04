/** Short message at the bottom of the window (slides in and out while animating). */
import { motionOn } from "./motion";

let el: HTMLDivElement | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

/** A button in the toast (Undo). Clicking it runs `run` and closes the toast. */
export interface ToastAction {
  label: string;
  run: () => void;
}

export function toast(text: string, kind: "ok" | "error" = "ok", ms = 2600, action?: ToastAction): void {
  if (!el) {
    el = document.createElement("div");
    el.className = "toast hidden";
    el.setAttribute("role", "status");
    document.body.append(el);
  }
  const box = el;
  box.textContent = text;
  box.className = `toast ${kind}`;
  if (action) {
    const b = document.createElement("button");
    b.className = "toast-action";
    b.textContent = action.label;
    b.addEventListener("click", () => {
      action.run();
      if (timer) clearTimeout(timer);
      box.classList.add("hidden");
    });
    box.append(b);
  }
  // Restart the slide-in for a toast that replaces one still showing.
  void box.offsetWidth;
  box.classList.add("in");
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    if (!motionOn.ui()) return box.classList.add("hidden");
    box.classList.add("leaving");
    timer = setTimeout(() => box.classList.add("hidden"), 180);
  }, ms);
}
