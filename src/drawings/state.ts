/** Drawing toolbar state shared by every chart (active tool, magnet, lock / hide all). */
export type MagnetMode = "off" | "weak" | "strong";
export type CursorMode = "cross" | "dot" | "arrow" | "eraser";

class DrawingState {
  /** Active drawing tool id, or null for the cursor. */
  tool: string | null = null;
  cursor: CursorMode = "cross";
  magnet: MagnetMode = "off";
  /** Keep the tool after placing a drawing. */
  stay = false;
  lockAll = false;
  hideAll = false;
  /** Icon placed by the icon tool. */
  icon = "★";
  /** Last tool used in each toolbar group. */
  lastInGroup: Record<string, string> = {};
  private listeners = new Set<() => void>();

  constructor() {
    try {
      const s = JSON.parse(localStorage.getItem("b3ar-charts:draw-state") ?? "{}");
      if (s.magnet) this.magnet = s.magnet;
      if (typeof s.stay === "boolean") this.stay = s.stay;
      if (s.cursor) this.cursor = s.cursor;
      if (s.lastInGroup) this.lastInGroup = s.lastInGroup;
    } catch {
      /* ignore */
    }
  }

  set(patch: Partial<Pick<DrawingState, "tool" | "cursor" | "magnet" | "stay" | "lockAll" | "hideAll" | "icon">>): void {
    Object.assign(this, patch);
    this.emit();
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(): void {
    try {
      localStorage.setItem("b3ar-charts:draw-state", JSON.stringify({ magnet: this.magnet, stay: this.stay, cursor: this.cursor, lastInGroup: this.lastInGroup }));
    } catch {
      /* ignore */
    }
    for (const fn of this.listeners) fn();
  }
}

export const drawingState = new DrawingState();
