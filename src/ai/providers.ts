/**
 * The AI panel's providers: each turns the conversation into its API's request and reads its
 * streamed reply back into the same shape. The Rust core sends the request with the user's key.
 *
 * - Claude: Anthropic Messages API (tool_use / tool_result blocks).
 * - Gemini: generateContent (functionCall / functionResponse parts; the model's parts are kept
 *   as sent, because Gemini needs its thought signatures back).
 * - OpenAI: Chat Completions (tool_calls / tool messages).
 */
import type { Content } from "../mcp/tools";
import { TOOL_DEFS } from "../mcp/tools";

export type ProviderId = "anthropic" | "gemini" | "openai";

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  /** What the AI is called in toasts and the activity log. */
  agent: string;
  keyUrl: string;
  keyHint: string;
  /** Picks a sensible default from the provider's model list. */
  pickModel(models: { id: string; created?: number | null }[]): string | undefined;
  fallbackModel: string;
}

/** Version numbers in a model id, for "newest first" ("gemini-3.6-flash" → [3, 6]). */
function versionOf(id: string): number[] {
  return (id.match(/\d+(\.\d+)*/)?.[0] ?? "0").split(".").map(Number);
}
const newer = (a: string, b: string) => {
  const x = versionOf(a);
  const y = versionOf(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
  return a.length - b.length;
};

export const PROVIDERS: ProviderInfo[] = [
  {
    id: "anthropic",
    name: "Claude",
    agent: "Claude",
    keyUrl: "console.anthropic.com → API Keys",
    keyHint: "Pay as you go: add a little credit in the Anthropic Console.",
    // The list comes newest first.
    pickModel: (ms) => ms.find((m) => /sonnet/.test(m.id))?.id ?? ms.find((m) => /opus/.test(m.id))?.id ?? ms[0]?.id,
    fallbackModel: "claude-sonnet-5-5",
  },
  {
    id: "gemini",
    name: "Gemini",
    agent: "Gemini",
    keyUrl: "aistudio.google.com → Get API key",
    keyHint: "Has a free tier. On the free tier Google may use your prompts to improve its products.",
    pickModel: (ms) => {
      const ok = ms.map((m) => m.id).filter((id) => /^gemini-/.test(id) && !/(tts|image|live|audio|embed|transcribe|robotics|computer|lite|preview|exp)/.test(id));
      return ok.filter((id) => /flash/.test(id)).sort(newer)[0] ?? ok.sort(newer)[0];
    },
    fallbackModel: "gemini-flash-latest",
  },
  {
    id: "openai",
    name: "ChatGPT (OpenAI)",
    agent: "ChatGPT",
    keyUrl: "platform.openai.com → API keys",
    keyHint: "Pay as you go (separate from a ChatGPT subscription).",
    pickModel: (ms) => {
      const ok = ms.filter((m) => /^gpt-\d/.test(m.id) && !/(audio|realtime|tts|transcribe|image|search|codex|instruct|chat-latest|-pro|nano|oss|\d{4}-\d{2}-\d{2})/.test(m.id));
      return ok.sort((a, b) => (b.created ?? 0) - (a.created ?? 0) || newer(a.id, b.id))[0]?.id;
    },
    fallbackModel: "gpt-5.5",
  },
];

export const providerInfo = (id: ProviderId): ProviderInfo => PROVIDERS.find((p) => p.id === id)!;

type ListedModel = { id: string; name: string; created?: number | null };

/**
 * Gemini models the API lists that the panel leaves out (from Google's models and deprecations
 * pages, Nov 2026): ones that only forward to another model, and previews past their shutdown date.
 */
const GEMINI_HIDDEN = new Set(["gemini-3.7-flash", "gemini-3.5-flash", "gemini-3-pro-preview", "gemini-3.1-flash-lite-preview", "gemini-pro-latest"]);

/**
 * Gemini's list includes models a new key can't use. Kept: Gemini 3 and newer chat models.
 * Left out:
 * - 2.5 and older: Google limits 2.5 to accounts that used it before, and older ones are shut down.
 * - Image, audio, live, speech, transcription, embedding, video and robotics models.
 * - Previews, except the newest Pro preview (the only Pro; previews usually need billing).
 * - Experimental and pinned "-001" copies, and the "latest" aliases except Flash and Flash-Lite.
 */
export function geminiModels(ms: ListedModel[]): ListedModel[] {
  const ok = ms.filter(({ id }) => {
    if (!/^gemini-/.test(id) || GEMINI_HIDDEN.has(id)) return false;
    if (/(tts|live|image|banana|transcribe|embed|robotics|omni|computer|audio|translate|native|veo|lyria)/.test(id)) return false;
    if (/-exp\b|-exp-/.test(id) || /-\d{3}$/.test(id)) return false;
    if (/latest$/.test(id)) return /^gemini-flash(-lite)?-latest$/.test(id);
    const major = Number(/^gemini-(\d+)/.exec(id)?.[1]);
    if (!(major >= 3)) return false;
    if (/preview/.test(id) && !/pro/.test(id)) return false;
    return true;
  });
  // Only the newest Pro preview.
  const pros = ok.filter((m) => /pro.*preview/.test(m.id)).sort((a, b) => newer(a.id, b.id));
  const out = ok.filter((m) => !/pro.*preview/.test(m.id) || m === pros[0]);
  return out
    .map((m) => (/preview/.test(m.id) ? { ...m, name: `${m.name} (preview, may need billing)` } : m))
    .sort((a, b) => Number(/latest$/.test(a.id)) - Number(/latest$/.test(b.id)) || newer(a.id, b.id));
}

/** Which models fit the panel (chat models; not image, audio or embedding ones). */
export function usableModels(p: ProviderId, ms: ListedModel[]): ListedModel[] {
  if (p === "gemini") return geminiModels(ms);
  if (p === "openai") return ms.filter((m) => /^(gpt-\d|o\d)/.test(m.id) && !/(audio|realtime|tts|transcribe|image|search|instruct)/.test(m.id));
  return ms;
}

// ---------------------------------------------------------------- conversation

export type Part = { type: "text"; text: string } | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> };

