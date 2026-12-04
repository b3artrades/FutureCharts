/** Debug overlay switch (Ctrl+Shift+D): per-chart redraw rate, draw time and indicator costs. */
export const debugState = {
  on: false,
  listeners: new Set<() => void>(),
  toggle(): void {
    debugState.on = !debugState.on;
    for (const l of debugState.listeners) l();
  },
};
