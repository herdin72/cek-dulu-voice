// Gemini adapter for Cek Dulu: streams a reply token-by-token so Twilio can start speaking
// before the model has finished. Follows the same rules as the custom.gemini helper:
//  - host generativelanguage.googleapis.com, API v1beta, redirects refused
//  - the key travels only in the x-goog-api-key header (never in the URL, never logged)
//  - use 3.5+ models (2.x return 404 for new users); default gemini-3.5-flash
// The key comes from the GEMINI_API_KEY secret that the project owner sets on the host.

import { mockLLM } from './agent.js';

export const GEMINI_HOST = 'generativelanguage.googleapis.com';
// gemini-3.5-flash: measured 8 Dec 2026 from Durable Objects in 5 regions, first token 0.4-1.2 s
// (10/10). flash-lite was erratic (0.4-9.7 s), so most turns hit the timeout and fell back.
export const DEFAULT_MODEL = 'gemini-3.5-flash';

export function buildRequest({ system, context, history, interruptedAt, thinking = 'minimal' }) {
  const contents = [];
  for (const m of history) {
    const role = m.role === 'agent' ? 'model' : 'user';
    let text = m.text;
    if (m.role === 'agent' && m.interrupted) text += ' [caller interrupted me here]';
    const prev = contents.at(-1);
    if (prev && prev.role === role) prev.parts[0].text += `\n${text}`; // keep roles alternating
    else contents.push({ role, parts: [{ text }] });
  }
  while (contents.length && contents[0].role !== 'user') contents.shift();
  const sys = [system, context];
  if (interruptedAt !== null && interruptedAt !== undefined) {
    sys.push('The caller just interrupted your last reply. Respond to what they said now; keep it even shorter.');
  }
  const body = {
    systemInstruction: { parts: [{ text: sys.filter(Boolean).join('\n') }] },
    contents,
    generationConfig: { temperature: 0.4, maxOutputTokens: 160 },
  };
  if (thinking) body.generationConfig.thinkingConfig = { thinkingLevel: thinking };
  return body;
}

// Parses a Server-Sent Events body from streamGenerateContent?alt=sse and yields text pieces.
export async function* parseSSE(stream) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of stream) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.search(/\r?\n\r?\n/)) !== -1) {
      const event = buf.slice(0, idx);
      buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
      yield* textFromEvent(event);
    }
  }
  if (buf.trim()) yield* textFromEvent(buf);
}

function* textFromEvent(event) {
  const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
  if (!data || data === '[DONE]') return;
  let json;
  try { json = JSON.parse(data); } catch { return; }
  const parts = json?.candidates?.[0]?.content?.parts || [];
  for (const p of parts) if (p.text && !p.thought) yield p.text;
}

// Makes a ReadableStream / Node stream async-iterable in both Node and Workers.
async function* iterateBody(body) {
  if (body && typeof body[Symbol.asyncIterator] === 'function') { yield* body; return; }
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally { reader.releaseLock?.(); }
}

class TimeoutError extends Error {}

function withTimeout(promise, ms, onTimeout) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => { t = setTimeout(() => { onTimeout?.(); reject(new TimeoutError('timeout')); }, ms); }),
  ]).finally(() => clearTimeout(t));
}

// Returns an llm(opts) async generator compatible with CekDuluSession.
// If Gemini gives no first token within firstTokenMs, fails, or is rate-limited, the
// rule-based fallback speaks instead, so the caller never waits in silence.
class HttpError extends Error { constructor(status) { super(`gemini_http_${status}`); this.status = status; } }

