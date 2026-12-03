# Hosting Cek Dulu for free until judging ends (17 Feb 2027)

Requirements: a public `https://` webhook for TwiML, a public `wss://` WebSocket that stays open for a whole call, no sleeping (a judge may call at any hour), and $0 cost through 17 Feb 2027.

Limits below were read on the providers' official pages on 3 Dec 2026. They can change; re-check before submitting.

## Recommended: Cloudflare Workers Free + Durable Object

| Limit (Free plan) | Value | Source |
| --- | --- | --- |
| Worker requests | 100,000 per day | developers.cloudflare.com/workers/platform/pricing |
| Worker CPU | 10 ms per invocation (waiting on network does not count) | developers.cloudflare.com/workers/platform/limits |
| WebSocket | a connection counts as one request; no wall-time limit while the client is connected | Workers and Durable Objects limits pages |
| Durable Objects | Free plan allowed, SQLite-backed classes only; 100,000 requests per day (incoming WebSocket messages count 20:1); 13,000 GB-s duration per day | developers.cloudflare.com/durable-objects/platform/pricing |
| Over the limit | requests fail until 00:00 UTC; nothing is billed on Free | Durable Objects pricing page |
| Sleep | none; nothing to keep awake | |

What a call costs us: one Worker request for `/twiml`, one for the WebSocket, and a few dozen incoming messages. Durable Object duration is billed at 128 MB while the socket is open: 13,000 GB-s per day is about 28 hours of open calls per day. Judging traffic is far below every limit.

Risk to check after the first deploy: Durable Objects share the Workers per-invocation CPU limit, which is 10 ms on Free. Each incoming message here does very little CPU work (JSON parse, a few regexes, streaming text through); waiting for Gemini is network time and does not count. After the first real test call, open the Worker's Observability tab and check CPU time per invocation. If it is close to 10 ms, switch to the Render option below.

Verified locally: `wrangler deploy --dry-run` bundles the Worker (about 26 KiB), and `wrangler dev` served `/health`, `/twiml` and a full WebSocket reply through the Durable Object.

### Setup (Herdin does the account steps; Muse prepares everything else)

1. Create a Cloudflare account with email + password (not Google sign-in).
2. Workers & Pages → Create → Import a repository → GitHub → `herdin72/cek-dulu-voice`. Cloudflare builds and deploys on every push. (Alternative: `npx wrangler login` then `npx wrangler deploy` on a PC.)
3. In the Worker → Settings → Variables and Secrets, add as **Secret** (type the value yourself, never paste it in chat):
   - `GEMINI_API_KEY`: a Gemini API key from Google AI Studio (free tier, no billing).
   - `TWILIO_AUTH_TOKEN`: from the Twilio Console, after the Twilio account exists.
4. Open `https://cek-dulu-voice.<subdomain>.workers.dev/health`. It should show `{"ok":true,"llm":"gemini"}`.
5. In Twilio: Phone Numbers → the number → Voice → "A call comes in" → Webhook → `https://cek-dulu-voice.<subdomain>.workers.dev/twiml`, HTTP POST.

## Alternative: Render Free web service (Node)

| Limit | Value | Source |
| --- | --- | --- |
| Instance hours | 750 per workspace per month (enough for one service running all month) | render.com/docs/free |
| Sleep | spins down after 15 minutes with no inbound HTTP or WebSocket traffic; waking takes about one minute | render.com/docs/free |
| Other | may restart at any time; ephemeral filesystem; "not for production" | render.com/docs/free |

A sleeping instance means the first judge call would hit a one-minute cold start, and Twilio would likely give up first. It needs an external pinger hitting `/health` every 10 minutes, which adds another moving part. Use it only if Cloudflare does not work out. Start command: `npm start`. Environment: `PUBLIC_HOST`, `GEMINI_API_KEY`, `TWILIO_AUTH_TOKEN`.

## Not chosen

- Koyeb: needs a card (secondary sources mention a $29 hold).
- Railway: about $1 of free credit per month (secondary source), which is not enough for an always-on service through February.
- Vercel or Netlify functions: no long-lived WebSocket server.
