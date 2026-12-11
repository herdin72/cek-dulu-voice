# Cek Dulu: a phone hotline that checks scams before you pay

**Cek Dulu** ("check first" in Indonesian) is a bilingual voice agent you can simply call. Tell it about the job offer, chat message or "investment" that feels off, in Indonesian or English, and in under a minute it tells you whether it looks like a scam, which red flags it heard, and one safe next step.

Built for the **Twilio Voice AI Hackathon, Track 1 (Voice AI Agent)** with **Twilio ConversationRelay** and **Google Gemini**.

> Call the demo line: **+1 (839) 244-3527** — Indonesian by default; press 2 for English, 0 to end the call. Free to call until judging ends (17 Feb 2027); your carrier's international rates may apply.

> Demo page: https://cek-dulu-voice.aibou72.workers.dev · Demo video: https://youtu.be/hqih4MBathM

## Why

Online task scams ("like videos for Rp500k a day, just top up first"), fake couriers and fake bank staff asking for OTP codes are everywhere in Indonesia. Many targets are first-time internet users, older relatives, or people who are more comfortable talking than typing into a chatbot. A phone call is the one interface everyone already knows. Cek Dulu gives them a calm second opinion before they send money.

## What it does

- **Talks like a person, on a normal phone call.** Short spoken answers, at most two clarifying questions, then a verdict: *likely scam*, *unclear* or *looks okay*.
- **Indonesian by default, English on request.** Calls start in Indonesian: speech recognition runs in id-ID and every reply is Indonesian unless the caller presses 2 or speaks clearly in English (four or more English words, no Indonesian words). Each reply carries its own language tag, so the voice follows the caller when they switch mid-call. Keypad 1 = Indonesian, 2 = English, 0 = end the call.
- **Handles interruptions properly.** When the caller talks over the agent, the reply stops at once, the unfinished LLM request is cancelled, and the conversation history keeps only the words the caller actually heard, so the agent never "remembers" saying things it didn't.
- **Never asks for secrets.** Any run of four or more digits (OTP, PIN, card or ID numbers) is removed before it is stored or sent to the model. Instead the agent cuts in with a safety line: don't read that number to anyone, including me.
- **Hybrid brain.** A transparent rule-based detector (upfront fees, paid "tasks", stranger on Telegram/WhatsApp, urgency, OTP requests, impersonation) scores each call and feeds its findings to Gemini as context. Gemini (`gemini-3.5-flash-lite` first, with `gemini-3.5-flash` racing in parallel if the first model is slow or rate-limited) writes the spoken reply. If Gemini is slow or unavailable, the same rules answer instead, so the caller never hears dead air — and a fallback answer never repeats a line the caller already heard.
- **Polite endings.** A gentle nudge after silence, then a goodbye; press 0 or say goodbye to end. The call ends with handoff data (reason, risk level, number of turns), with no transcript stored.

## Architecture

```
Caller ──PSTN──> Twilio number ──webhook──> /twiml  (Cloudflare Worker)
                       │                         returns <Connect><ConversationRelay>
                       │
                       └── ConversationRelay (Deepgram STT id-ID, ElevenLabs TTS, both languages declared)
                                 │  JSON over WebSocket (wss://.../ws?callSid=...)
                                 ▼
                     Durable Object "CallRelay" (one per call)
                       RelayConnection: prompt / interrupt / dtmf / setup(reconnect)
                       CekDuluSession: rules + history + language
                                 │  streaming SSE
                                 ▼
                     Gemini (gemini-3.5-flash-lite primary, gemini-3.5-flash hedge, streaming SSE)
```

| File | Role |
| --- | --- |
| `src/agent.js` | Red-flag rules, risk score, prompts, conversation session, offline fallback agent |
| `src/gemini.js` | Streaming Gemini adapter: SSE parsing, first-token timeout, abort on interrupt, 429 cool-down, fallback |
| `src/relay.js` | ConversationRelay protocol handler: streaming text tokens, per-reply language, interruptions, silence timer, keypad, number redaction, reconnect |
| `src/twiml.js` | TwiML with Deepgram nova-3-general + ElevenLabs TTS, `<Language>` entries for id-ID and en-US, fixed id-ID transcription, speech hints |
| `src/signature.js` | `X-Twilio-Signature` validation (Web Crypto), for the webhook and the WebSocket handshake |
| `src/worker.js` | Cloudflare Workers entry + Durable Object (free plan) |
| `src/server.js` | Plain Node server (local dev or any VM) with the same behaviour |

### Latency choices

- Tokens are streamed to Twilio as soon as Gemini produces them (SSE), not after the full answer; the first token carries the reply language.
- `gemini-3.5-flash-lite` is the primary model, with minimal thinking and a 160-token cap. If it has not started answering within 1.3 s, or returns 429/5xx, `gemini-3.5-flash` races in parallel and the first answer wins (flash measured 0.4–1.2 s first token in 10/10 probes; flash-lite sometimes stalls past 3.5 s under load). A single retry covers a 503 from flash-lite.
- First-token timeout of 3.5 s: if Gemini has not started speaking by then, the rule-based answer is spoken instead.
- Gemini is warmed up while the call is being set up, so the first turn is usually the fastest. A per-day 429 puts the model on a 30-minute cool-down instead of retrying into the limit.
- Short system prompt and history capped at 12 turns.
- STT speech hints for words phone recognition often misses (OTP, Telegram, top up, DANA, OVO, GoPay, pinjol).
- Free-tier note: flash has a low per-day request limit on the free tier (~20/day observed), so the paid tier is enabled before submission; at paid-tier prices a 6-turn call costs about $0.003.

### Interruption choices

- `interruptible="any"`, `welcomeGreetingInterruptible="any"`, `ignoreBackchannel="true"` (so "mm-hmm" does not cut the agent off).
- On an `interrupt` message: abort the in-flight Gemini request, stop sending tokens, trim the last agent turn to `utteranceUntilInterrupt`, and tell the model it was interrupted.
- A new final `prompt` while a reply is still streaming also cancels the old reply.
- `applicationReconnect="true"` plus a Durable Object per CallSid: if the WebSocket drops, the call reconnects to the same conversation state.

## Run it locally (no Twilio account needed)

```bash
npm install
npm test          # 54 tests: rules, Gemini adapter (mocked), protocol, interruptions, signatures, WebSocket end to end, call-4 fixes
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