export function createGeminiLLM({
  apiKey,
  model = DEFAULT_MODEL,
  backupModel = null, // tried once when the main model answers 429/5xx (separate free-tier quota)
  fetchImpl = globalThis.fetch,
  firstTokenMs = 2500,
  totalMs = 8000,
  fallback = mockLLM,
  thinking = 'minimal',
  log = () => {},
  now = () => Date.now(),
} = {}) {
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set');
  const cooldownUntil = {}; // per model: after a 429, skip it for a minute instead of hammering it

  return async function* geminiLLM(opts) {
    const { signal } = opts;
    const models = [model, backupModel].filter(Boolean).filter((m) => !(now() < (cooldownUntil[m] || 0)));
    if (!models.length) { log({ event: 'gemini_skipped', reason: 'cooldown' }); yield* fallback(opts); return; }

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const started = now();
    let gotToken = false;
    const total = setTimeout(() => controller.abort(), totalMs);
    const body = JSON.stringify(buildRequest({ ...opts, thinking }));
    try {
      let it = null;
      let first = null;
      for (let i = 0; i < models.length; i++) {
        const m = models[i];
        try {
          const url = `https://${GEMINI_HOST}/v1beta/models/${encodeURIComponent(m)}:streamGenerateContent?alt=sse`;
          const left = Math.max(1, firstTokenMs - (now() - started));
          const res = await withTimeout(fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
            body,
            signal: controller.signal,
            redirect: 'manual', // Workers reject 'error' without a compat flag; 3xx is treated as failure below
          }), left, () => controller.abort());
          if (!res.ok) {
            if (res.status === 429) cooldownUntil[m] = now() + 60_000;
            throw new HttpError(res.status);
          }
          it = parseSSE(iterateBody(res.body))[Symbol.asyncIterator]();
          const remaining = Math.max(1, firstTokenMs - (now() - started));
          first = await withTimeout(it.next(), remaining, () => controller.abort());
          while (!first.done && !first.value) first = await it.next();
          if (first.done) throw new Error('gemini_empty');
          if (i > 0) log({ event: 'gemini_backup_used', model: m });
          break;
        } catch (err) {
          const retryable = err instanceof HttpError && (err.status === 429 || err.status >= 500);
          const timeLeft = firstTokenMs - (now() - started);
          if (retryable && i + 1 < models.length && timeLeft > 600 && !signal?.aborted) {
            log({ event: 'gemini_retry_backup', reason: err.message });
            continue;
          }
          throw err;
        }
      }
      gotToken = true;
      log({ event: 'gemini_first_token', ms: now() - started });
      yield first.value;
      for (;;) {
        if (signal?.aborted) return;
        const { done, value } = await it.next();
        if (done) break;
        if (value) yield value;
      }
    } catch (err) {
      if (signal?.aborted) return; // caller interrupted: stay quiet, no fallback
      log({ event: 'gemini_error', reason: err instanceof TimeoutError ? 'first_token_timeout' : String(err.message || err).slice(0, 80) });
      if (!gotToken) yield* fallback(opts); // mid-reply failure: just end the sentence there
    } finally {
      clearTimeout(total);
      controller.abort();
      signal?.removeEventListener?.('abort', onAbort);
    }
  };
}

export const BACKUP_MODEL = 'gemini-3.5-flash-lite';

// Picks Gemini when a key is configured, otherwise the offline rule-based agent.
export function llmFromEnv(env = {}, extra = {}) {
  if (env.GEMINI_API_KEY) {
    return createGeminiLLM({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || DEFAULT_MODEL, backupModel: env.GEMINI_BACKUP_MODEL || BACKUP_MODEL, ...extra });
  }
  return mockLLM;
}

// One tiny non-streaming call for /health?deep=1. Returns status, latency and a short error
// message only; the key is never included.
export async function geminiProbe(env, fetchImpl = globalThis.fetch) {
  const model = env.GEMINI_MODEL || DEFAULT_MODEL;
  const t0 = Date.now();
  try {
    const res = await fetchImpl(`https://${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Jawab satu kata: halo' }] }], generationConfig: { maxOutputTokens: 20, thinkingConfig: { thinkingLevel: 'minimal' } } }),
      redirect: 'manual', // Workers reject 'error' without a compat flag; 3xx is treated as failure below
    });
    const txt = await res.text();
    let msg = '';
    try { const j = JSON.parse(txt); msg = j?.error ? `${j.error.status || ''} ${j.error.message || ''}` : (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join(''); } catch { msg = txt; }
    return { ok: res.ok, status: res.status, model, ms: Date.now() - t0, msg: String(msg).replace(/AIza[0-9A-Za-z_-]+|AQ\.[0-9A-Za-z_.-]+/g, '[key]').slice(0, 200) };
  } catch (e) {
    return { ok: false, status: 0, model, ms: Date.now() - t0, msg: String(e.message || e).slice(0, 120) };
  }
}
