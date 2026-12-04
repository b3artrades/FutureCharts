/**
 * Alert sounds, made with Web Audio (no sound files, nothing to license).
 *
 * Browsers only allow sound after the user has interacted with the page, so the audio context is
 * started on the first click or key press.
 */

export const SOUNDS: { id: string; name: string }[] = [
  { id: "chime", name: "Chime" },
  { id: "bell", name: "Bell" },
  { id: "pluck", name: "Pluck" },
  { id: "ping", name: "Ping" },
  { id: "rise", name: "Rising" },
  { id: "alarm", name: "Alarm (3 beeps)" },
  { id: "none", name: "No sound" },
];

let ac: AudioContext | null = null;

function ctx(): AudioContext | null {
  try {
    ac ??= new AudioContext();
    if (ac.state === "suspended") void ac.resume();
    return ac;
  } catch {
    return null;
  }
}

/** Starts audio on the first interaction (call once at startup). */
export function unlockAudio(): void {
  const go = () => {
    ctx();
    window.removeEventListener("pointerdown", go, true);
    window.removeEventListener("keydown", go, true);
  };
  window.addEventListener("pointerdown", go, true);
  window.addEventListener("keydown", go, true);
}

/** One note: a sine (or other wave) with a quick attack and an exponential fade. */
function note(a: AudioContext, out: AudioNode, at: number, freq: number, dur: number, gain: number, type: OscillatorType = "sine", partials: [number, number][] = []): void {
  const g = a.createGain();
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(gain, at + 0.008);
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  g.connect(out);
  for (const [mult, level] of [[1, 1] as [number, number], ...partials]) {
    const o = a.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(freq * mult, at);
    const pg = a.createGain();
    pg.gain.value = level;
    o.connect(pg).connect(g);
    o.start(at);
    o.stop(at + dur + 0.05);
  }
}

/** Plays a sound by id (volume 0..1). Unknown ids and "none" are silent. */
export function playSound(id: string, volume = 0.6): void {
  if (id === "none") return;
  const a = ctx();
  if (!a) return;
  const out = a.createGain();
  out.gain.value = Math.max(0, Math.min(1, volume));
  out.connect(a.destination);
  const t = a.currentTime + 0.01;
  switch (id) {
    case "chime":
      note(a, out, t, 1046.5, 0.5, 0.35, "sine", [[2.76, 0.25]]);
      note(a, out, t + 0.12, 1568, 0.7, 0.3, "sine", [[2.76, 0.2]]);
      break;
    case "bell":
      note(a, out, t, 880, 1.4, 0.4, "sine", [
        [2.0, 0.5],
        [3.01, 0.25],
        [4.2, 0.12],
      ]);
      break;
    case "pluck":
      note(a, out, t, 659.3, 0.25, 0.45, "triangle", [[2, 0.3]]);
      break;
    case "ping":
      note(a, out, t, 1760, 0.18, 0.3, "sine");
      break;
    case "rise":
      note(a, out, t, 523.3, 0.18, 0.3, "triangle");
      note(a, out, t + 0.1, 659.3, 0.18, 0.3, "triangle");
      note(a, out, t + 0.2, 784, 0.35, 0.3, "triangle");
      break;
    case "alarm":
      for (let k = 0; k < 3; k++) note(a, out, t + k * 0.22, 988, 0.15, 0.3, "square");
      break;
  }
}
