/**
 * How the AI panel reaches providers. In the desktop app the Rust core sends requests with the
 * user's keys and streams the reply lines back ("ai-event"). Tests replace it with a fake.
 */
import { inTauri } from "../ui/saveFile";
import type { ProviderId } from "./providers";

export interface KeyInfo {
  provider: ProviderId;
  key: string | null;
}

export interface ModelInfo {
  id: string;
  name: string;
  created?: number | null;
}

export interface StreamHandlers {
  lines(lines: string[]): void;
  done(): void;
  error(message: string): void;
}

export interface Transport {
  keys(): Promise<KeyInfo[]>;
  setKey(provider: ProviderId, key: string | null): Promise<void>;
  models(provider: ProviderId): Promise<ModelInfo[]>;
  /** Starts a streamed request; returns a function that stops it. */
  stream(provider: ProviderId, model: string, body: unknown, h: StreamHandlers): Promise<() => void>;
}

interface AiEvent {
  id: number;
  lines?: string[];
  done?: boolean;
  error?: string;
}

class TauriTransport implements Transport {
  /** Request ids: random start, so two windows' requests never share one in the core. */
  private seq = Math.floor(Math.random() * 2 ** 40);
  private readonly open = new Map<number, StreamHandlers>();
  private listening: Promise<void> | null = null;

  private listen(): Promise<void> {
    return (this.listening ??= (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      await listen<AiEvent>("ai-event", (e) => {
        const p = e.payload;
        const h = this.open.get(p.id);
        if (!h) return;
        if (p.lines) h.lines(p.lines);
        if (p.error !== undefined) {
          this.open.delete(p.id);
          h.error(p.error);
        } else if (p.done) {
          this.open.delete(p.id);
          h.done();
        }
      });
    })());
  }

  private async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<T>(cmd, args);
  }

  keys(): Promise<KeyInfo[]> {
    return this.invoke<KeyInfo[]>("ai_keys");
  }

  setKey(provider: ProviderId, key: string | null): Promise<void> {
    return this.invoke("ai_set_key", { provider, key });
  }

  models(provider: ProviderId): Promise<ModelInfo[]> {
    return this.invoke<ModelInfo[]>("ai_models", { provider });
  }

  async stream(provider: ProviderId, model: string, body: unknown, h: StreamHandlers): Promise<() => void> {
    await this.listen();
    const id = ++this.seq;
    this.open.set(id, h);
    try {
      await this.invoke("ai_stream", { id, provider, model, body });
    } catch (e) {
      this.open.delete(id);
      throw e instanceof Error ? e : new Error(String(e));
    }
    return () => {
      if (!this.open.delete(id)) return;
      void this.invoke("ai_cancel", { id });
    };
  }
}

/** Outside the desktop app: no keys, nothing to send to. */
class NoTransport implements Transport {
  async keys(): Promise<KeyInfo[]> {
    return [];
  }
  async setKey(): Promise<void> {
    throw new Error("API keys are kept by the desktop app.");
  }
  async models(): Promise<ModelInfo[]> {
    return [];
  }
  async stream(): Promise<() => void> {
    throw new Error("The AI panel works in the desktop app.");
  }
}

export const defaultTransport = (): Transport => (inTauri() ? new TauriTransport() : new NoTransport());
