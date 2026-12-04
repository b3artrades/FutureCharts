/**
 * App-wide undo / redo (the Back and Forward buttons, Ctrl+Z / Ctrl+Y).
 *
 * Each undoable thing (a symbol's drawings, a chart's indicators, a chart's
 * type) is a "target" that can capture its state as a string and restore it.
 * Before a change, `record` saves the target's state. Undo restores it, after
 * saving the current state for redo.
 */
export interface Target {
  /** Same key = same target (e.g. "draw:MNQ"). */
  key: string;
  capture(): string;
  restore(state: string): void;
}

interface Entry {
  id: number;
  target: Target;
  label: string;
  state: string;
  time: number;
  coalesce: boolean;
}

const MAX = 200;
/** Live edits to the same target within this window (settings dialogs) are one step. */
const COALESCE_MS = 2000;

class History {
  private undoStack: Entry[] = [];
  private redoStack: Entry[] = [];
  private listeners = new Set<() => void>();
  private recordListeners = new Set<(label: string, id: number) => void>();
  private seq = 0;
  /** True while undo / redo restores a state (targets shouldn't record then). */
  restoring = false;

  /**
   * Saves `state` (default: the target's current state) as the step to go back to.
   * With `coalesce`, a change to the same target right after the previous one merges into it.
   */
  record(target: Target, label: string, opts: { state?: string; coalesce?: boolean } = {}): void {
    if (this.restoring) return;
    const now = performance.now();
    const top = this.undoStack[this.undoStack.length - 1];
    if (opts.coalesce && top && top.coalesce && top.target.key === target.key && now - top.time < COALESCE_MS && !this.redoStack.length) {
      top.time = now;
      return;
    }
    const id = ++this.seq;
    this.undoStack.push({ id, target, label, state: opts.state ?? target.capture(), time: now, coalesce: !!opts.coalesce });
    if (this.undoStack.length > MAX) this.undoStack.shift();
    this.redoStack = [];
    this.emit();
    for (const fn of this.recordListeners) fn(label, id);
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  get undoLabel(): string {
    return this.undoStack[this.undoStack.length - 1]?.label ?? "";
  }

  get redoLabel(): string {
    return this.redoStack[this.redoStack.length - 1]?.label ?? "";
  }

  undo(): boolean {
    return this.move(this.undoStack, this.redoStack);
  }

  redo(): boolean {
    return this.move(this.redoStack, this.undoStack);
  }

  /** Forgets steps whose target matches (e.g. charts that no longer exist). */
  drop(match: (key: string) => boolean): void {
    this.undoStack = this.undoStack.filter((e) => !match(e.target.key));
    this.redoStack = this.redoStack.filter((e) => !match(e.target.key));
    this.emit();
  }

  /** A new undo step was recorded (the undo toasts listen). */
  onRecord(fn: (label: string, id: number) => void): () => void {
    this.recordListeners.add(fn);
    return () => this.recordListeners.delete(fn);
  }

  /** Undoes step `id` if it's still the latest; false if something came after it. */
  undoStep(id: number): boolean {
    if (this.undoStack[this.undoStack.length - 1]?.id !== id) return false;
    return this.undo();
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private move(from: Entry[], to: Entry[]): boolean {
    const e = from.pop();
    if (!e) return false;
    to.push({ ...e, state: e.target.capture(), time: 0 });
    this.restoring = true;
    try {
      e.target.restore(e.state);
    } finally {
      this.restoring = false;
    }
    this.emit();
    return true;
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }
}

export const history = new History();
