import test from 'node:test';
import assert from 'node:assert/strict';
import { CekDuluSession, scoreRisk, detectLang, riskContext, MAX_HISTORY } from '../src/agent.js';

test('risk scoring flags a classic task scam as high', () => {
  const r = scoreRisk('orang asing di telegram, kerja like video, harus top up dulu 100 ribu');
  assert.equal(r.level, 'high');
  assert.ok(r.hits.some((h) => h.id === 'upfront_fee'));
});

test('harmless story stays low', () => {
  assert.equal(scoreRisk('my aunt invited me to lunch on sunday').level, 'low');
});

test('impersonation and OTP requests are flagged', () => {
  const r = scoreRisk('someone claims to be from the bank and wants my OTP');
  assert.equal(r.level, 'high');
  assert.ok(r.hits.some((h) => h.id === 'credentials'));
  assert.ok(r.hits.some((h) => h.id === 'impersonation'));
});

test('language detection follows hint first, then text', () => {
  assert.equal(detectLang('hello there', 'id'), 'id');
  assert.equal(detectLang('saya mau tanya dong', 'en-US'), 'en');
  assert.equal(detectLang('saya mau tanya dong'), 'id');
  assert.equal(detectLang('is this a scam?'), 'en');
});

test('session asks a question first, then gives a verdict', async () => {
  const s = new CekDuluSession();
  let a = ''; for await (const t of s.respond('aku ditawari kerja online')) a += t;
  assert.match(a, /\?/);
  let b = ''; for await (const t of s.respond('disuruh top up dulu lewat telegram, kerja like video')) b += t;
  assert.match(b, /penipuan/);
});

test('interrupt keeps only what the caller heard and marks it', async () => {
  const s = new CekDuluSession();
  for await (const _ of s.respond('aku ditawari kerja online')) { /* drain */ }
  s.interrupt('Oke, aku catat.');
  assert.equal(s.history.at(-1).text, 'Oke, aku catat.');
  assert.equal(s.history.at(-1).interrupted, true);
  assert.equal(s.interruptedAt, 'Oke, aku catat.');
});

test('interrupt before anything was heard drops the agent turn', async () => {
  const s = new CekDuluSession();
  for await (const _ of s.respond('halo')) { /* drain */ }
  s.interrupt('');
  assert.equal(s.history.at(-1).role, 'caller');
});

test('aborting mid-reply stops streaming and keeps the partial turn', async () => {
  const s = new CekDuluSession();
  const ac = new AbortController();
  let n = 0;
  for await (const _ of s.respond('aku ditawari kerja online', 'id', { signal: ac.signal })) { if (++n === 3) ac.abort(); }
  assert.equal(n, 3);
  assert.ok(s.history.at(-1).text.length > 0);
});

test('history is capped to keep prompts small', async () => {
  const s = new CekDuluSession();
  for (let i = 0; i < 20; i++) for await (const _ of s.respond(`pesan ${i}`)) { /* drain */ }
  assert.ok(s.history.length <= MAX_HISTORY + 1);
});

test('keypad language choice locks the language', async () => {
  const s = new CekDuluSession();
  s.setLanguage('en');
  let a = ''; for await (const t of s.respond('aku ditawari kerja online', 'id')) a += t;
  assert.equal(s.lang, 'en');
  assert.match(a, /How did they contact you/);
});

test('model gets the rule-based flags as context', async () => {
  let seen;
  const spy = async function* (o) { seen = o; yield 'ok'; };
  const s = new CekDuluSession({ llm: spy });
  for await (const _ of s.respond('orang asing di telegram minta OTP')) { /* drain */ }
  assert.match(seen.context, /risk (medium|high)/);
  assert.equal(seen.history.at(-1).role, 'caller');
  assert.match(riskContext(scoreRisk(''), 'en'), /no red flags/);
});
