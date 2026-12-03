// X-Twilio-Signature validation (HMAC-SHA1, base64) using Web Crypto, so the same code runs
// on Node 20+ and Cloudflare Workers. Twilio signs: full URL + each POST param (sorted by name,
// name immediately followed by value). For the ConversationRelay WebSocket handshake, the URL is
// the exact wss:// URL from the TwiML, with no params.

export async function twilioSignature(authToken, url, params = {}) {
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], url);
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(authToken), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Returns true when the signature matches. When no auth token is configured (local dev,
// mock calls), validation is skipped and this returns true; production sets TWILIO_AUTH_TOKEN.
export async function validateTwilio({ authToken, signature, url, params }) {
  if (!authToken) return true;
  if (!signature) return false;
  const expected = await twilioSignature(authToken, url, params);
  return safeEqual(expected, signature);
}
