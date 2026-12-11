// Cloudflare Workers entry (free plan): a Worker answers the Twilio webhook and routes each
// call's WebSocket to a SQLite-backed Durable Object named after the CallSid, so a reconnect
// (applicationReconnect) lands on the same object and keeps the conversation state.
// Secrets (set by the project owner with `wrangler secret put`): GEMINI_API_KEY, TWILIO_AUTH_TOKEN.

import { RelayConnection } from './relay.js';
import { twiml, wsUrl } from './twiml.js';
import { validateTwilio } from './signature.js';
import { geminiWarmup, llmFromEnv, geminiProbe, createGeminiLLM, BACKUP_MODEL } from './gemini.js';
import { RelayConnection as Relay2 } from './relay.js';
import { CekDuluSession } from './agent.js';
import { landingPage } from './landing.js';
let lastDebug = 0;

const log = (o) => console.log(JSON.stringify(o));
let lastProbe = 0; // /health?deep=1 runs at most once per 30 s per isolate (no quota burn)

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const publicHost = env.PUBLIC_HOST || url.host;

    if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
      return new Response(request.method === 'HEAD' ? null : landingPage(), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
      });
    }

    if (url.pathname === '/health') {
      if (url.searchParams.get('deep') === '1' && env.GEMINI_API_KEY && Date.now() - lastProbe > 30_000) {
        lastProbe = Date.now();
        return Response.json(await geminiProbe(env));
      }
      return Response.json({ ok: true, llm: env.GEMINI_API_KEY ? 'gemini' : 'rules' });
    }

    if (url.pathname.startsWith('/debug/') && env.DEBUG_TOKEN && url.searchParams.get('t') === env.DEBUG_TOKEN) {
      // Call transcripts are no longer stored; this only wipes entries left by older versions.
      if (url.pathname === '/debug/calls') return env.CALLS.get(env.CALLS.idFromName('__debuglog')).fetch('https://do/__wipe');
      if (Date.now() - lastDebug < 10_000) return new Response('wait', { status: 429 });
      lastDebug = Date.now();
      if (url.pathname === '/debug/notes') {
        const sid = url.searchParams.get('sid') || '';
        if (!/^AC[0-9a-f]{32}$/.test(sid)) return new Response('bad', { status: 400 });
        const c = url.searchParams.get('call') || '';
        if (/^CA[0-9a-f]{32}$/.test(c)) {
          const rc = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls/${c}.json`, { headers: { Authorization: 'Basic ' + btoa(`${sid}:${env.TWILIO_AUTH_TOKEN}`) } });
          const jc = await rc.json().catch(() => ({}));
          return Response.json({ status: jc.status, duration: jc.duration, start: jc.start_time, end: jc.end_time, price: jc.price, answered_by: jc.answered_by });
        }
        const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Notifications.json?PageSize=5`, {
          headers: { Authorization: 'Basic ' + btoa(`${sid}:${env.TWILIO_AUTH_TOKEN}`) },
        });
        const j = await r.json().catch(() => ({}));
        return Response.json((j.notifications || []).map((n) => ({ d: n.date_created, call: n.call_sid, code: n.error_code, msg: decodeURIComponent((n.message_text || '').replace(/\+/g, ' ')).slice(0, 400) })));
      }
      if (url.pathname === '/debug/dial' && request.method === 'POST') {
        const sid = url.searchParams.get('sid') || '';
        const to = url.searchParams.get('to') || '';
        const from = url.searchParams.get('from') || '';
        if (!/^AC[0-9a-f]{32}$/.test(sid) || !/^\+\d{8,15}$/.test(to) || !/^\+\d{8,15}$/.test(from)) return new Response('bad params', { status: 400 });
        const body = new URLSearchParams({ To: to, From: from, Url: `https://${publicHost}/twiml`, Method: 'POST' });
        const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`, {
          method: 'POST',
          headers: { Authorization: 'Basic ' + btoa(`${sid}:${env.TWILIO_AUTH_TOKEN}`), 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
        });
        const j = await r.json().catch(() => ({}));
        return Response.json({ status: r.status, call_status: j.status, call_sid: j.sid, error: j.message, code: j.code });
      }
      if (url.pathname === '/debug/llm-test') return Response.json(await llmSelfTest(env));
      if (url.pathname === '/debug/relay-test') {
        const hint = url.searchParams.get('hint') || undefined;
        const stub = env.CALLS.get(env.CALLS.idFromName('__relaytest_' + (hint || 'none')), hint ? { locationHint: hint } : undefined);
        return stub.fetch('https://do/__relaytest?gap=' + (url.searchParams.get('gap') || '0') + '&noint=' + (url.searchParams.get('noint') || '0'));
      }
      if (url.pathname === '/debug/do-test') {
        const hint = url.searchParams.get('hint') || undefined;
        const stub = env.CALLS.get(env.CALLS.idFromName('__selftest_' + (hint || 'none')), hint ? { locationHint: hint } : undefined);
        return stub.fetch('https://do/__selftest?' + url.searchParams.toString());
      }
    }

    if (url.pathname === '/twiml') {
      const raw = request.method === 'POST' ? await request.text() : '';
      const params = Object.fromEntries(new URLSearchParams(raw));
      const ok = await validateTwilio({
        authToken: env.TWILIO_AUTH_TOKEN,
        signature: request.headers.get('x-twilio-signature'),
        url: `https://${publicHost}${url.pathname}${url.search}`,
        params,
      });
      if (!ok) return new Response('forbidden', { status: 403 });
      return new Response(twiml({ publicHost, callSid: params.CallSid, env }), { headers: { 'Content-Type': 'text/xml' } });
    }

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
      const callSid = url.searchParams.get('callSid') || '';
      const ok = await validateTwilio({
        authToken: env.TWILIO_AUTH_TOKEN,
        signature: request.headers.get('x-twilio-signature'),
        url: wsUrl(publicHost, callSid || undefined),
      });
      if (!ok) return new Response('forbidden', { status: 403 });
      const id = callSid ? env.CALLS.idFromName(callSid) : env.CALLS.newUniqueId();
      return env.CALLS.get(id).fetch(request);
    }

    return new Response('not found', { status: 404 });
  },
};

