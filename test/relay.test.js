import test from 'node:test';
import assert from 'node:assert/strict';
import { RelayConnection, redact } from '../src/relay.js';

function fakeTimers() {
  const q = [];
  return {
    setTimeout: (fn, ms) => { const h = { fn, ms, done: false }; q.push(h); return h; },
    clearTimeout: (h) => { if (h) h.done = true; },
    runAll() { for (const h of q.splice(0)) if (!h.done) { h.done = true; h.fn(); } },
    pending() { return q.filter((h) => !h.done).length; },
  };
}

function setup(opts = {}) {
  const sent = [];
  const timers = fakeTimers();
  const conn = new RelayConnection({ send: (m) => sent.push(m), timers, ...opts });
  return { conn, sent, timers };
}

const texts = (sent) => sent.filter((m) => m.type === 'text');
const spoken = (sent) => texts(sent).map((m) => m.token).join('');

// Slow LLM: one word every 10 ms, honours the abort signal.
const slowLLM = async function* ({ signal }) {
  for (const w of ['satu ', 'dua ', 'tiga ', 'empat ', 'lima ', 'enam']) {
    await new Promise((r) => setTimeout(r, 10));
    if (signal?.aborted) return;
    yield w;
  }
};

test('first token carries the reply language and the reply ends with last:true', async () => {
  const { conn, sent } = setup();
  await conn.handle({ type: 'prompt', voicePrompt: 'Someone on Telegram wants me to pay a fee for the job first', lang: 'en', last: true });
  const t = texts(sent);
  assert.equal(t[0].lang, 'en-US');
  assert.ok(sent.some((m) => m.type === 'config' && m.session.transcriptionLanguage === 'en-US'), 'STT switched to English');
  assert.equal(t[0].interruptible, true);
  assert.equal(t.at(-1).last, true);
  assert.equal(t.filter((m) => m.lang).length, 1, 'language tag only on the first token');
  await conn.handle({ type: 'prompt', voicePrompt: 'aku ditawari kerja', lang: 'id', last: true });
  assert.equal(texts(sent).filter((m) => m.lang).at(-1).lang, 'id-ID');
});

test('partial prompts are ignored until last:true', async () => {
  const { conn, sent } = setup();
  await conn.handle({ type: 'prompt', voicePrompt: 'aku dita', last: false });
  assert.equal(sent.length, 0);
});

test('interrupt stops the stream immediately and trims history', async () => {
  const { conn, sent } = setup({ llm: slowLLM });
  const p = conn.handle({ type: 'prompt', voicePrompt: 'halo', lang: 'id', last: true });
  await new Promise((r) => setTimeout(r, 25)); // ~2 words out
  conn.handle({ type: 'interrupt', utteranceUntilInterrupt: 'satu', durationUntilInterruptMs: 400 });
  await p;
  const t = texts(sent);
  assert.ok(t.length < 6, 'did not stream the whole reply');
  assert.ok(!t.some((m) => m.last), 'no last:true after an interrupt');
  assert.equal(conn.session.history.at(-1).text, 'satu');
  assert.equal(conn.session.history.at(-1).interrupted, true);
});

test('a new prompt pre-empts a reply that is still streaming', async () => {
  const { conn, sent } = setup({ llm: slowLLM });
  const p1 = conn.handle({ type: 'prompt', voicePrompt: 'halo', lang: 'id', last: true });
  await new Promise((r) => setTimeout(r, 15));
  const p2 = conn.handle({ type: 'prompt', voicePrompt: 'eh tunggu', lang: 'id', last: true });
  await Promise.all([p1, p2]);
  assert.equal(texts(sent).filter((m) => m.last).length, 1, 'only the second reply completes');
});

test('long numbers are never stored or sent to the model; a safety line is spoken instead', async () => {
  let modelCalls = 0;
  const llm = async function* () { modelCalls += 1; yield 'x'; };
  const { conn, sent } = setup({ llm });
  await conn.handle({ type: 'prompt', voicePrompt: 'kodenya 4 8 2 9 1 7', lang: 'id', last: true });
  assert.equal(modelCalls, 0);
  assert.match(spoken(sent), /jangan sebutkan angka/);
  assert.ok(!JSON.stringify(conn.session.history).match(/4 8 2 9/));
  assert.equal(redact('card 1234-5678 ok, 12 is fine'), 'card [number removed] ok, 12 is fine');
});

