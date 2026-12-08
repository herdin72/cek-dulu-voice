import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeminiLLM, buildRequest, parseSSE, llmFromEnv, DEFAULT_MODEL } from '../src/gemini.js';
import { mockLLM } from '../src/agent.js';

const FAKE_KEY = 'test-key-not-real';

function sseBody(texts, { delayMs = 0, firstDelayMs = 0 } = {}) {
  const enc = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      for (let i = 0; i < texts.length; i++) {
        const d = i === 0 ? firstDelayMs : delayMs;
        if (d) await new Promise((r) => setTimeout(r, d));
        const ev = { candidates: [{ content: { role: 'model', parts: [{ text: texts[i] }] } }] };
        controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\r\n\r\n`));
      }
      controller.close();
    },
  });
}

function fakeFetch(handler) {
  const calls = [];
  const f = async (url, init) => { calls.push({ url, init }); return handler(url, init); };
  f.calls = calls;
  return f;
}

const baseOpts = (extra = {}) => ({
  lang: 'id', transcript: 'kerja like video', turn: 0,
  history: [{ role: 'caller', text: 'kerja like video' }],
  system: 'SYS', context: 'CTX', interruptedAt: null, ...extra,
});

async function collect(gen) { let s = ''; for await (const t of gen) s += t; return s; }

test('streams tokens from SSE and sends the key only in a header', async () => {
  const fetchImpl = fakeFetch(() => new Response(sseBody(['Halo, ', 'ini kemungkinan ', 'penipuan.'])));
  const logs = [];
  const llm = createGeminiLLM({ apiKey: FAKE_KEY, fetchImpl, log: (o) => logs.push(o) });
  const out = await collect(llm(baseOpts()));
  assert.equal(out, 'Halo, ini kemungkinan penipuan.');
  const { url, init } = fetchImpl.calls[0];
  assert.match(url, new RegExp(`/v1beta/models/${DEFAULT_MODEL}:streamGenerateContent\\?alt=sse$`));
  assert.ok(!url.includes(FAKE_KEY));
  assert.equal(init.headers['x-goog-api-key'], FAKE_KEY);
  assert.equal(init.redirect, 'manual');
  assert.ok(!JSON.stringify(logs).includes(FAKE_KEY));
  assert.ok(logs.some((l) => l.event === 'gemini_first_token'));
});

test('falls back to the rule-based agent when the first token is too slow', async () => {
  const fetchImpl = fakeFetch(() => new Response(sseBody(['late'], { firstDelayMs: 300 })));
  const logs = [];
  const llm = createGeminiLLM({ apiKey: FAKE_KEY, fetchImpl, firstTokenMs: 50, log: (o) => logs.push(o) });
  const out = await collect(llm(baseOpts()));
  assert.equal(out, await collect(mockLLM(baseOpts())));
  assert.ok(logs.some((l) => l.reason === 'first_token_timeout'));
});

test('falls back on HTTP errors and cools down after 429', async () => {
  let t = 0;
  const fetchImpl = fakeFetch(() => new Response('{"error":"quota"}', { status: 429 }));
  const llm = createGeminiLLM({ apiKey: FAKE_KEY, fetchImpl, now: () => t });
  const a = await collect(llm(baseOpts()));
  assert.match(a, /Kamu dihubungi lewat apa/);
  t = 10_000;
  await collect(llm(baseOpts()));
  assert.equal(fetchImpl.calls.length, 1, 'no second request during cooldown');
  t = 70_000;
  await collect(llm(baseOpts()));
  assert.equal(fetchImpl.calls.length, 2);
});

test('falls back when the network fails', async () => {
  const fetchImpl = fakeFetch(() => { throw new TypeError('network down'); });
  const llm = createGeminiLLM({ apiKey: FAKE_KEY, fetchImpl });
  assert.match(await collect(llm(baseOpts({ lang: 'en' }))), /How did they contact you/);
});

test('caller interrupt aborts the request and yields no fallback', async () => {
  let aborted = false;
  const fetchImpl = fakeFetch((url, init) => {
    init.signal.addEventListener('abort', () => { aborted = true; });
    return new Response(sseBody(['satu ', 'dua ', 'tiga ', 'empat'], { delayMs: 30 }));
  });
  const llm = createGeminiLLM({ apiKey: FAKE_KEY, fetchImpl });
  const ac = new AbortController();
  let out = '';
  for await (const t of llm(baseOpts({ signal: ac.signal }))) { out += t; ac.abort(); }
  assert.equal(out, 'satu ');
  assert.equal(aborted, true);
});

test('request body alternates roles, marks interruptions and limits output', () => {
  const body = buildRequest({
    system: 'SYS', context: 'CTX', interruptedAt: 'Oke',
    history: [
      { role: 'agent', text: 'greeting' },
      { role: 'caller', text: 'a' }, { role: 'caller', text: 'b' },
      { role: 'agent', text: 'Oke', interrupted: true },
      { role: 'caller', text: 'c' },
    ],
  });
  assert.deepEqual(body.contents.map((c) => c.role), ['user', 'model', 'user']);
  assert.equal(body.contents[0].parts[0].text, 'a\nb');
  assert.match(body.contents[1].parts[0].text, /interrupted/);
  assert.match(body.systemInstruction.parts[0].text, /CTX/);
  assert.match(body.systemInstruction.parts[0].text, /just interrupted/);
  assert.ok(body.generationConfig.maxOutputTokens <= 200);
});

test('SSE parser handles split chunks and ignores thought parts', async () => {
  const ev1 = JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hidden', thought: true }, { text: 'Hai' }] } }] });
  const raw = `data: ${ev1}\n\ndata: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: ' kamu' }] } }] })}\n\n`;
  async function* chunks() { for (let i = 0; i < raw.length; i += 7) yield raw.slice(i, i + 7); }
  let s = ''; for await (const t of parseSSE(chunks())) s += t;
  assert.equal(s, 'Hai kamu');
});

test('without a key the app runs on the rule-based agent', () => {
  assert.equal(llmFromEnv({}), mockLLM);
  assert.throws(() => createGeminiLLM({}), /GEMINI_API_KEY/);
});

test('a 429/503 from the main model is retried once on the backup model', async () => {
  const { createGeminiLLM } = await import('../src/gemini.js');
  const urls = [];
  const enc = new TextEncoder();
  const fetchImpl = async (url) => {
    urls.push(url);
    if (urls.length === 1) return new Response('{"error":"busy"}', { status: 503 });
    const ev = { candidates: [{ content: { role: 'model', parts: [{ text: 'Halo dari cadangan.' }] } }] };
    return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`)); c.close(); } }), { status: 200 });
  };
  const events = [];
  const llm = createGeminiLLM({ apiKey: 'k', model: 'main-m', backupModel: 'backup-m', fetchImpl, log: (e) => events.push(e), fallback: async function* () { yield 'FALLBACK'; } });
  let out = '';
  for await (const t of llm({ history: [{ role: 'caller', text: 'halo' }], system: 's', context: 'c' })) out += t;
  assert.equal(out, 'Halo dari cadangan.');
  assert.match(urls[0], /main-m/);
  assert.match(urls[1], /backup-m/);
  assert.ok(events.some((e) => e.event === 'gemini_backup_used'));
});
