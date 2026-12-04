/**
 * Loads the Monaco editor (the editor inside VS Code) for Chartscript, set up for TypeScript
 * with the Chartscript API declarations, so autocomplete, hover docs and type errors work.
 * Imported lazily: none of it loads until the editor is first opened.
 */
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import TsWorker from "monaco-editor/languages/features/typescript/ts.worker?worker";
import API from "./api/chartscript.d.ts?raw";

export type Monaco = typeof import("monaco-editor");

let loading: Promise<Monaco> | null = null;

export function loadMonaco(): Promise<Monaco> {
  return (loading ??= (async () => {
    (self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = {
      getWorker: (_id: string, label: string) => (label === "typescript" || label === "javascript" ? new TsWorker() : new EditorWorker()),
    };
    const monaco = await import("monaco-editor");
    const ts = monaco.typescript;
    const d = ts.typescriptDefaults;
    d.setCompilerOptions({
      target: ts.ScriptTarget.ES2020,
      // No DOM: `open`, `close`, `name`... are the script's own globals.
      lib: ["es2022"],
      strict: true,
      noImplicitAny: false,
      allowNonTsExtensions: true,
    });
    d.addExtraLib(API, "file:///chartscript.d.ts");
    return monaco;
  })());
}

/** The API declarations (also the reference shown to the user and, later, to Claude). */
export const API_REFERENCE = API;