test('silence: nudge once, then say goodbye and end the call', async () => {
  const { conn, sent, timers } = setup({ silenceMs: 1000 });
  await conn.handle({ type: 'prompt', voicePrompt: 'aku ditawari kerja', lang: 'id', last: true });
  timers.runAll();
  assert.match(spoken(sent), /Masih di sana/);
  timers.runAll(); // second silence -> goodbye
  timers.runAll(); // end after goodbye plays
  const end = sent.find((m) => m.type === 'end');
  assert.ok(end);
  assert.equal(JSON.parse(end.handoffData).reason, 'silence');
});

test('speaking again resets the silence timer', async () => {
  const { conn, timers } = setup({ silenceMs: 1000 });
  await conn.handle({ type: 'prompt', voicePrompt: 'halo', lang: 'id', last: true });
  assert.equal(timers.pending(), 1);
  await conn.handle({ type: 'prompt', voicePrompt: 'aku ditawari kerja', lang: 'id', last: true });
  assert.equal(timers.pending(), 1);
});

test('keypad: 2 switches to English, 1 back to Indonesian, 0 ends with handoff data', async () => {
  const { conn, sent, timers } = setup();
  await conn.handle({ type: 'dtmf', digit: '2' });
  assert.equal(conn.session.lang, 'en');
  assert.deepEqual(sent.filter((m) => m.type === 'config').at(-1).session, { ttsLanguage: 'en-US', transcriptionLanguage: 'en-US' });
  assert.equal(texts(sent).at(-1).lang, 'en-US');
  await conn.handle({ type: 'dtmf', digit: '1' });
  assert.equal(conn.session.lang, 'id');
  await conn.handle({ type: 'dtmf', digit: '0' });
  timers.runAll();
  const end = sent.find((m) => m.type === 'end');
  assert.equal(JSON.parse(end.handoffData).reason, 'caller_pressed_0');
});

test('caller saying goodbye ends the call politely', async () => {
  const { conn, sent, timers } = setup();
  await conn.handle({ type: 'prompt', voicePrompt: 'aku ditawari kerja', lang: 'id', last: true });
  await conn.handle({ type: 'prompt', voicePrompt: 'oke makasih ya', lang: 'id', last: true });
  timers.runAll();
  assert.match(spoken(sent), /Terima kasih sudah cek dulu/);
  assert.ok(sent.some((m) => m.type === 'end'));
});

test('reconnect keeps the conversation and sends on the new socket', async () => {
  const { conn } = setup();
  await conn.handle({ type: 'prompt', voicePrompt: 'aku ditawari kerja', lang: 'id', last: true });
  const second = [];
  conn.attach((m) => second.push(m));
  await conn.handle({ type: 'setup', callSid: 'CA1', connectionType: 'reconnect' });
  await conn.handle({ type: 'prompt', voicePrompt: 'disuruh top up dulu lewat telegram', lang: 'id', last: true });
  assert.equal(conn.session.turn, 2);
  assert.ok(second.length > 0);
});

test('unknown and error messages are handled without throwing', async () => {
  const { conn } = setup();
  await conn.handle({ type: 'info', foo: 1 });
  await conn.handle({ type: 'error', description: 'x' });
  await conn.handle(null);
});

test('Indonesian caller mislabelled en-US by STT: reply stays id-ID, no language switch', async () => {
  const { conn, sent } = setup();
  await conn.handle({ type: 'prompt', voicePrompt: 'Saya dapat tawaran kerja lewat WhatsApp, disuruh bayar biaya pendaftaran dulu', lang: 'en-US', last: true });
  assert.equal(texts(sent).find((m) => m.lang).lang, 'id-ID');
  assert.equal(sent.filter((m) => m.type === 'config').length, 0);
});
