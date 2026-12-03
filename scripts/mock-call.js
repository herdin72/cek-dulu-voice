// Fake ConversationRelay caller: plays a scripted scam story against the local server
// (rule-based agent unless GEMINI_API_KEY is set) and prints the conversation.
import WebSocket from 'ws';
import { createServer } from '../src/server.js';

const script = [
  { lang: 'id', text: 'Halo, aku tiba-tiba dichat orang di Telegram, katanya ada kerjaan like video dapat 500 ribu per hari.' },
  { lang: 'id', text: 'Terus aku disuruh top up dulu 100 ribu biar akunnya aktif, harus sekarang juga katanya.' },
  { lang: 'en', text: 'Wait, can you say that in English for my friend?' },
];

const server = createServer({ env: { ...process.env, TWILIO_AUTH_TOKEN: '' }, log: () => {}, relayOptions: { silenceMs: 0 } }).listen(0, () => {
  const ws = new WebSocket(`ws://localhost:${server.address().port}/ws?callSid=CA_mock`);
  let buf = '';
  let i = 0;
  let t0 = 0;
  const next = () => {
    if (i >= script.length) { ws.close(); server.close(); return; }
    const s = script[i++];
    console.log(`\nCALLER: ${s.text}`);
    t0 = Date.now();
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: s.text, lang: s.lang, last: true }));
  };
  ws.on('open', () => { ws.send(JSON.stringify({ type: 'setup', callSid: 'CA_mock' })); next(); });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type !== 'text') return;
    if (m.lang) console.log(`[reply language ${m.lang}, first token after ${Date.now() - t0} ms]`);
    buf += m.token;
    if (m.last) { console.log(`CEK DULU: ${buf}`); buf = ''; next(); }
  });
});
