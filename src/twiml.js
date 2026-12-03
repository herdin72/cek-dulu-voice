// TwiML for the Twilio voice webhook: <Connect><ConversationRelay>.
// Provider choices follow the ConversationRelay docs: automatic language detection ("multi")
// needs Deepgram for speech-to-text and ElevenLabs for text-to-speech, otherwise the session ends.

export const WELCOME = 'Halo, ini Cek Dulu. Ceritakan tawaran atau pesan yang bikin kamu ragu. You can also speak English.';

// Words that phone speech recognition often gets wrong in Indonesian scam stories.
export const HINTS = ['OTP', 'Telegram', 'WhatsApp', 'top up', 'transfer', 'DANA', 'OVO', 'GoPay', 'pinjol', 'Shopee', 'Tokopedia', 'Cek Dulu'];

export function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function wsUrl(publicHost, callSid) {
  const base = `wss://${publicHost}/ws`;
  return callSid ? `${base}?callSid=${encodeURIComponent(callSid)}` : base;
}

export function twiml({ publicHost, callSid, env = {} } = {}) {
  const attrs = {
    url: wsUrl(publicHost, callSid),
    welcomeGreeting: WELCOME,
    welcomeGreetingInterruptible: 'any',
    language: 'id-ID',
    ttsLanguage: 'id-ID',
    transcriptionLanguage: 'multi',
    ttsProvider: 'ElevenLabs',
    transcriptionProvider: 'Deepgram',
    speechModel: 'nova-3-general',
    interruptible: 'any',
    interruptSensitivity: 'medium',
    ignoreBackchannel: 'true',
    dtmfDetection: 'true',
    hints: HINTS.join(','),
    applicationReconnect: 'true',
  };
  if (env.TTS_VOICE_ID) attrs.voice = env.TTS_VOICE_ID;
  const a = Object.entries(attrs).map(([k, v]) => `${k}="${xmlEscape(v)}"`).join('\n      ');
  const idVoice = env.TTS_VOICE_ID ? ` voice="${xmlEscape(env.TTS_VOICE_ID)}"` : '';
  const enVoice = env.TTS_VOICE_ID_EN ? ` voice="${xmlEscape(env.TTS_VOICE_ID_EN)}"` : idVoice;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay
      ${a}>
      <Language code="id-ID" ttsProvider="ElevenLabs"${idVoice} transcriptionProvider="Deepgram" speechModel="nova-3-general"/>
      <Language code="en-US" ttsProvider="ElevenLabs"${enVoice} transcriptionProvider="Deepgram" speechModel="nova-3-general"/>
    </ConversationRelay>
  </Connect>
</Response>`;
}
