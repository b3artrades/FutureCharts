/**
 * A picture of the user's choice (an animated GIF, say) shown instead of the
 * spinner while a chart loads. The file is kept in IndexedDB (GIFs can be a
 * few MB, too big for localStorage); its display size is a normal setting.
 */

const DB = "b3ar-charts";
const STORE = "files";
const KEY = "loading-image";
const SIZE_KEY = "b3ar-charts:loading-image-size";

/** Largest file accepted. */
export const LOADING_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const LOADING_IMAGE_SIZES: { label: string; px: number }[] = [
  { label: "Small", px: 48 },
  { label: "Medium", px: 96 },
  { label: "Large", px: 160 },
  { label: "Extra large", px: 240 },
];
const ACCEPTED = ["image/gif", "image/png", "image/apng", "image/webp", "image/jpeg", "image/avif"];
export const LOADING_IMAGE_ACCEPT = ACCEPTED.join(",");

let url: string | null = null;
let name = "";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = f(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result as T);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

function use(file: Blob | null, fileName = ""): void {
  if (url) URL.revokeObjectURL(url);
  url = file ? URL.createObjectURL(file) : null;
  name = file ? fileName : "";
}

/** Loads the saved picture (call once at startup; charts show the spinner until it's ready). */
export async function initLoadingImage(): Promise<void> {
  try {
    const rec = await run<{ blob: Blob; name: string } | undefined>("readonly", (s) => s.get(KEY));
    if (rec?.blob) use(rec.blob, rec.name);
  } catch (e) {
    console.warn("loading picture:", e);
  }
}

/** The picture's URL, or null for the standard spinner. */
export function loadingImageUrl(): string | null {
  return url;
}

export function loadingImageName(): string {
  return name;
}

export function loadingImageSize(): number {
  const v = Number(localStorage.getItem(SIZE_KEY));
  return LOADING_IMAGE_SIZES.some((s) => s.px === v) ? v : 96;
}

export function setLoadingImageSize(px: number): void {
  try {
    localStorage.setItem(SIZE_KEY, String(px));
  } catch {
    /* ignore */
  }
}

/** Saves a new picture (null goes back to the spinner). Throws a readable message for a bad file. */
export async function setLoadingImage(file: File | null): Promise<void> {
  if (file) {
    if (file.type && !ACCEPTED.includes(file.type)) throw new Error("Pick a GIF, PNG, WebP, AVIF or JPEG picture.");
    if (file.size > LOADING_IMAGE_MAX_BYTES) throw new Error(`That file is ${(file.size / 1048576).toFixed(1)} MB; the limit is ${LOADING_IMAGE_MAX_BYTES / 1048576} MB.`);
    // Make sure it's a picture the app can show before keeping it.
    const test = URL.createObjectURL(file);
    try {
      await new Promise<void>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("That file isn't a picture the app can show."));
        img.src = test;
      });
    } finally {
      URL.revokeObjectURL(test);
    }
    await run("readwrite", (s) => s.put({ blob: file, name: file.name }, KEY));
  } else {
    await run("readwrite", (s) => s.delete(KEY));
  }
  use(file, file?.name ?? "");
}
