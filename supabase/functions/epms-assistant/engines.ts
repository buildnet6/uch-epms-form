// AI engines for the EPMS assistant.
//
// The dashboard speaks one format (Anthropic Messages: text, image, document, tool_use, tool_result blocks, streamed as
// server-sent events). Gemini (Google's free tier) is the everyday engine; Claude is the backup when Gemini is down,
// over its free limit or not set up. Whatever engine answers, the dashboard receives the same event stream.
//
// Secrets (Supabase -> Edge Functions -> Secrets): GEMINI_API_KEY (free, from Google AI Studio), optional GEMINI_MODEL
// to pin a model, ANTHROPIC_API_KEY for the backup. None of them ever reaches the browser.

const GEMINI_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
const GEMINI_PIN = (Deno.env.get("GEMINI_MODEL") ?? "").trim();
const ANTHROPIC_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const G = "https://generativelanguage.googleapis.com/v1beta";
export const CLAUDE_MODELS = ["claude-opus-5-5", "claude-sonnet-5", "claude-haiku-4-5-20251001"];
const CLAUDE_BACKUP = "claude-sonnet-5";

export const hasGemini = () => !!GEMINI_KEY;
export const hasClaude = () => !!ANTHROPIC_KEY;

// ---------- which Gemini model ----------
// The newest stable "Flash" model this key can use (Flash models are on the free tier); a pinned GEMINI_MODEL wins.
let MODEL: string | null = null, MODEL_AT = 0;
function ver(name: string) { const m = name.match(/gemini-(\d+)(?:\.(\d+))?/); return m ? Number(m[1]) * 100 + Number(m[2] ?? 0) : 0; }
export async function geminiModel(): Promise<string> {
  if (GEMINI_PIN) return GEMINI_PIN.replace(/^models\//, "");
  if (MODEL && Date.now() - MODEL_AT < 6 * 3600_000) return MODEL;
  try {
    const r = await fetch(`${G}/models?pageSize=200`, { headers: { "x-goog-api-key": GEMINI_KEY } });
    if (r.ok) {
      const list = ((await r.json()).models ?? []).filter((m: any) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
        .map((m: any) => String(m.name).replace(/^models\//, ""));
      const flash = (re: RegExp) => list.filter((n: string) => re.test(n)).sort((a: string, b: string) => ver(b) - ver(a))[0];
      const pick = flash(/^gemini-\d+(\.\d+)?-flash(-\d{3})?$/) || flash(/^gemini-\d+(\.\d+)?-flash-latest$/) || flash(/^gemini-\d+(\.\d+)?-flash-preview(-[\w-]+)?$/);
      if (pick) { MODEL = pick; MODEL_AT = Date.now(); return pick; }
    }
  } catch { /* fall through */ }
  return MODEL ?? "gemini-2.5-flash";
}

export async function pingGemini(): Promise<{ ok: boolean; error: string; model: string }> {
  if (!GEMINI_KEY) return { ok: false, error: "GEMINI_API_KEY is not set", model: "" };
  try {
    const r = await fetch(`${G}/models?pageSize=1`, { headers: { "x-goog-api-key": GEMINI_KEY } });
    if (!r.ok) return { ok: false, error: r.status === 400 || r.status === 403 ? "the Gemini key was rejected" : `Gemini answered ${r.status}`, model: "" };
    return { ok: true, error: "", model: await geminiModel() };
  } catch { return { ok: false, error: "Gemini could not be reached", model: "" }; }
}
export async function pingClaude(): Promise<{ ok: boolean; error: string }> {
  if (!ANTHROPIC_KEY) return { ok: false, error: "ANTHROPIC_API_KEY is not set" };
  try {
    const r = await fetch("https://api.anthropic.com/v1/models?limit=1", { headers: { "x-api-key": ANTHROPIC_KEY, "anthropic-version": "2023-06-01" } });
    return { ok: r.ok, error: r.ok ? "" : r.status === 401 ? "the Anthropic key was rejected" : `Anthropic answered ${r.status}` };
  } catch { return { ok: false, error: "Anthropic could not be reached" }; }
}

// ---------- tool ids carry Gemini's thought signature ----------
// Gemini asks for a "thought signature" to be sent back with each of its tool calls. The dashboard only keeps
// Anthropic-style blocks, so the signature rides inside the tool id: "gm" + 8 hex + "s" + base64url(signature).
const b64u = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => { try { return atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)); } catch { return ""; } };
const rand8 = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("");
const makeId = (sig?: string) => "gm" + rand8() + (sig ? "s" + b64u(sig) : "");
const sigOf = (id: string) => (id.startsWith("gm") && id[10] === "s" ? unb64u(id.slice(11)) : "");
const SKIP_SIG = "skip_thought_signature_validator";   // Google's documented value for calls Gemini did not make itself

// ---------- Anthropic messages -> Gemini contents ----------
function toGemini(messages: any[]) {
  const names = new Map<string, string>();
  for (const m of messages) if (m.role === "assistant" && Array.isArray(m.content))
    for (const c of m.content) if (c?.type === "tool_use") names.set(c.id, c.name);
  const contents: any[] = [];
  for (const m of messages) {
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : [];
    const parts: any[] = [], answers: any[] = [];
    let firstCall = true;
    for (const c of blocks) {
      if (c?.type === "text" && String(c.text ?? "").trim()) parts.push({ text: String(c.text) });
      else if (c?.type === "image" && c.source?.data) parts.push({ inlineData: { mimeType: c.source.media_type || "image/png", data: c.source.data } });
      else if (c?.type === "document" && c.source?.data) {
        if (c.title) parts.push({ text: `[PDF: ${c.title}]` });
        parts.push({ inlineData: { mimeType: c.source.media_type || "application/pdf", data: c.source.data } });
      } else if (c?.type === "tool_use") {
        const sig = sigOf(String(c.id)) || (firstCall ? SKIP_SIG : "");
        parts.push({ functionCall: { name: c.name, args: c.input ?? {} }, ...(sig ? { thoughtSignature: sig } : {}) });
        firstCall = false;
      } else if (c?.type === "tool_result") {
        const raw = typeof c.content === "string" ? c.content : Array.isArray(c.content) ? c.content.map((x: any) => x?.text ?? "").join("") : JSON.stringify(c.content ?? "");
        let v: any; try { v = JSON.parse(raw); } catch { v = raw; }
        answers.push({ functionResponse: { name: names.get(c.tool_use_id) ?? "tool", response: v && typeof v === "object" && !Array.isArray(v) ? v : { result: v } } });
      }
    }
    const all = answers.concat(parts);          // answers to its tool calls come first in the turn
    if (!all.length) continue;
    const role = m.role === "assistant" ? "model" : "user";
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...all); else contents.push({ role, parts: all });
  }
  return contents;
}

// ---------- one Gemini turn, returned as Anthropic-style events ----------
type Turn = { blocks: any[]; stop: string };
async function geminiTurn(system: string, messages: any[], tools: any[], maxTokens: number): Promise<Turn> {
  const model = await geminiModel();
  const body: any = {
    systemInstruction: { parts: [{ text: system }] },
    contents: toGemini(messages),
    tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.input_schema })) }],
    toolConfig: { functionCallingConfig: { mode: "AUTO" } },
    generationConfig: { maxOutputTokens: maxTokens, temperature: 0.4 },
  };
  const call = (b: any) => fetch(`${G}/models/${model}:generateContent`, {
    method: "POST", headers: { "x-goog-api-key": GEMINI_KEY, "content-type": "application/json" }, body: JSON.stringify(b) });
  let r = await call(body);
  if (r.status === 400) {
    // some models reject a setting; one retry with the plainest request
    const msg = await r.text();
    if (/temperature|generationConfig|parametersJsonSchema/i.test(msg)) {
      delete body.generationConfig.temperature;
      if (/parametersJsonSchema/i.test(msg)) body.tools = [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: t.input_schema })) }];
      r = await call(body);
    } else throw Object.assign(new Error(`Gemini: ${msg.slice(0, 300)}`), { status: 400 });
  }
  if (!r.ok) {
    let msg = ""; try { msg = (await r.json())?.error?.message ?? ""; } catch { /* */ }
    throw Object.assign(new Error(`Gemini ${r.status}: ${msg.slice(0, 300)}`), { status: r.status });
  }
  const j = await r.json();
  const cand = j.candidates?.[0];
  if (!cand) throw Object.assign(new Error(`Gemini gave no answer${j.promptFeedback?.blockReason ? ` (${j.promptFeedback.blockReason})` : ""}`), { status: 502 });
  const blocks: any[] = [];
  for (const p of cand.content?.parts ?? []) {
    if (p.thought) continue;
    if (p.functionCall) blocks.push({ type: "tool_use", id: makeId(p.thoughtSignature), name: p.functionCall.name, input: p.functionCall.args ?? {} });
    else if (typeof p.text === "string" && p.text.trim()) {
      const last = blocks[blocks.length - 1];
      if (last && last.type === "text") last.text += p.text; else blocks.push({ type: "text", text: p.text });
    }
  }
  const stop = blocks.some((b) => b.type === "tool_use") ? "tool_use" : cand.finishReason === "MAX_TOKENS" ? "max_tokens" : "end_turn";
  return { blocks, stop };
}

