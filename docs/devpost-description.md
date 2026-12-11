# Devpost description (draft)

Fields marked TODO are filled in once the demo video exists.

## Project name
Cek Dulu: call before you pay

## Elevator pitch (max 200 characters)
A bilingual phone hotline that checks scams before you pay. Tell it about a suspicious job offer or message in Indonesian or English; in under a minute you get a verdict and a safe next step.

## Track
Track 1: Voice AI Agent

## Try it
- Call: **+1 (839) 244-3527** (US number; works from any phone. International call rates from your carrier may apply.)
- Say, for example: "Someone on Telegram offered me 500 thousand rupiah a day to like videos, but I have to top up 100 thousand first."
- Try interrupting it, switching to English mid-call (press 2, or just speak English), or pressing 1 (Indonesian) / 2 (English) / 0 (end).
- Video: TODO YouTube link
- Code: https://github.com/herdin72/cek-dulu-voice (MIT)

## Inspiration
In Indonesia, "task scams" are everywhere: a stranger on Telegram or WhatsApp offers easy money for liking videos, pays a little at first, then asks you to "top up" before you can withdraw. Others pretend to be a courier or a bank and ask for an OTP code. I was approached by one of these myself. The people most at risk are often not the ones who would open a chatbot or search for a fact-check. Everyone, though, knows how to make a phone call. So I built a number you can call and simply say: "check this for me first."

## What it does
Cek Dulu answers like a calm friend who knows the scam patterns:
1. You tell your story in Indonesian or English, the way you would tell a person.
2. It asks at most two short questions (how were you contacted? were you asked to pay or share a code?).
3. It gives a verdict (likely scam, unclear, or looks okay), names the red flags it heard, and gives one safe next step, such as "don't transfer anything, block the contact" or "check the company on its official site".

It switches language with you mid-call. You can interrupt it at any time. If you start reading out a code or card number, it stops you and tells you never to share it, and that number is removed before it is stored or sent to the AI.

## How I built it
- **Twilio ConversationRelay** handles the phone call, speech-to-text and text-to-speech. Speech recognition runs in Deepgram with fixed id-ID transcription (automatic language detection mislabelled Indonesian phone audio as English, so the call starts in Indonesian and English is switched on by keypad 2 or clearly English speech); replies are spoken with ElevenLabs, and each reply carries its own language tag, so the voice follows the caller between Indonesian and English.
- **A WebSocket server on Cloudflare Workers** (free plan), with one Durable Object per call. It implements the ConversationRelay protocol: streaming text tokens, interrupts, keypad input, silence handling and reconnects (`applicationReconnect`), and it validates `X-Twilio-Signature` on both the webhook and the WebSocket handshake.
- **Google Gemini** (`gemini-3.5-flash-lite` first, with `gemini-3.5-flash` racing in parallel if the first model is slow or rate-limited; streaming) writes the replies. A transparent rule-based detector (upfront fee, paid "tasks", stranger on chat, urgency or secrecy, OTP or PIN request, impersonation) scores the story and passes its findings to Gemini, so answers stay grounded and explainable.
- **Fallback by design:** if Gemini has not started answering within 3.5 seconds, is rate-limited or fails, the rule-based agent answers instead — and never repeats a line the caller already heard. The caller never waits in silence.
- 52 automated tests, including the Gemini adapter (mocked streaming, timeouts, aborts), interruption behaviour, signature validation and a full WebSocket call.

## Challenges
- **Interruptions that don't confuse the AI.** When the caller cuts in, I cancel the in-flight Gemini request and trim the agent's last turn to exactly what Twilio says was heard (`utteranceUntilInterrupt`), then tell the model it was interrupted so it doesn't repeat itself.
- **Bilingual speech.** Automatic language detection only works with Deepgram STT plus ElevenLabs TTS, so the TwiML pins those providers and declares both languages. Each reply's first token sets its spoken language.
- **Latency on a free stack.** Streaming tokens straight from Gemini's SSE stream to Twilio, minimal thinking, a short prompt and capped history keep the first audio quick. Measured on real calls: flash answers with a first token in 0.4–1.2 s (10/10 probes); flash-lite sometimes stalls past 3.5 s under load, which is why flash races it in parallel. Gemini is warmed up while the call is being set up. Runs on the Gemini paid tier (about $0.003 per call) so judges never hit the free-tier daily request limit.
- **Privacy.** Numbers are redacted before storage or the model, and nothing about the call is stored after it ends.

## Accomplishments
- A real phone number anyone can call, in two languages, for free.
- Interruption, reconnect and fallback handling with tests.
- A design aimed at people who are not "chatbot users".

## What I learned
Voice is a different product from chat: answers must be short, interruptions are normal, silence feels broken, and the safest thing an AI can say is sometimes "stop, don't read me that number."

## What's next
- An Indonesian local number and WhatsApp voice once available.
- A shared, anonymous red-flag feed (patterns only, never personal data) to keep the rules current.
- Partnerships with community groups who help older relatives get online.

## Built with
twilio, conversationrelay, deepgram, elevenlabs, gemini, cloudflare-workers, durable-objects, javascript, node.js, websockets
