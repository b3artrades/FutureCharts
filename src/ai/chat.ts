/**
 * One AI panel conversation: sends it to the chosen provider, runs the tools the model asks for
 * (the same tools AI apps get over MCP), and repeats until the model answers in plain text.
 */
import INSTRUCTIONS from "../mcp/instructions.md?raw";
import type { ToolResult } from "../mcp/tools";
import { MAX_OUTPUT, SMALL_OUTPUT, buildRequest, providerInfo, replyReader, type AssistantMsg, type Attachment, type Msg, type Part, type ProviderId, type ToolMsg } from "./providers";
import type { Transport } from "./transport";

const BASE_KEY = "b3ar-charts:ai-chat";
let KEY = BASE_KEY;

/** Each chart window keeps its own chat (the first window keeps the one from before windows). */
export function setChatWindow(id: string): void {
  KEY = id === "main" ? BASE_KEY : `${BASE_KEY}:${id}`;
}
/** Model calls per message before it stops (each tool round is one). */
const MAX_STEPS = 30;
/** Stored tool output is cut to this (the model saw it whole at the time). */
const STORED_TOOL_TEXT = 6000;
const STORED_MAX = 1_500_000;
/** Waits before trying a busy provider again (seconds). */
const RETRY_WAITS = [3, 8, 15];

/**
 * Errors worth trying again: the provider is overloaded or rate-limiting for a moment, or the
 * connection dropped. Not: a wrong key, a bad request, or a daily quota that's used up.
 */
export function isRetryable(message: string): boolean {
  if (/per ?day|daily|billing|credit balance|insufficient_quota/i.test(message)) return false;
  return /HTTP (429|500|502|503|504|529)\b|overloaded|unavailable|high demand|too busy|try again later|RESOURCE_EXHAUSTED|connection broke|can't reach the provider|stopped sending/i.test(message);
}

/** "Please retry in 23.4s" in a provider's message, in seconds (up to a minute). */
function suggestedWait(message: string): number | null {
  const m = /retry in ([\d.]+) ?s/i.exec(message);
  const s = m ? Math.ceil(Number(m[1])) : NaN;
  return Number.isFinite(s) && s > 0 && s <= 60 ? s : null;
}

const IN_APP = `You are the assistant in FutureCharts' AI panel, a narrow side panel next to the user's charts.
- Keep replies short: a few sentences or a short list. Put scripts in code blocks only when the user asks to see them (save_script keeps them).
- Each user message ends with a <context> note on what's on screen. Use the tools for anything more.
- Describe what the data shows. Don't present guesses about where price will go as facts, and don't tell the user what to trade.
- When you change something (add or remove an indicator, save a script, switch a chart), say what you did in one line. The user can undo it from the toast.`;

export const systemPrompt = (): string => `${INSTRUCTIONS.trim()}\n\n${IN_APP}`;

export interface ChatHost {
  runTool(name: string, args: unknown, agent: string): Promise<ToolResult>;
  /** A line on what's on screen, sent with each message. */
  context(): string;
}

class Cancelled extends Error {}

export class AiChat {
  msgs: Msg[] = [];
  provider: ProviderId = "anthropic";
  model = "";
  busy = false;
  error: string | null = null;
  /** The reply being streamed. */
  streaming: AssistantMsg | null = null;
  /** The tool call running now. */
  running: string | null = null;
  /** Waiting to try a busy provider again: what to show, and when the wait ends. */
  waiting: { text: string; until: number } | null = null;
  private wake: (() => void) | null = null;
  /** Reply room per model: lowered to SMALL_OUTPUT for models that refuse MAX_OUTPUT. */
  private readonly outCap = new Map<string, number>();
  private stopStream: (() => void) | null = null;
  private rejectAsk: ((e: Error) => void) | null = null;
  private cancelled = false;
  private readonly listeners = new Set<() => void>();

