// Cloudflare Workers entry (free plan): a Worker answers the Twilio webhook and routes each
// call's WebSocket to a SQLite-backed Durable Object named after the CallSid, so a reconnect
// (applicationReconnect) lands on the same object and keeps the conversation state.
// Secrets (set by the project owner with `wrangler secret put`): GEMINI_API_KEY, TWILIO_AUTH_TOKEN.

import { RelayConnection } from './relay.js';
import { twiml, wsUrl } from './twiml.js';
import { validateTwilio } from './signature.js';
import { llmFromEnv, geminiProbe } from './gemini.js';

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

export class CallRelay {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.conn = null;
  }

  async fetch() {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    const send = (obj) => server.send(JSON.stringify(obj));
    if (this.conn) this.conn.attach(send); // reconnect of the same call
    else this.conn = new RelayConnection({ llm: llmFromEnv(this.env, { log }), send, log });
    const conn = this.conn;
    server.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      conn.handle(msg).catch((e) => log({ event: 'handle_failed', reason: String(e.message || e).slice(0, 80) }));
    });
    server.addEventListener('close', () => conn.cancelReply());
    return new Response(null, { status: 101, webSocket: client });
  }
}
