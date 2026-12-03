// Node HTTP + WebSocket server for Twilio ConversationRelay (local dev, Render, any VM).
//  POST /twiml   Twilio voice webhook -> <Connect><ConversationRelay> TwiML
//  WS   /ws      ConversationRelay message protocol (handled by RelayConnection)
//  GET  /health  uptime check
// Secrets come from environment variables only: GEMINI_API_KEY, TWILIO_AUTH_TOKEN.

import http from 'node:http';
import { WebSocketServer } from 'ws';
import { RelayConnection } from './relay.js';
import { twiml, wsUrl } from './twiml.js';
import { validateTwilio } from './signature.js';
import { llmFromEnv } from './gemini.js';

const RECONNECT_GRACE_MS = 60_000;

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e5) req.destroy(); });
    req.on('end', () => resolve(data));
  });
}

const jsonLog = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o }));

export function createServer({ env = process.env, llm, log = jsonLog, relayOptions = {} } = {}) {
  const publicHost = env.PUBLIC_HOST || 'localhost';
  const authToken = env.TWILIO_AUTH_TOKEN || '';
  const model = llm || llmFromEnv(env, { log });
  const calls = new Map(); // callSid -> { conn, timer } so applicationReconnect resumes state

  const server = http.createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/twiml') {
      const raw = req.method === 'POST' ? await readBody(req) : '';
      const params = Object.fromEntries(new URLSearchParams(raw));
      const ok = await validateTwilio({
        authToken,
        signature: req.headers['x-twilio-signature'],
        url: `https://${publicHost}${req.url}`,
        params,
      });
      if (!ok) { res.writeHead(403); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      return res.end(twiml({ publicHost, callSid: params.CallSid, env }));
    }
    if (path === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, llm: env.GEMINI_API_KEY ? 'gemini' : 'rules' }));
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', async (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws') return socket.destroy();
    const callSid = url.searchParams.get('callSid') || '';
    const ok = await validateTwilio({
      authToken,
      signature: req.headers['x-twilio-signature'],
      url: wsUrl(publicHost, callSid || undefined),
    });
    if (!ok) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return socket.destroy(); }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, callSid));
  });

  wss.on('connection', (ws, callSid) => {
    const send = (obj) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };
    let entry = callSid && calls.get(callSid);
    if (entry) {
      clearTimeout(entry.timer);
      entry.conn.attach(send);
    } else {
      entry = { conn: new RelayConnection({ llm: model, send, log, ...relayOptions }) };
      if (callSid) calls.set(callSid, entry);
    }
    const conn = entry.conn;
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      conn.handle(msg).catch((e) => log({ event: 'handle_failed', reason: String(e.message || e).slice(0, 80) }));
    });
    ws.on('close', () => {
      conn.cancelReply();
      if (!callSid) return conn.close();
      // Keep the call state briefly in case Twilio reconnects the same call.
      entry.timer = setTimeout(() => { conn.close(); calls.delete(callSid); }, RECONNECT_GRACE_MS);
      entry.timer.unref?.();
    });
  });

  server.calls = calls;
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 8080);
  createServer().listen(port, () => jsonLog({ event: 'listening', port, llm: process.env.GEMINI_API_KEY ? 'gemini' : 'rules' }));
}
