/**
 * Settings backup: every localStorage entry the app writes (keys starting
 * with "b3ar-charts:") in one JSON file, and importing such a file back.
 */
import { saveFile } from "./saveFile";
import { toast } from "./toast";

const PREFIX = "b3ar-charts:";
const FORMAT = "b3ar-charts-settings";

export interface BackupFile {
  format: typeof FORMAT;
  version: number;
  exported: string;
  data: Record<string, string>;
}

export function collectSettings(): BackupFile {
  const data: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(PREFIX)) data[k] = localStorage.getItem(k) ?? "";
  }
  return { format: FORMAT, version: 1, exported: new Date().toISOString(), data };
}

/** `flush` writes pending changes first (every window's tabs are saved on a timer). */
export async function exportSettings(flush: () => void | Promise<void>): Promise<void> {
  await flush();
  const file = collectSettings();
  const day = new Date().toISOString().slice(0, 10);
  const saved = await saveFile(`futurecharts-settings-${day}.json`, JSON.stringify(file, null, 1), "FutureCharts settings", "json");
  if (saved) toast(`Settings exported (${Object.keys(file.data).length} entries)`);
}

/** Checks a backup file; returns its entries or throws with a readable reason. */
export function parseBackup(text: string): Record<string, string> {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error("This isn't a settings file (not valid JSON).");
  }
  const f = v as Partial<BackupFile>;
  if (!f || f.format !== FORMAT || typeof f.data !== "object" || !f.data) throw new Error("This isn't a FutureCharts settings file.");
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(f.data)) if (k.startsWith(PREFIX) && typeof val === "string") out[k] = val;
  if (!Object.keys(out).length) throw new Error("The file has no settings in it.");
  return out;
}

/**
 * Replaces the saved settings with the file's and reloads. `beforeReload`
 * stops the app from saving its current state over the imported one.
 */
export async function importSettings(file: File, beforeReload: () => void, adapt: (data: Record<string, string>) => Record<string, string> = (d) => d): Promise<void> {
  let data: Record<string, string>;
  try {
    data = parseBackup(await file.text());
  } catch (e) {
    alert(e instanceof Error ? e.message : String(e));
    return;
  }
  const n = Object.keys(data).length;
  if (!confirm(`Import ${n} saved settings from "${file.name}"?\n\nYour current layouts, drawings and settings are replaced, and the app reloads.`)) return;
  beforeReload();
  data = adapt(data);
  const old: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(PREFIX)) old.push(k);
  }
  for (const k of old) localStorage.removeItem(k);
  for (const [k, v] of Object.entries(data)) localStorage.setItem(k, v);
  location.reload();
}