function sse(turn: Turn, engine: string, note = ""): Response["body"] {
  const enc = new TextEncoder(), out: string[] = [];
  const ev = (o: any) => out.push(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
  ev({ type: "engine", engine, note });
  ev({ type: "message_start", message: { role: "assistant", content: [] } });
  turn.blocks.forEach((b, i) => {
    if (b.type === "text") {
      ev({ type: "content_block_start", index: i, content_block: { type: "text", text: "" } });
      ev({ type: "content_block_delta", index: i, delta: { type: "text_delta", text: b.text } });
    } else {
      ev({ type: "content_block_start", index: i, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      ev({ type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input ?? {}) } });
    }
    ev({ type: "content_block_stop", index: i });
  });
  ev({ type: "message_delta", delta: { stop_reason: turn.stop } });
  ev({ type: "message_stop" });
  return new ReadableStream({ start(c) { c.enqueue(enc.encode(out.join(""))); c.close(); } });
}

// ---------- Claude (backup, or when chosen) ----------
// Gemini's long tool ids are shortened consistently so Claude accepts the history.
function forClaude(messages: any[]) {
  const short = (id: string) => (id.length <= 60 ? id : "gm" + id.slice(2, 10) + "x" + String(id.length));
  return messages.map((m) => !Array.isArray(m.content) ? m : { ...m, content: m.content.map((c: any) =>
    c?.type === "tool_use" ? { ...c, id: short(String(c.id)) } : c?.type === "tool_result" ? { ...c, tool_use_id: short(String(c.tool_use_id)) } : c) });
}
async function claudeStream(model: string, systemBlocks: any[], messages: any[], tools: any[], note: string) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": ANTHROPIC_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 16000, system: systemBlocks,
      tools: tools.map((t, i) => (i === tools.length - 1 ? { ...t, cache_control: { type: "ephemeral" } } : t)),
      messages: forClaude(messages), stream: true }),
  });
  if (!r.ok || !r.body) {
    let msg = ""; try { msg = (await r.json())?.error?.message ?? ""; } catch { /* */ }
    throw Object.assign(new Error(`Claude ${r.status}: ${msg.slice(0, 300)}`), { status: r.status });
  }
  const head = new TextEncoder().encode(`event: engine\ndata: ${JSON.stringify({ type: "engine", engine: model, note })}\n\n`);
  const src = r.body.getReader();
  return new ReadableStream({
    start(c) { c.enqueue(head); },
    async pull(c) { const { value, done } = await src.read(); if (done) c.close(); else c.enqueue(value); },
    cancel() { src.cancel(); },
  });
}

