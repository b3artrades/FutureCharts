/**
 * The app's "now" (unix seconds). Wall-clock time normally; during a replay
 * the replay feed points it at the replay cursor, so bar countdowns and the
 * status bar clock follow the replay.
 */
export const clock = {
  now: (): number => Date.now() / 1000,
  reset(): void {
    clock.now = () => Date.now() / 1000;
  },
};
