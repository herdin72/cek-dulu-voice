import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { createServer } from '../src/server.js';
import { twiml, xmlEscape } from '../src/twiml.js';
import { twilioSignature, validateTwilio } from '../src/signature.js';

const TOKEN = 'test_auth_token_not_real';

test('signature matches Node HMAC-SHA1 over URL + sorted params', async () => {
  const url = 'https://example.com/twiml';
  const params = { To: '+15550001', CallSid: 'CA1', From: '+15550002' };
  const data = url + 'CallSidCA1' + 'From+15550002' + 'To+15550001';
  const expected = crypto.createHmac('sha1', TOKEN).update(data).digest('base64');
  assert.equal(await twilioSignature(TOKEN, url, params), expected);
  assert.equal(await validateTwilio({ authToken: TOKEN, signature: expected, url, params }), true);
  assert.equal(await validateTwilio({ authToken: TOKEN, signature: 'bad', url, params }), false);
  assert.equal(await validateTwilio({ authToken: TOKEN, signature: undefined, url, params }), false);
  assert.equal(await validateTwilio({ authToken: '', signature: undefined, url }), true);
});

test('TwiML uses Deepgram + ElevenLabs for multi-language, reconnect and per-call wss URL', () => {
  const x = twiml({ publicHost: 'example.com', callSid: 'CA123' });
  assert.match(x, /url="wss:\/\/example\.com\/ws\?callSid=CA123"/);
  assert.match(x, /transcriptionLanguage="id-ID"/);
  assert.match(x, /transcriptionProvider="Deepgram"/);
  assert.match(x, /ttsProvider="ElevenLabs"/);
  assert.match(x, /applicationReconnect="true"/);
  assert.match(x, /interruptible="any"/);
  assert.match(x, /<Language code="en-US"/);
  assert.equal(xmlEscape('a&b"<'), 'a&amp;b&quot;&lt;');
});

function listen(env) {
  const server = createServer({ env, log: () => {}, relayOptions: { silenceMs: 0 } }).listen(0);
  return new Promise((r) => server.once('listening', () => r(server)));
}

test('webhook returns TwiML only with a valid Twilio signature when a token is set', async () => {
  const server = await listen({ PUBLIC_HOST: 'example.com', TWILIO_AUTH_TOKEN: TOKEN });
  const base = `http://localhost:${server.address().port}`;
  const body = 'CallSid=CA9&From=%2B15550002';
  const bad = await fetch(`${base}/twiml`, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(bad.status, 403);
  const sig = await twilioSignature(TOKEN, 'https://example.com/twiml', { CallSid: 'CA9', From: '+15550002' });
  const good = await fetch(`${base}/twiml`, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig } });
  assert.equal(good.status, 200);
  assert.match(await good.text(), /callSid=CA9/);
  server.close();
});

test('websocket handshake rejects an unsigned connection when a token is set', async () => {
  const server = await listen({ PUBLIC_HOST: 'example.com', TWILIO_AUTH_TOKEN: TOKEN });
  const port = server.address().port;
  const ws = new WebSocket(`ws://localhost:${port}/ws?callSid=CA1`);
  const err = await new Promise((r) => ws.once('error', r));
  assert.match(String(err.message), /403/);
  const sig = await twilioSignature(TOKEN, 'wss://example.com/ws?callSid=CA1');
  const ok = new WebSocket(`ws://localhost:${port}/ws?callSid=CA1`, { headers: { 'X-Twilio-Signature': sig } });
  await new Promise((r, j) => { ok.once('open', r); ok.once('error', j); });
  ok.close();
  server.close();
});

test('end-to-end over WebSocket: streamed reply, then a reconnect resumes the same call', async () => {
  const server = await listen({ PUBLIC_HOST: 'example.com' });
  const port = server.address().port;
  const talk = async (prompt) => {
    const ws = new WebSocket(`ws://localhost:${port}/ws?callSid=CA_e2e`);
    await new Promise((r) => ws.once('open', r));
    const got = [];
    const done = new Promise((resolve) => ws.on('message', (raw) => {
      const m = JSON.parse(raw); got.push(m);
      if (m.type === 'text' && m.last) resolve();
    }));
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA_e2e' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: prompt, lang: 'id', last: true }));
    await done;
    ws.close();
    return got;
  };
  const first = await talk('aku ditawari kerja online');
  assert.equal(first[0].lang, 'id-ID');
  await new Promise((r) => setTimeout(r, 30));
  await talk('disuruh top up dulu lewat telegram, kerja like video');
  assert.equal(server.calls.get('CA_e2e').conn.session.turn, 2, 'same session after reconnect');
  for (const { timer } of server.calls.values()) clearTimeout(timer);
  server.close();
});

test('health endpoint reports which brain is active without exposing secrets', async () => {
  const server = await listen({ GEMINI_API_KEY: 'k-not-real' });
  const r = await fetch(`http://localhost:${server.address().port}/health`);
  const txt = await r.text();
  assert.match(txt, /gemini/);
  assert.ok(!txt.includes('k-not-real'));
  server.close();
});
