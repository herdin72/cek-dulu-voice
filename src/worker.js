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
let lastDebug = 0;

const log = (o) => console.log(JSON.stringify(o));
let lastProbe = 0; // /health?deep=1 runs at most once per 30 s per isolate (no quota burn)

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const publicHost = env.PUBLIC_HOST || url.host;

    if (url.pathname === '/health') {
      if (url.searchParams.get('deep') === '1' && env.GEMINI_API_KEY && Date.now() - lastProbe > 30_000) {
        lastProbe = Date.now();
        return Response.json(await geminiProbe(env));
      }
      return Response.json({ ok: true, llm: env.GEMINI_API_KEY ? 'gemini' : 'rules' });
    }

    if (url.pathname.startsWith('/debug/') && env.DEBUG_TOKEN && url.searchParams.get('t') === env.DEBUG_TOKEN) {
      if (url.pathname === '/debug/calls') return env.CALLS.get(env.CALLS.idFromName('__debuglog')).fetch('https://do/__read');
      if (Date.now() - lastDebug < 10_000) return new Response('wait', { status: 429 });
      lastDebug = Date.now();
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
    this.events = [];
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/__relaytest') return Response.json(await relaySelfTest(this.env, Math.min(10000, Number(url.searchParams.get('gap')) || 0), url.searchParams.get('noint') === '1'));
    if (url.pathname === '/__selftest') return Response.json(await llmSelfTest(this.env, Number(url.searchParams.get('ftms')) || 2500, url.searchParams.get('th') || 'minimal', url.searchParams.get('m') || undefined));
    if (url.pathname === '/__append') {
      const list = (await this.state.storage.get('calls')) || [];
      list.push(await request.json());
      await this.state.storage.put('calls', list.slice(-10));
      return new Response('ok');
    }
    if (url.pathname === '/__read') return Response.json((await this.state.storage.get('calls')) || []);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    const t0 = Date.now();
    const dlog = (o) => {
      log(o);
      if (this.events.length < 80) {
        const e = { ...o, at: Date.now() - t0 };
        for (const k of Object.keys(e)) if (typeof e[k] === 'string') e[k] = e[k].slice(0, 120);
        this.events.push(e);
      }
    };
    let reply = null; // one debug entry per spoken reply instead of one per token
    const send = (obj) => {
      if (obj && obj.type === 'text') {
        if (!reply && obj.token) { reply = { event: 'reply', at: Date.now() - t0, text: '' }; if (this.events.length < 80) this.events.push(reply); }
        if (reply && obj.token && reply.text.length < 160) reply.text = (reply.text + obj.token).slice(0, 160);
        if (obj.last) reply = null;
      }
      if (obj && obj.type === 'end' && this.events.length < 80) this.events.push({ event: 'end_call', at: Date.now() - t0 });
      server.send(JSON.stringify(obj));
    };
    if (this.conn) this.conn.attach(send); // reconnect of the same call
    else this.conn = new RelayConnection({ llm: llmFromEnv(this.env, { log: dlog }), send, log: dlog });
    const conn = this.conn;
    server.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg && msg.type === 'setup') this.state.waitUntil?.(geminiWarmup(this.env));
      if (msg && msg.type === 'interrupt') reply = null;
      if (msg && msg.type === 'prompt' && msg.last !== false && this.events.length < 80) this.events.push({ event: 'prompt', at: Date.now() - t0, lang: msg.lang, text: String(msg.voicePrompt || '').slice(0, 60) });
      conn.handle(msg).catch((e) => dlog({ event: 'handle_failed', reason: String(e.message || e).slice(0, 80) }));
    });
    server.addEventListener('close', () => {
      conn.cancelReply();
      let colo = request.cf && request.cf.colo;
      const rec = { when: new Date().toISOString(), colo: colo || null, events: this.events };
      this.state.waitUntil?.(this.env.CALLS.get(this.env.CALLS.idFromName('__debuglog')).fetch('https://do/__append', { method: 'POST', body: JSON.stringify(rec) }).catch(() => {}));
    });
    return new Response(null, { status: 101, webSocket: client });
  }
}