/** A file or long paste sent with a message. */
export interface Attachment {
  name: string;
  text: string;
}

export interface UserMsg {
  role: "user";
  attachments?: Attachment[];
  text: string;
  /** Hidden context sent with the message (the current chart), not shown. */
  context?: string;
}

export interface AssistantMsg {
  role: "assistant";
  parts: Part[];
  provider: ProviderId;
  model: string;
  /** Gemini: the model's parts exactly as sent (thought signatures). */
  raw?: unknown[];
  usage?: { input: number; output: number };
  stop?: string;
}

export interface ToolResultItem {
  id: string;
  name: string;
  content: Content[];
  isError: boolean;
  ms?: number;
}

export interface ToolMsg {
  role: "tool";
  results: ToolResultItem[];
}

export type Msg = UserMsg | AssistantMsg | ToolMsg;

/** Only the newest pictures are sent again: older ones become a short note (they cost tokens). */
const KEEP_IMAGES = 2;

function imageBudget(msgs: Msg[]): Set<Content> {
  const keep = new Set<Content>();
  for (let i = msgs.length - 1; i >= 0 && keep.size < KEEP_IMAGES; i--) {
    const m = msgs[i];
    if (m.role !== "tool") continue;
    for (const r of m.results) for (const c of r.content) if (c.type === "image" && keep.size < KEEP_IMAGES) keep.add(c);
  }
  return keep;
}

const textOf = (content: Content[], keep: Set<Content>) =>
  content
    .map((c) => (c.type === "text" ? c.text : keep.has(c) ? "" : "[an earlier chart picture, no longer attached]"))
    .filter(Boolean)
    .join("\n");

const userText = (m: UserMsg) => {
  let t = m.text;
  for (const a of m.attachments ?? []) t += `\n\n<file name="${a.name.replace(/"/g, "'")}">\n${a.text}\n</file>`;
  return m.context ? `${t}\n\n<context>${m.context}</context>` : t;
};

// ---------------------------------------------------------------- requests