// ---------- the one entry point ----------
// choice: "auto" (Gemini free, Claude backup), "gemini" (free only), or a Claude model name.
export async function chat(choice: string, systemBlocks: { text: string }[], messages: any[], tools: any[]) {
  const sysText = systemBlocks.map((b) => b.text).join("\n\n");
  const claudeSys = systemBlocks.map((b, i) => (i === 0 ? { type: "text", text: b.text, cache_control: { type: "ephemeral" } } : { type: "text", text: b.text }));
  if (CLAUDE_MODELS.includes(choice)) {
    if (!ANTHROPIC_KEY) throw Object.assign(new Error("The Claude key isn't set up. Choose the free engine instead."), { status: 503 });
    return await claudeStream(choice, claudeSys, messages, tools, "");
  }
  let why = "";
  if (GEMINI_KEY) {
    try { return sse(await geminiTurn(sysText, messages, tools, 16000), await geminiModel()); }
    catch (e: any) {
      const s = Number(e?.status) || 0;
      why = s === 429 ? "the free Gemini limit was reached" : s >= 500 || !s ? "Gemini was unavailable" : `Gemini refused the request (${String(e.message).slice(0, 160)})`;
      if (choice === "gemini" || !ANTHROPIC_KEY)
        throw Object.assign(new Error(s === 429 ? "The free Gemini limit is used up for now. Try again in a minute (or tomorrow if the daily limit is reached), or switch the engine to Claude." : String(e.message)), { status: s || 502 });
    }
  } else if (choice === "gemini") throw Object.assign(new Error("The free Gemini key isn't set up yet (see Setup above)."), { status: 503 });
  else why = "the free Gemini key isn't set up yet";
  if (!ANTHROPIC_KEY) throw Object.assign(new Error("No AI engine is set up. Add GEMINI_API_KEY in Supabase (Edge Functions -> Secrets)."), { status: 503 });
  return await claudeStream(CLAUDE_BACKUP, claudeSys, messages, tools, `Claude answered this step because ${why}.`);
}