async function llmSelfTest(env, ftms = 2500, thinking = 'minimal', model) {
  const events = [];
  const t0 = Date.now();
  const llm = createGeminiLLM({ apiKey: env.GEMINI_API_KEY, backupModel: model ? null : BACKUP_MODEL, model: model || env.GEMINI_MODEL || undefined, firstTokenMs: ftms, totalMs: ftms + 8000, thinking: thinking === 'none' ? null : thinking, log: (e) => events.push({ ...e, at: Date.now() - t0 }), fallback: async function* () { yield '[FALLBACK]'; } });
  const s = new CekDuluSession({ llm });
  const turns = [];
  for (const u of ['Saya dapat tawaran dari WhatsApp tentang kerjaan, tetapi harus bayar uang pendaftaran dulu. Gimana menurutmu?', 'Tapi kira-kira beneran atau enggak kerjaan kalau ditawarin lewat WhatsApp?']) {
    const st = Date.now(); let first = null; let text = '';
    for await (const tok of s.respond(u, 'id-ID', {})) { if (first === null) first = Date.now() - st; text += tok; }
    turns.push({ firstMs: first, totalMs: Date.now() - st, text: text.slice(0, 300) });
  }
  let loc = '';
  try { const tr = await (await fetch('https://www.cloudflare.com/cdn-cgi/trace')).text(); loc = (tr.match(/^(colo|loc)=.*$/gm) || []).join(' '); } catch {}
  return { loc, model: model || env.GEMINI_MODEL || 'default', turns, events };
}

// Replays call 4's script through the SAME RelayConnection + session + live Gemini code a real
// call uses (warm-up, interrupt, end detection), without placing a phone call.
async function relaySelfTest(env, gapMs = 0, noInt = false) {
  const t0 = Date.now();
  const events = [];
  const out = [];
  const log = (e) => events.push({ ...e, at: Date.now() - t0 });
  const timers = { setTimeout: (f) => { f(); return 1; }, clearTimeout: () => {} };
  const conn = new Relay2({ llm: llmFromEnv(env, { log }), send: (m) => out.push({ ...m, at: Date.now() - t0 }), log, timers, silenceMs: 0, endDelayMs: 0 });
  await conn.handle({ type: 'setup', callSid: 'CAselftest' });
  await geminiWarmup(env);
  const turns = [];
  const script = [
    { type: 'prompt', voicePrompt: 'Saya menerima tawaran pekerjaan dari WhatsApp, tetapi saya harus daftar terlebih dahulu menggunakan uang atau bayar terlebih dahulu.', lang: 'id-ID' },
    { type: 'interrupt', utteranceUntilInterrupt: '', durationUntilInterruptMs: 4000 },
    { type: 'prompt', voicePrompt: 'Oke, terus langkah selanjutnya kira-kira aku harus gimana? Cari lagi kah atau diem aja?', lang: 'id-ID' },
    { type: 'prompt', voicePrompt: 'Cukup segitu aja.', lang: 'id-ID' },
  ];
  for (const msg of script) {
    if (noInt && msg.type === 'interrupt') continue;
    const n = out.length; const st = Date.now();
    await conn.handle(msg);
    if (msg.type !== 'prompt') continue;
    if (gapMs && turns.length) await new Promise((r) => setTimeout(r, gapMs));
    const toks = out.slice(n).filter((m) => m.type === 'text');
    const first = toks.find((m) => m.token);
    turns.push({ said: msg.voicePrompt.slice(0, 50), firstMs: first ? first.at - (st - t0) : null, reply: toks.map((m) => m.token).join('').slice(0, 220), ended: out.slice(n).some((m) => m.type === 'end') });
  }
  return { model: env.GEMINI_MODEL || 'default', turns, events: events.filter((e) => e.event !== 'first_token') };
}

export class CallRelay {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.conn = null;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/__relaytest') return Response.json(await relaySelfTest(this.env, Math.min(10000, Number(url.searchParams.get('gap')) || 0), url.searchParams.get('noint') === '1'));
    if (url.pathname === '/__selftest') return Response.json(await llmSelfTest(this.env, Number(url.searchParams.get('ftms')) || 2500, url.searchParams.get('th') || 'minimal', url.searchParams.get('m') || undefined));
    if (url.pathname === '/__wipe') {
      const old = (await this.state.storage.get('calls')) || [];
      await this.state.storage.deleteAll();
      return Response.json({ wiped: old.length, stored: 0 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    // Only operational events go to the Workers log; caller speech and replies are never stored.
    const dlog = (o) => log(o);
    const send = (obj) => server.send(JSON.stringify(obj));
    if (this.conn) this.conn.attach(send); // reconnect of the same call
    else this.conn = new RelayConnection({ llm: llmFromEnv(this.env, { log: dlog }), send, log: dlog });
    const conn = this.conn;
    server.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg && msg.type === 'setup') this.state.waitUntil?.(geminiWarmup(this.env));
      conn.handle(msg).catch((e) => dlog({ event: 'handle_failed', reason: String(e.message || e).slice(0, 80) }));
    });
    server.addEventListener('close', () => conn.cancelReply());
    return new Response(null, { status: 101, webSocket: client });
  }
}
