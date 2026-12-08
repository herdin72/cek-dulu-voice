// Regression tests from the third live test call (8 Dec 2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreRisk, CekDuluSession, mockLLM } from '../src/agent.js';
import { isGoodbye, RelayConnection } from '../src/relay.js';

const T1 = 'Saya dapat tawaran dari WhatsApp tentang kerjaan, tetapi harus bayar uang pendaptaran tahulu. Gimana menurutmu?';

test('upfront fee with speech-to-text typos is high risk', () => {
  assert.equal(scoreRisk(T1).level, 'high');
  assert.equal(scoreRisk('disuruh bayar biaya admin dulu lewat WA').level, 'high');
  assert.ok(scoreRisk('harus bayar uang pendaftaran dulu').hits.some((h) => h.id === 'upfront_fee'));
});

test('"cukup, cukup" and similar end the call', () => {
  for (const t of ['Cukup, cukup, cukup.', 'sudah cukup', 'udah', 'Selesai.', 'dadah', 'itu aja']) assert.ok(isGoodbye(t), t);
  for (const t of ['oke', 'Tapi kira-kira beneran atau enggak?', 'saya sudah transfer uangnya']) assert.ok(!isGoodbye(t), t);
});

test('fallback never repeats the same sentence twice in a row', async () => {
  const s = new CekDuluSession({ llm: mockLLM });
  const replies = [];
  for (const u of [T1, 'Tapi kira-kira beneran atau enggak kerjaan kalau ditawarin lewat WhatsApp?', 'Terus aku harus gimana?']) {
    let r = '';
    for await (const tok of s.respond(u, 'id-ID')) r += tok;
    replies.push(r);
  }
  for (let i = 1; i < replies.length; i++) assert.notEqual(replies[i], replies[i - 1]);
  assert.match(replies[0], /kemungkinan besar penipuan/);
});

test('relay ends the call after "cukup" with a goodbye line and an end message', async () => {
  const out = [];
  const timers = { setTimeout: (f) => { f(); return 1; }, clearTimeout: () => {} };
  const c = new RelayConnection({ llm: mockLLM, send: (m) => out.push(m), timers, silenceMs: 0 });
  await c.handle({ type: 'prompt', voicePrompt: T1, last: true });
  await c.handle({ type: 'prompt', voicePrompt: 'Cukup, cukup, cukup.', last: true });
  assert.ok(out.some((m) => m.type === 'text' && /Sampai jumpa/.test(m.token)));
  assert.ok(out.some((m) => m.type === 'end'));
});