/** Room for a reply: enough for a long script in one tool call. Lowered for models that allow less. */
export const MAX_OUTPUT = 32000;
export const SMALL_OUTPUT = 8192;

export function buildRequest(p: ProviderId, msgs: Msg[], system: string, model = "", maxOut = MAX_OUTPUT): Record<string, unknown> {
  if (p === "anthropic") return anthropicRequest(msgs, system, maxOut);
  if (p === "gemini") return geminiRequest(msgs, system, model, maxOut);
  return openaiRequest(msgs, system);
}

function anthropicRequest(msgs: Msg[], system: string, maxOut: number): Record<string, unknown> {
  const keep = imageBudget(msgs);
  type Block = Record<string, unknown>;
  const out: { role: "user" | "assistant"; content: Block[] }[] = [];
  const push = (role: "user" | "assistant", blocks: Block[]) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of msgs) {
    if (m.role === "user") push("user", [{ type: "text", text: userText(m) }]);
    else if (m.role === "assistant")
      push(
        "assistant",
        m.parts.flatMap((x): Block[] => (x.type === "text" ? (x.text.trim() ? [{ type: "text", text: x.text }] : []) : [{ type: "tool_use", id: x.id, name: x.name, input: x.args }])),
      );
    else
      push(
        "user",
        m.results.map((r) => ({
          type: "tool_result",
          tool_use_id: r.id,
          is_error: r.isError,
          content: r.content.map((c) => (c.type === "text" ? { type: "text", text: c.text } : keep.has(c) ? { type: "image", source: { type: "base64", media_type: c.mimeType, data: c.data } } : { type: "text", text: "[an earlier chart picture, no longer attached]" })),
        })),
      );
  }
  // Cache the conversation so far too: a tool loop resends it every step.
  const lastMsg = out[out.length - 1];
  if (lastMsg?.content.length) lastMsg.content[lastMsg.content.length - 1] = { ...lastMsg.content[lastMsg.content.length - 1], cache_control: { type: "ephemeral" } };
  const tools = TOOL_DEFS.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
  // Cache the long, unchanging start of every request (instructions and tools).
  (tools[tools.length - 1] as Record<string, unknown>).cache_control = { type: "ephemeral" };
  return { max_tokens: maxOut, system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }], tools, messages: out };
}

/**
 * Gemini wants each function call back with the thought signature it came with. Calls from
 * another provider or another Gemini model (after switching mid-chat) have none that fits:
 * Google's documented placeholder lets them through.
 */
const NO_SIGNATURE = "skip_thought_signature_validator";

function geminiRequest(msgs: Msg[], system: string, model: string, maxOut: number): Record<string, unknown> {
  const keep = imageBudget(msgs);
  type GPart = Record<string, unknown>;
  const contents: { role: "user" | "model"; parts: GPart[] }[] = [];
  const push = (role: "user" | "model", parts: GPart[]) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  for (const m of msgs) {
    if (m.role === "user") push("user", [{ text: userText(m) }]);
    else if (m.role === "assistant") {
      if (m.provider === "gemini" && m.raw?.length && (!model || m.model === model)) push("model", m.raw as GPart[]);
      else push("model", m.parts.flatMap((x): GPart[] => (x.type === "text" ? (x.text.trim() ? [{ text: x.text }] : []) : [{ functionCall: { name: x.name, args: x.args }, thoughtSignature: NO_SIGNATURE }])));
    } else {
      const parts: GPart[] = m.results.map((r) => {
        const fr: Record<string, unknown> = { name: r.name, response: r.isError ? { error: textOf(r.content, keep) } : { result: textOf(r.content, keep) } };
        if (!r.id.startsWith("gem-")) fr.id = r.id;
        return { functionResponse: fr };
      });
      for (const r of m.results) for (const c of r.content) if (c.type === "image" && keep.has(c)) parts.push({ inlineData: { mimeType: c.mimeType, data: c.data } });
      push("user", parts);
    }
  }
  return {
    systemInstruction: { parts: [{ text: system }] },
    contents,
    tools: [{ functionDeclarations: TOOL_DEFS.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.inputSchema })) }],
    generationConfig: { maxOutputTokens: maxOut },
  };
}