  constructor(
    public transport: Transport,
    private readonly host: ChatHost,
  ) {
    this.load();
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  get totals(): { input: number; output: number } {
    let input = 0;
    let output = 0;
    for (const m of this.msgs) if (m.role === "assistant" && m.usage) (input += m.usage.input), (output += m.usage.output);
    return { input, output };
  }

  setModel(provider: ProviderId, model: string): void {
    this.provider = provider;
    this.model = model;
    this.save();
    this.emit();
  }

  async send(text: string, attachments: Attachment[] = []): Promise<void> {
    if (this.busy || (!text.trim() && !attachments.length)) return;
    this.closeDangling();
    this.msgs.push({ role: "user", text: text.trim(), context: this.host.context(), ...(attachments.length ? { attachments } : {}) });
    this.save();
    await this.loop();
  }

  /** Tries the last step again (after an error). */
  async retry(): Promise<void> {
    if (this.busy) return;
    await this.loop();
  }

  cancel(): void {
    if (!this.busy) return;
    this.cancelled = true;
    this.stopStream?.();
    this.rejectAsk?.(new Cancelled());
    this.wake?.();
  }

  clear(): void {
    if (this.busy) this.cancel();
    this.msgs = [];
    this.error = null;
    this.save();
    this.emit();
  }

  /** A tool call that never got a result (stopped, or the app closed): give it one. */
  private closeDangling(): void {
    const last = this.msgs[this.msgs.length - 1];
    if (last?.role !== "assistant") return;
    const calls = last.parts.filter((p): p is Extract<Part, { type: "tool_call" }> => p.type === "tool_call");
    if (!calls.length) return;
    this.msgs.push({ role: "tool", results: calls.map((c) => ({ id: c.id, name: c.name, content: [{ type: "text", text: "Not run: the user stopped it." }], isError: true })) });
  }

  private async loop(): Promise<void> {
    this.busy = true;
    this.error = null;
    this.cancelled = false;
    this.emit();
    const agent = providerInfo(this.provider).agent;
    try {
      let step = 0;
      for (; step < MAX_STEPS; step++) {
        this.closeDangling();
        const reply = await this.askWithRetry();
        this.msgs.push(reply);
        this.streaming = null;
        this.save();
        this.emit();
        const calls = reply.parts.filter((p): p is Extract<Part, { type: "tool_call" }> => p.type === "tool_call");
        if (!calls.length) break;
        const tm: ToolMsg = { role: "tool", results: [] };
        this.msgs.push(tm);
        for (const c of calls) {
          if (this.cancelled) {
            tm.results.push({ id: c.id, name: c.name, content: [{ type: "text", text: "Not run: the user stopped it." }], isError: true });
            continue;
          }
          this.running = c.id;
          this.emit();
          const t0 = performance.now();
          const r = await this.host.runTool(c.name, c.args, agent);
          tm.results.push({ id: c.id, name: c.name, content: r.content, isError: !!r.isError, ms: performance.now() - t0 });
          this.running = null;
          this.emit();
        }
        this.save();
        if (this.cancelled) break;
      }
      if (step >= MAX_STEPS) this.error = `Stopped after ${MAX_STEPS} steps. Send a message to let it continue.`;
    } catch (e) {
      if (!(e instanceof Cancelled)) this.error = e instanceof Error ? e.message : String(e);
    } finally {
      this.waiting = null;
      this.busy = false;
      this.streaming = null;
      this.running = null;
      this.stopStream = null;
      this.rejectAsk = null;
      this.save();
      this.emit();
    }
  }

  /** A model call, tried again a few times while the provider is busy. */
  private async askWithRetry(): Promise<AssistantMsg> {
    const name = providerInfo(this.provider).agent;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.ask();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Some models allow shorter replies: ask again with less room (once).
        const key = `${this.provider}|${this.model}`;
        if (!(e instanceof Cancelled) && /HTTP 400/.test(msg) && /max_tokens|maxOutputTokens|max_output_tokens|output tokens/i.test(msg) && (this.outCap.get(key) ?? MAX_OUTPUT) > SMALL_OUTPUT) {
          this.outCap.set(key, SMALL_OUTPUT);
          attempt--;
          continue;
        }
        if (e instanceof Cancelled || this.cancelled || !isRetryable(msg)) throw e;
        if (attempt >= RETRY_WAITS.length) throw new Error(`${name} is still busy after ${attempt + 1} tries. Try again in a minute, or switch to another model.\n\n${msg}`);
        this.streaming = null;
        const secs = suggestedWait(msg) ?? RETRY_WAITS[attempt];
        await this.pause(secs, /HTTP 429|RESOURCE_EXHAUSTED|rate/i.test(msg) ? `${name} is rate-limiting requests` : `${name} is busy`);
        if (this.cancelled) throw new Cancelled();
      }
    }
  }

  /** Waits `secs`, counting down in the panel; Stop ends it early. */
  private pause(secs: number, why: string): Promise<void> {
    const until = Date.now() + secs * 1000;
    return new Promise((resolve) => {
      const tick = () => {
        const left = Math.ceil((until - Date.now()) / 1000);
        if (left <= 0 || this.cancelled) return done();
        this.waiting = { text: `${why}, trying again in ${left} s…`, until };
        this.emit();
      };
      const timer = setInterval(tick, 250);
      const done = () => {
        clearInterval(timer);
        this.wake = null;
        this.waiting = null;
        this.emit();
        resolve();
      };
      this.wake = done;
      tick();
    });
  }

  /** One model call, streamed. Stopping keeps the text so far (without tool calls). */
  private ask(): Promise<AssistantMsg> {
    const reader = replyReader(this.provider, this.model);
    this.streaming = reader.msg;
    const body = buildRequest(this.provider, this.msgs, systemPrompt(), this.model, this.outCap.get(`${this.provider}|${this.model}`) ?? MAX_OUTPUT);
    let raf = 0;
    const repaint = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        this.emit();
      });
    };
    return new Promise<AssistantMsg>((resolve, reject) => {
      this.rejectAsk = (e) => {
        const text = reader.msg.parts.filter((p) => p.type === "text");
        if (text.length) this.msgs.push({ ...reader.msg, parts: text, raw: undefined, stop: "stopped" });
        reject(e);
      };
      this.transport
        .stream(this.provider, this.model, body, {
          lines: (ls) => {
            for (const l of ls) reader.feed(l);
            repaint();
          },
          done: () => (reader.error ? reject(new Error(reader.error)) : resolve(reader.msg)),
          error: (m) => reject(new Error(m)),
        })
        .then((stop) => {
          this.stopStream = stop;
          if (this.cancelled) stop();
        }, reject);
    });
  }

  // ---------------------------------------------------------------- storage

  private save(): void {
    try {
      // Pictures aren't kept, and long tool output is shortened.
      const msgs = this.msgs.map((m) =>
        m.role === "tool"
          ? { ...m, results: m.results.map((r) => ({ ...r, content: r.content.map((c) => (c.type === "image" ? { type: "text" as const, text: "[a chart picture]" } : c.text.length > STORED_TOOL_TEXT ? { ...c, text: `${c.text.slice(0, STORED_TOOL_TEXT)}\n[shortened]` } : c)) })) }
          : m,
      );
      let s = JSON.stringify({ provider: this.provider, model: this.model, msgs });
      while (s.length > STORED_MAX && msgs.length > 2) {
        msgs.splice(0, 2);
        s = JSON.stringify({ provider: this.provider, model: this.model, msgs });
      }
      localStorage.setItem(KEY, s);
    } catch {
      /* storage full: the chat still works */
    }
  }

  private load(): void {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as { provider?: ProviderId; model?: string; msgs?: Msg[] } | null;
      if (!v) return;
      if (v.provider) this.provider = v.provider;
      if (v.model) this.model = v.model;
      if (Array.isArray(v.msgs)) this.msgs = v.msgs;
    } catch {
      /* start fresh */
    }
  }
}
