/**
 * Saves a file the user names: a Save dialog in the desktop app (the Rust core
 * writes the file), a download in a browser. Returns where it went, or null
 * when cancelled.
 */
export const inTauri = (): boolean => "__TAURI_INTERNALS__" in window;

export async function saveFile(name: string, data: Blob | string, kind: string, ext: string): Promise<string | null> {
  const blob = typeof data === "string" ? new Blob([data], { type: ext === "json" ? "application/json" : "text/plain" }) : data;
  if (inTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    try {
      return await invoke<string | null>("save_file", bytes, { headers: { "x-name": encodeURIComponent(name), "x-kind": encodeURIComponent(kind), "x-ext": ext } });
    } catch (e) {
      alert(`Couldn't save the file:\n${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return name;
}
