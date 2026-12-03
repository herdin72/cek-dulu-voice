# Cek Dulu: a phone hotline that checks scams before you pay

**Cek Dulu** ("check first" in Indonesian) is a bilingual voice agent you can simply call. Tell it about the job offer, chat message or "investment" that feels off, in Indonesian or English, and in under a minute it tells you whether it looks like a scam, which red flags it heard, and one safe next step.

Built for the **Twilio Voice AI Hackathon, Track 1 (Voice AI Agent)** with **Twilio ConversationRelay** and **Google Gemini**.

> Call the demo line: **+1 XXX XXX XXXX** (number added once the Twilio account is live)

## Why

Online task scams ("like videos for Rp500k a day, just top up first"), fake couriers and fake bank staff asking for OTP codes are everywhere in Indonesia. Many targets are first-time internet users, older relatives, or people who are more comfortable talking than typing into a chatbot. A phone call is the one interface everyone already knows. Cek Dulu gives them a calm second opinion before they send money.

## What it does

- **Talks like a person, on a normal phone call.** Short spoken answers, at most two clarifying questions, then a verdict: *likely scam*, *unclear* or *looks okay*.
- **Switches language mid-call.** Speech-to-text runs in automatic multi-language mode, and every reply is spoken in the caller's current language (Indonesian or English). Keypad 1 = Indonesian, 2 = English.
- **Handles interruptions properly.** When the caller talks over the agent, the reply stops at once, the unfinished LLM request is cancelled, and the conversation history keeps only the words the caller actually heard, so the agent never "remembers" saying things it didn't.
- **Never asks for secrets.** Any run of four or more digits (OTP, PIN, card or ID numbers) is removed before it is stored or sent to the model. Instead the agent cuts in with a safety line: don't read that number to anyone, including me.
- **Hybrid brain.** A transparent rule-based detector (upfront fees, paid "tasks", stranger on Telegram/WhatsApp, urgency, OTP requests, impersonation) scores each call and feeds its findings to Gemini as context. If Gemini is slow or unavailable, the same rules answer instead, so the caller never hears dead air.
- **Polite endings.** A gentle nudge after silence, then a goodbye; press 0 or say goodbye to end. The call ends with handoff data (reason, risk level, number of turns), with no transcript stored.

## Architecture

```
Caller ──PSTN──> Twilio number ──webhook──> /twiml  (Cloudflare Worker)
                       │                         returns <Connect><ConversationRelay>
                       │
                       └── ConversationRelay (Deepgram STT "multi", ElevenLabs TTS)
                                 │  JSON over WebSocket (wss://.../ws?callSid=...)
                                 ▼
                     Durable Object "CallRelay" (one per call)
                       RelayConnection: prompt / interrupt / dtmf / setup(reconnect)
                       CekDuluSession: rules + history + language
                                 │  streaming SSE
                                 ▼
                     Gemini (gemini-3.5-flash-lite, streamGenerateContent)
```

| File | Role |
| --- | --- |
| `src/agent.js` | Red-flag rules, risk score, prompts, conversation session, offline fallback agent |
| `src/gemini.js` | Streaming Gemini adapter: SSE parsing, first-token timeout, abort on interrupt, 429 cool-down, fallback |
| `src/relay.js` | ConversationRelay protocol handler: streaming text tokens, per-reply language, interruptions, silence timer, keypad, number redaction, reconnect |
| `src/twiml.js` | TwiML with Deepgram + ElevenLabs (required for `multi` language detection), `<Language>` entries for id-ID and en-US, speech hints |
| `src/signature.js` | `X-Twilio-Signature` validation (Web Crypto), for the webhook and the WebSocket handshake |
| `src/worker.js` | Cloudflare Workers entry + Durable Object (free plan) |
| `src/server.js` | Plain Node server (local dev or any VM) with the same behaviour |

### Latency choices

- Tokens are streamed to Twilio as soon as Gemini produces them (SSE), not after the full answer; the first token carries the reply language.
- `gemini-3.5-flash-lite` with minimal thinking and a 160-token cap. One live test from Indonesia: first streamed event after about 1.2 s, full reply in about 1.4 s.
- First-token timeout of 2.5 s: if Gemini has not started speaking by then, the rule-based answer is spoken instead.
- Short system prompt and history capped at 12 turns.
- STT speech hints for words phone recognition often misses (OTP, Telegram, top up, DANA, OVO, GoPay, pinjol).

### Interruption choices

- `interruptible="any"`, `welcomeGreetingInterruptible="any"`, `ignoreBackchannel="true"` (so "mm-hmm" does not cut the agent off).
- On an `interrupt` message: abort the in-flight Gemini request, stop sending tokens, trim the last agent turn to `utteranceUntilInterrupt`, and tell the model it was interrupted.
- A new final `prompt` while a reply is still streaming also cancels the old reply.
- `applicationReconnect="true"` plus a Durable Object per CallSid: if the WebSocket drops, the call reconnects to the same conversation state.

## Run it locally (no Twilio account needed)

```bash
npm install
npm test          # 36 tests: rules, Gemini adapter (mocked), protocol, interruptions, signatures, WebSocket end to end
npm run mockcall  # a fake caller tells a scam story over the real WebSocket protocol
```

With a Gemini key in the environment, `npm run mockcall` uses Gemini; without one it uses the rule-based agent.

## Deploy (free)

The recommended host is **Cloudflare Workers Free** with a SQLite-backed Durable Object: it supports WebSockets, does not sleep, and needs no card. See [docs/HOSTING.md](docs/HOSTING.md) for the limits we checked and the step-by-step setup.

Secrets are never in this repository. Set them on the host:

```bash
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put TWILIO_AUTH_TOKEN
npx wrangler deploy
```

Then point the Twilio number's "A call comes in" webhook to `https://<your-worker>.workers.dev/twiml` (HTTP POST).

## Safety and privacy

- No call recordings and no transcripts are stored. Logs contain only events and timings (for example `first_token ms`), never what the caller said.
- Long numbers are redacted before they reach memory or the model.
- Cek Dulu gives a second opinion, not legal or financial advice. If money is already lost, it tells the caller to contact their bank and the official report channel.

## License

[MIT](LICENSE)
