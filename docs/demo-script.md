# Demo video script (target 2:30, hard limit under 3:00)

Rules this script follows: public YouTube video, under 3 minutes, the live call starts within the first 10–15 seconds, English materials (Indonesian speech gets English subtitles).

Recording setup: screen recording of a laptop showing two windows side by side, (left) the phone call or browser call, (right) a terminal tailing the Worker logs (`npx wrangler tail`, events and timings only). Burned-in English subtitles for everything said in Indonesian. No background music under the call audio.

**Important: ONE real test call only.** No practice calls — every call costs Twilio balance. Record the single call in one take; cuts only between sections, never inside the call. Before recording, Herdin enables the Gemini paid tier himself in Google AI Studio (so the call never hits the free-tier daily limit).

| Time | On screen | Audio |
| --- | --- | --- |
| 0:00–0:05 | Title card: "Cek Dulu: call before you pay" + the phone number +1 (839) 244-3527 | Caption only, no narration |
| 0:05–0:12 | Dialing the number; call connects | Agent: "Halo, ini Cek Dulu. Ceritakan tawaran atau pesan yang bikin kamu ragu. You can also speak English." (subtitle) |
| 0:12–0:35 | **Live call, Indonesian.** Log pane shows `first_token ms` | Caller: "Aku tiba-tiba dichat orang di Telegram, katanya ada kerjaan like video dapat 500 ribu per hari." Agent asks one short question (how contacted / asked to pay?). |
| 0:35–0:50 | **Interruption.** Caller cuts in while the agent is talking; log shows `interrupt` | Caller: "Eh, terus aku disuruh top up dulu seratus ribu, sekarang juga." Agent stops immediately and answers the new information: likely scam, don't transfer, block the contact. |
| 0:50–1:10 | **Language switch mid-call.** Log shows reply language `en-US` | Caller: "Can you explain that in English for my friend?" Agent answers in English with the same red flags. |
| 1:10–1:25 | **Safety guard.** Caption: "Numbers are removed before they reach the AI" | Caller starts: "They also sent me a code, it's 4 8 2 9…" Agent cuts in: don't read that number to anyone, including me. |
| 1:25–1:35 | Caller presses 0 | Agent says goodbye and the call ends |
| 1:35–2:05 | Architecture diagram from the README | Narration (English): "Twilio ConversationRelay handles the call, Deepgram speech recognition in Indonesian and ElevenLabs voices. Every turn streams over a WebSocket to a Cloudflare Durable Object, one per call. Gemini writes the replies token by token — flash-lite first, with flash racing in parallel if it is slow — grounded by a rule-based scam detector. If Gemini is slow, the rules answer, so there is never dead air." |
| 2:05–2:25 | Terminal: `npm test` passing (52 tests), then the interrupt test in the editor | Narration: "Interruptions cancel the AI request and keep only the words the caller actually heard. The server validates Twilio signatures, reconnects dropped calls, and stores no transcripts." |
| 2:25–2:40 | Closing card: number +1 (839) 244-3527, GitHub link, MIT license | Narration: "In Indonesia, task scams target people who would never open a chatbot, but everyone can make a phone call. Cek Dulu: call before you pay." |

Total: about 2:40.

## Lines for the caller (Herdin), in order

1. Aku tiba-tiba dichat orang di Telegram, katanya ada kerjaan like video dapat 500 ribu per hari.
2. (while the agent is still talking) Eh, terus aku disuruh top up dulu seratus ribu, sekarang juga.
3. Can you explain that in English for my friend?
4. They also sent me a code, it's 4 8 2 9…
5. Press 0.

## Before recording

- Enable the Gemini paid tier in Google AI Studio first (Herdin, with his own card — about $0.003 per call at paid-tier prices).
- Check that the voices sound right in both languages. If the default voice sounds wrong in Indonesian, set `TTS_VOICE_ID` to another ElevenLabs voice and redeploy.
- Upload as Public (not Unlisted) on YouTube, then paste the link into Devpost and the README.
