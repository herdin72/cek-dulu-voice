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
// Free tier (Dec 2026): 3.5-flash ~5 RPM / 20 requests per DAY per project — far too few for a
// hotline judges call; 3.5-flash-lite ~15 RPM / 500 RPD. Re-measured 8 Dec 11:05 WIB from a DO:
// flash-lite first token 0.5-0.7 s. So flash-lite is primary and flash is the backup on 429/5xx.
export const DEFAULT_MODEL = 'gemini-3.5-flash-lite';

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
  backupModel = null, // started early when the main model is slow, or at once on 429/5xx
  fetchImpl = globalThis.fetch,
  firstTokenMs = 3500,
  hedgeMs = 1300, // flash-lite is usually ~0.5 s but sometimes stalls; then race the backup
  totalMs = 8000,
  fallback = mockLLM,
  thinking = 'minimal',
  log = () => {},
  now = () => Date.now(),
} = {}) {
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set');
  const cooldownUntil = {}; // per model: after a 429, skip it for a while instead of hammering it

  return async function* geminiLLM(opts) {
    const { signal } = opts;
    const models = [model, backupModel].filter(Boolean).filter((m) => !(now() < (cooldownUntil[m] || 0)));
    if (!models.length) { log({ event: 'gemini_skipped', reason: 'cooldown' }); yield* fallback(opts); return; }

    const started = now();
    const body = JSON.stringify(buildRequest({ ...opts, thinking }));
    const attempts = [];
    let gotToken = false;
    let winner = null;

    // One model attempt: resolves with { it, first, m, controller } once the first text arrives.
    const attempt = (m) => {
      const controller = new AbortController();
      const p = (async () => {
        const url = `https://${GEMINI_HOST}/v1beta/models/${encodeURIComponent(m)}:streamGenerateContent?alt=sse`;
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body,
          signal: controller.signal,
          redirect: 'manual', // Workers reject 'error' without a compat flag; 3xx is treated as failure below
        });
        if (!res.ok) {
          let quota = '';
          try { const j = await res.json(); quota = (j?.error?.details || []).flatMap((d) => d.violations || []).map((v) => v.quotaId).filter(Boolean).join(',').slice(0, 100); } catch {}
          if (res.status === 429) cooldownUntil[m] = now() + (/PerDay/i.test(quota) ? 30 * 60_000 : 60_000);
          log({ event: 'gemini_http', model: m, status: res.status, quota });
          throw new HttpError(res.status);
        }
        const it = parseSSE(iterateBody(res.body))[Symbol.asyncIterator]();
        let first = await it.next();
        while (!first.done && !first.value) first = await it.next();
        if (first.done) throw new Error('gemini_empty');
        return { it, first, m, controller };
      })();
      const a = { m, controller, p, failed: false };
      p.catch(() => { a.failed = true; });
      attempts.push(a);
      return a;
    };

    const abortAll = (except) => { for (const a of attempts) if (a !== except) a.controller.abort(); };
    const onAbort = () => abortAll(null);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const total = setTimeout(() => abortAll(null), totalMs);
    let deadlineTimer; let hedgeTimer;
    try {
      winner = await new Promise((resolve, reject) => {
        let pending = 0;
        let retriedSame = false;
        const launchAgain = () => { pending += 1; const a = attempt(model); a.p.then(resolve, (e) => { pending -= 1; if (pending === 0) reject(e); }); };
        const launch = (m) => {
          pending += 1;
          const a = attempt(m);
          a.p.then(resolve, (err) => {
            pending -= 1;
            const retryable = err instanceof HttpError && (err.status === 429 || err.status >= 500);
            if (retryable && attempts.length < models.length && !signal?.aborted) { clearTimeout(hedgeTimer); log({ event: 'gemini_retry_backup', reason: err.message }); launch(models[attempts.length]); return; }
            // Google's free tier sometimes answers 503 "high demand": one quick retry on the main model.
            if (pending === 0 && !retriedSame && err instanceof HttpError && err.status >= 500 && firstTokenMs - (now() - started) > 1200 && !signal?.aborted) { retriedSame = true; log({ event: 'gemini_retry_same', reason: err.message }); pending += 0; launchAgain(); return; }
            if (pending === 0 && attempts.length >= models.length) reject(err);
            else if (pending === 0) { clearTimeout(hedgeTimer); launch(models[attempts.length]); }
          });
        };
        launch(models[0]);
        if (models.length > 1) hedgeTimer = setTimeout(() => { if (attempts.length < 2) { log({ event: 'gemini_hedge', after: now() - started }); launch(models[1]); } }, hedgeMs);
        deadlineTimer = setTimeout(() => reject(new TimeoutError('timeout')), Math.max(1, firstTokenMs));
      });
      clearTimeout(hedgeTimer); clearTimeout(deadlineTimer);
      abortAll(winner.controller ? attempts.find((a) => a.controller === winner.controller) : null);
      gotToken = true;
      if (winner.m !== model) log({ event: 'gemini_backup_used', model: winner.m });
      log({ event: 'gemini_first_token', ms: now() - started, model: winner.m });
      yield winner.first.value;
      for (;;) {
        if (signal?.aborted) return;
        const { done, value } = await winner.it.next();
        if (done) break;
        if (value) yield value;
      }
    } catch (err) {
      if (signal?.aborted) return; // caller interrupted: stay quiet, no fallback
      log({ event: 'gemini_error', reason: err instanceof TimeoutError ? 'first_token_timeout' : String(err.message || err).slice(0, 80) });
      if (!gotToken) yield* fallback(opts); // mid-reply failure: just end the sentence there
    } finally {
      clearTimeout(total); clearTimeout(hedgeTimer); clearTimeout(deadlineTimer);
      abortAll(null);
      signal?.removeEventListener?.('abort', onAbort);
    }
  };
}

export const BACKUP_MODEL = 'gemini-3.5-flash';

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

// Opens the TLS connection to Gemini as soon as a call is set up, so the caller's first
// question does not pay for a cold connection. Counts as one small request (flash-lite quota).
export async function geminiWarmup(env, fetchImpl = globalThis.fetch) {
  if (!env.GEMINI_API_KEY) return;
  const model = env.GEMINI_MODEL || DEFAULT_MODEL;
  try {
    const res = await fetchImpl(`https://${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'ok' }] }], generationConfig: { maxOutputTokens: 1, thinkingConfig: { thinkingLevel: 'minimal' } } }),
      redirect: 'manual',
    });
    await res.arrayBuffer().catch(() => {});
  } catch {}
}
