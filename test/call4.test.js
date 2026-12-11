// Regression tests from the 4th real test call (8 Dec 2026 ~10:57 WIB).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mockLLM } from '../src/agent.js';
import { isGoodbye, RelayConnection } from '../src/relay.js';

const timers = { setTimeout: (f) => { f(); return 1; }, clearTimeout: () => {} };
const failing = async function* (opts) { yield* mockLLM(opts); }; // Gemini down: fallback only

test('call 4: end phrases are caught', () => {
  for (const t of ['Cukup segitu aja.', 'cukup itu aja', 'Sudah, tidak ada. Cukup.', 'udah gitu aja', 'sudah, tidak ada', 'gak ada lagi', 'sudah cukup']) assert.ok(isGoodbye(t), t);
  for (const t of ['Oke, terus langkah selanjutnya kira-kira aku harus gimana? Cari lagi kah atau diem aja?', 'uangnya tidak ada lagi di rekening saya sejak kemarin pagi', 'apa cukup aman kalau saya bayar?']) assert.ok(!isGoodbye(t), t);
});

test('call 4: verdict interrupted at the end is never repeated, and "cukup segitu aja" ends the call', async () => {
  const out = [];
  const c = new RelayConnection({ llm: failing, send: (m) => out.push(m), timers, silenceMs: 0, endDelayMs: 0 });
  const replies = [];
  const said = () => out.filter((m) => m.type === 'text').map((m) => m.token).join('');
  await c.handle({ type: 'setup', callSid: 'CA1' });
  let before = said().length;
  await c.handle({ type: 'prompt', voicePrompt: 'Saya menerima tawaran pekerjaan dari WhatsApp, tetapi saya harus daftar terlebih dahulu menggunakan uang atau bayar terlebih dahulu.', lang: 'id-ID' });
  replies.push(said().slice(before)); before = said().length;
  // The caller talks over the last words of the verdict.
  await c.handle({ type: 'interrupt', utteranceUntilInterrupt: 'Ini kemungkinan besar penipuan', durationUntilInterruptMs: 3000 });
  await c.handle({ type: 'prompt', voicePrompt: 'Oke, terus langkah selanjutnya kira-kira aku harus gimana? Cari lagi kah atau diem aja?', lang: 'id-ID' });
  replies.push(said().slice(before)); before = said().length;
  assert.match(replies[0], /penipuan/);
  assert.notEqual(replies[1].trim(), replies[0].trim());
  assert.doesNotMatch(replies[0], /kontaknya/);
  await c.handle({ type: 'prompt', voicePrompt: 'Cukup segitu aja.', lang: 'id-ID' });
  assert.ok(out.some((m) => m.type === 'end'), 'call ended');
});

import { createGeminiLLM } from '../src/gemini.js';
import { CekDuluSession } from '../src/agent.js';

const sse = (text, delayMs, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(() => resolve(new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })}\n\n`, { status: 200 })), delayMs);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); });
});

test('slow main model: backup is raced after hedgeMs and wins', async () => {
  const events = [];
  const fetchImpl = (url, o) => (/slow-m/.test(url) ? sse('SLOW', 400, o.signal) : sse('FAST', 10, o.signal));
  const llm = createGeminiLLM({ apiKey: 'k', model: 'slow-m', backupModel: 'fast-m', hedgeMs: 50, firstTokenMs: 1000, fetchImpl, log: (e) => events.push(e), fallback: async function* () { yield 'FALLBACK'; } });
  let out = ''; for await (const t of llm({ history: [{ role: 'caller', text: 'x' }], system: 's' })) out += t;
  assert.equal(out, 'FAST');
  assert.ok(events.some((e) => e.event === 'gemini_hedge'));
});

test('fast main model: no hedge request is made', async () => {
  const urls = [];
  const fetchImpl = (url, o) => { urls.push(url); return sse('OK', 5, o.signal); };
  const llm = createGeminiLLM({ apiKey: 'k', model: 'a', backupModel: 'b', hedgeMs: 200, fetchImpl });
  let out = ''; for await (const t of llm({ history: [{ role: 'caller', text: 'x' }], system: 's' })) out += t;
  assert.equal(out, 'OK');
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(urls.length, 1);
});

test('fallback after a Gemini verdict does not read the rule verdict again', async () => {
  let n = 0;
  const llm = async function* (opts) { n += 1; if (n === 1) { yield 'Itu modus penipuan, jangan bayar apa pun ya.'; return; } yield* mockLLM(opts); };
  const s = new CekDuluSession({ llm });
  for await (const _ of s.respond('Saya disuruh bayar biaya pendaftaran dulu lewat WhatsApp', 'id-ID')) {}
  let second = ''; for await (const t of s.respond('Terus saya harus gimana?', 'id-ID')) second += t;
  assert.doesNotMatch(second, /kemungkinan besar penipuan/);
});

test('503 from every model: one quick retry on the main model', async () => {
  const calls = [];
  const fetchImpl = (url, o) => { calls.push(url); return calls.length < 3 ? Promise.resolve(new Response('{}', { status: 503 })) : sse('RETRY_OK', 5, o.signal); };
  const llm = createGeminiLLM({ apiKey: 'k', model: 'a', backupModel: 'b', fetchImpl, fallback: async function* () { yield 'FALLBACK'; } });
  let out = ''; for await (const t of llm({ history: [{ role: 'caller', text: 'x' }], system: 's' })) out += t;
  assert.equal(out, 'RETRY_OK');
  assert.equal(calls.length, 3);
});
