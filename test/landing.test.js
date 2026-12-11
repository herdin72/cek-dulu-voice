import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';

const env = { TWILIO_AUTH_TOKEN: 'test-token' };

test('GET / serves the landing page with the call link', async () => {
  const res = await worker.fetch(new Request('https://example.test/'), env);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  assert.match(html, /Cek Dulu — call before you pay/);
  assert.match(html, /href="tel:\+18392443527"/);
  assert.match(html, /\+1 \(839\) 244-3527/);
  assert.match(html, /OTP/);
  assert.doesNotMatch(html, /<script|https?:\/\/[^"]*\.(js|css)"/);
});

test('POST / is not the landing page, and /twiml still needs a signature', async () => {
  const post = await worker.fetch(new Request('https://example.test/', { method: 'POST' }), env);
  assert.equal(post.status, 404);
  const tw = await worker.fetch(new Request('https://example.test/twiml', { method: 'POST', body: 'CallSid=CA1' }), env);
  assert.equal(tw.status, 403);
});
