import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// `npm run dev`            -> browser dev server (also used by `tauri dev`)
// `npm run build`          -> dist/ for the Tauri app bundle
// `npm run build:preview`  -> one self-contained HTML file (for sharing a preview)
export default defineConfig(({ mode }) => ({
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  plugins: mode === "preview" ? [viteSingleFile()] : [],
  build: {
    target: "es2022",
    outDir: mode === "preview" ? "dist-preview" : "dist",
    emptyOutDir: true,
  },
}));