function openaiRequest(msgs: Msg[], system: string): Record<string, unknown> {
  const keep = imageBudget(msgs);
  const out: Record<string, unknown>[] = [{ role: "system", content: system }];
  for (const m of msgs) {
    if (m.role === "user") out.push({ role: "user", content: userText(m) });
    else if (m.role === "assistant") {
      const text = m.parts.filter((x) => x.type === "text").map((x) => (x as { text: string }).text).join("");
      const calls = m.parts.filter((x): x is Extract<Part, { type: "tool_call" }> => x.type === "tool_call");
      const o: Record<string, unknown> = { role: "assistant", content: text || null };
      if (calls.length) o.tool_calls = calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }));
      out.push(o);
    } else {
      const images: Record<string, unknown>[] = [];
      for (const r of m.results) {
        out.push({ role: "tool", tool_call_id: r.id, content: (r.isError ? "Error: " : "") + textOf(r.content, keep) || "(no output)" });
        for (const c of r.content) if (c.type === "image" && keep.has(c)) images.push({ type: "image_url", image_url: { url: `data:${c.mimeType};base64,${c.data}` } });
      }
      // Tool messages carry text only: pictures follow as a user message.
      if (images.length) out.push({ role: "user", content: [{ type: "text", text: "The chart picture from the tool call above:" }, ...images] });
    }
  }
  return { messages: out, tools: TOOL_DEFS.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } })), stream_options: { include_usage: true } };
}

// ---------------------------------------------------------------- streamed replies

/** Reads one streamed reply. `feed` takes the reply's lines as they come. */
export interface ReplyReader {
  feed(line: string): void;
  /** The reply so far (text grows while streaming). */
  readonly msg: AssistantMsg;
  /** An error the provider reported inside the stream. */
  readonly error: string | null;
}

export function replyReader(p: ProviderId, model: string): ReplyReader {
  if (p === "anthropic") return new AnthropicReader(model);
  if (p === "gemini") return new GeminiReader(model);
  return new OpenAIReader(model);
}

function dataOf(line: string): unknown {
  if (!line.startsWith("data:")) return undefined;
  const d = line.slice(5).trim();
  if (!d || d === "[DONE]") return undefined;
  try {
    return JSON.parse(d);
  } catch {
    return undefined;
  }
}

function parseArgs(s: string): Record<string, unknown> {
  if (!s.trim()) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return { _unparsed: s };
  }
}

type AnyObj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

class AnthropicReader implements ReplyReader {
  readonly msg: AssistantMsg;
  error: string | null = null;
  private readonly json = new Map<number, string>();
  private readonly at = new Map<number, number>();

  constructor(model: string) {
    this.msg = { role: "assistant", parts: [], provider: "anthropic", model, usage: { input: 0, output: 0 } };
  }

  feed(line: string): void {
    const e = dataOf(line) as AnyObj | undefined;
    if (!e) return;
    const u = this.msg.usage!;
    switch (e.type) {
      case "message_start": {
        const us = e.message?.usage ?? {};
        u.input = (us.input_tokens ?? 0) + (us.cache_read_input_tokens ?? 0) + (us.cache_creation_input_tokens ?? 0);
        break;
      }
      case "content_block_start": {
        const b = e.content_block ?? {};
        if (b.type === "text") {
          this.at.set(e.index, this.msg.parts.length);
          this.msg.parts.push({ type: "text", text: b.text ?? "" });
        } else if (b.type === "tool_use") {
          this.at.set(e.index, this.msg.parts.length);
          this.json.set(e.index, "");
          this.msg.parts.push({ type: "tool_call", id: b.id, name: b.name, args: {} });
        }
        break;
      }
      case "content_block_delta": {
        const k = this.at.get(e.index);
        if (k === undefined) break;
        const part = this.msg.parts[k];
        if (e.delta?.type === "text_delta" && part.type === "text") part.text += e.delta.text ?? "";
        else if (e.delta?.type === "input_json_delta") this.json.set(e.index, (this.json.get(e.index) ?? "") + (e.delta.partial_json ?? ""));
        break;
      }
      case "content_block_stop": {
        const k = this.at.get(e.index);
        const part = k === undefined ? undefined : this.msg.parts[k];
        if (part?.type === "tool_call") part.args = parseArgs(this.json.get(e.index) ?? "");
        break;
      }
      case "message_delta":
        if (e.delta?.stop_reason) this.msg.stop = e.delta.stop_reason;
        if (e.usage?.output_tokens !== undefined) u.output = e.usage.output_tokens;
        break;
      case "error":
        this.error = e.error?.message ?? "The provider reported an error.";
        break;
    }
  }
}

class GeminiReader implements ReplyReader {
  readonly msg: AssistantMsg;
  error: string | null = null;
  private calls = 0;

  constructor(model: string) {
    this.msg = { role: "assistant", parts: [], provider: "gemini", model, raw: [], usage: { input: 0, output: 0 } };
  }

  feed(line: string): void {
    const e = dataOf(line) as AnyObj | undefined;
    if (!e) return;
    if (e.error) {
      this.error = e.error.message ?? "The provider reported an error.";
      return;
    }
    const c = e.candidates?.[0];
    for (const p of (c?.content?.parts ?? []) as AnyObj[]) {
      this.msg.raw!.push(p);
      if (p.thought) continue;
      if (typeof p.text === "string") {
        const last = this.msg.parts[this.msg.parts.length - 1];
        if (last?.type === "text") last.text += p.text;
        else this.msg.parts.push({ type: "text", text: p.text });
      } else if (p.functionCall) {
        this.msg.parts.push({ type: "tool_call", id: p.functionCall.id ?? `gem-${++this.calls}`, name: p.functionCall.name, args: p.functionCall.args ?? {} });
      }
    }
    if (c?.finishReason) this.msg.stop = c.finishReason;
    const um = e.usageMetadata;
    if (um) this.msg.usage = { input: um.promptTokenCount ?? 0, output: (um.candidatesTokenCount ?? 0) + (um.thoughtsTokenCount ?? 0) };
    if (c?.finishReason && !["STOP", "MAX_TOKENS"].includes(c.finishReason) && !this.msg.parts.length) this.error = `Gemini stopped: ${c.finishReason}`;
  }
}

class OpenAIReader implements ReplyReader {
  readonly msg: AssistantMsg;
  error: string | null = null;
  private readonly calls = new Map<number, { part: Extract<Part, { type: "tool_call" }>; json: string }>();

  constructor(model: string) {
    this.msg = { role: "assistant", parts: [], provider: "openai", model, usage: { input: 0, output: 0 } };
  }

  feed(line: string): void {
    const e = dataOf(line) as AnyObj | undefined;
    if (!e) return;
    if (e.error) {
      this.error = e.error.message ?? "The provider reported an error.";
      return;
    }
    if (e.usage) this.msg.usage = { input: e.usage.prompt_tokens ?? 0, output: e.usage.completion_tokens ?? 0 };
    const ch = e.choices?.[0];
    if (!ch) return;
    const d = ch.delta ?? {};
    if (typeof d.content === "string" && d.content) {
      const last = this.msg.parts[this.msg.parts.length - 1];
      if (last?.type === "text") last.text += d.content;
      else this.msg.parts.push({ type: "text", text: d.content });
    }
    for (const tc of (d.tool_calls ?? []) as AnyObj[]) {
      let c = this.calls.get(tc.index);
      if (!c) {
        c = { part: { type: "tool_call", id: tc.id ?? `call-${tc.index}`, name: tc.function?.name ?? "", args: {} }, json: "" };
        this.calls.set(tc.index, c);
        this.msg.parts.push(c.part);
      }
      if (tc.id) c.part.id = tc.id;
      if (tc.function?.name) c.part.name = tc.function.name;
      if (tc.function?.arguments) {
        c.json += tc.function.arguments;
        c.part.args = parseArgs(c.json);
      }
    }
    if (ch.finish_reason) this.msg.stop = ch.finish_reason;
  }
}
