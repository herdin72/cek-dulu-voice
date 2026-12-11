// Conversation logic for "Cek Dulu", a bilingual (Indonesian/English) scam-check phone hotline.
// Transport-agnostic: the ConversationRelay handler feeds caller utterances in and streams
// tokens out. The LLM is pluggable: the rule-based mock (offline tests and fallback) or Gemini.

export const RED_FLAGS = [
  { id: 'upfront_fee', weight: 3, re: /(deposit|top ?up|bayar (?:uang |biaya )?(?:\w+ )?(?:dulu|duluan|tahulu|dahulu|di awal)|(?:uang|biaya|bayar)\s+(?:pendaf\w*|daftar|registrasi|admin\w*|administrasi|jaminan|pelatihan|seragam)|pendaftaran|pendaptaran|biaya admin|transfer dulu|pay first|upfront|registration fee|\bfee\b)/i,
    id_txt: 'diminta bayar atau top up dulu', en_txt: 'asked to pay or top up first' },
  { id: 'task_like', weight: 3, re: /(\blike\b|follow|rating|review|tugas|\btask|misi|mission)/i,
    id_txt: 'ditawari kerja "tugas" like, follow atau rating berbayar', en_txt: 'offered paid "tasks" like liking or rating' },
  { id: 'too_good', weight: 2, re: /(\d+\s?(juta|jt|rb|ribu|k)\s?(per|\/|se)\s?(hari|day))|(cuan|untung besar|guaranteed|pasti untung|easy money|double your)/i,
    id_txt: 'dijanjikan untung besar dan cepat', en_txt: 'promised big, fast profit' },
  { id: 'unknown_contact', weight: 2, re: /(telegram|whatsapp|\bwa\b|nomor asing|orang asing|stranger|unknown number|tiba-tiba|out of nowhere)/i,
    id_txt: 'dihubungi orang tak dikenal lewat chat', en_txt: 'contacted by a stranger over chat' },
  { id: 'secrecy_urgency', weight: 2, re: /(sekarang juga|cepat|buru|urgent|limited|jangan bilang|rahasia|today only|right now)/i,
    id_txt: 'disuruh buru-buru atau merahasiakan', en_txt: 'pressured to hurry or keep it secret' },
  { id: 'credentials', weight: 3, re: /(\botp\b|kode verifikasi|\bpin\b|password|\bseed\b|private key|kata sandi|one-time code)/i,
    id_txt: 'diminta kode OTP, PIN, atau kata sandi', en_txt: 'asked for a one-time code, PIN or password' },
  { id: 'impersonation', weight: 2, re: /(ngaku|mengaku|pretend|claims? to be|atas nama|dari bank|from the bank|kurir|courier|polisi|police|pajak|tax office)/i,
    id_txt: 'dihubungi orang yang mengaku dari bank, kurir atau instansi', en_txt: 'contacted by someone claiming to be a bank, courier or official' },
];

const ID_WORDS = /\b(saya|aku|gue|gw|nggak|gak|enggak|tidak|yang|dan|dari|kerja|bayar|dong|nih|apa|katanya|disuruh|terus|udah|sudah|kok|ini|itu|tolong|minta|tawaran|lewat|biaya|dapat|dapet|ada|mau|bisa|kalau|atau|untuk|buat|sama|gimana|kenapa|ya|iya|halo|penipuan|uang|transfer)\b/gi;
const EN_WORDS = /\b(i|i'm|my|me|you|your|is|are|was|the|a|an|this|that|it|they|them|someone|asked|asking|want|wants|to|of|and|for|with|what|how|should|do|does|did|have|has|please|scam|money|job|offer)\b/gi;

// Indonesian is the default and stays the default. The speech-to-text language tag is NOT
// trusted (Deepgram/phone audio mislabels Indonesian as English). We switch to English only
// when the caller picks it on the keypad (session.setLanguage) or the words are clearly English:
// at least four English words and no Indonesian word at all.
export function detectLang(text, current = 'id') {
  const t = String(text || '');
  const id = (t.match(ID_WORDS) || []).length;
  const en = (t.match(EN_WORDS) || []).length;
  if (id > 0) return 'id';
  if (en >= 4) return 'en';
  return current === 'en' ? 'en' : 'id';
}

// Short acknowledgements after a verdict ("baik, siap", "oke makasih"). Answering them with the
// verdict again sounds broken on a call, so the session gives a short closing line instead.
const ACK = /^(?:\s*(?:baik|oke|ok|okay|okey|siap|iya|ya|yaudah|ya udah|sip|mantap|makasih|terima kasih|thanks|thank you|noted|paham|ngerti|mengerti|baiklah|alright|got it|saya akan blokir(?: kontaknya)?|aku blokir(?: deh)?|akan saya blokir|nanti saya blokir|kak|bang|mas|mbak|deh|dong|ya)\s*[,.!]*)+$/i;
export function isAcknowledgement(text) {
  const t = String(text || '').trim();
  return t.length > 0 && t.split(/\s+/).length <= 8 && ACK.test(t);
}

export function closingText(lang) {
  return lang === 'id'
    ? 'Sip, langkahmu sudah tepat. Ada pesan atau tawaran lain yang mau dicek? Kalau sudah cukup, bilang saja sudah cukup.'
    : "Great, that's the right move. Anything else you want to check? If not, just say that's all.";
}

export function scoreRisk(transcript) {
  const hits = RED_FLAGS.filter((f) => f.re.test(transcript || ''));
  const score = hits.reduce((s, f) => s + f.weight, 0);
  const level = score >= 5 ? 'high' : score >= 2 ? 'medium' : 'low';
  return { score, level, hits };
}

export function systemPrompt(lang) {
  return [
    'You are "Cek Dulu" ("check first"), a calm phone hotline that helps people in Indonesia check whether a job offer, message, investment or deal is a scam.',
    'This is a live phone call: reply in one or two short spoken sentences, under 40 words. No markdown, emoji, lists or URLs.',
    lang === 'id'
      ? 'Always reply in casual, polite Bahasa Indonesia (use "kamu"), even if the transcript contains English words or looks garbled. Never reply in English; the caller can press 2 for English.'
      : 'Reply in plain English. The caller chose English.',
    'Never repeat a sentence you already said; move the conversation forward. Ask at most two short clarifying questions (how they were contacted, whether they were asked to pay or share a code), then give a verdict: likely scam, unclear, or looks okay. Name the main red flag and one safe next step.',
    'Never ask for or repeat OTP codes, PINs, passwords, ID numbers, card or bank details. If the caller starts reading one out, stop them kindly and tell them never to share it.',
    'You are not the police or a bank. If money is already lost, tell them to call their bank right away and report through the official channel.',
    'If you were interrupted, do not repeat what you already said; answer the new thing the caller said.',
    'Once you have given a verdict, never repeat it. If the caller just agrees or says thanks, give a short closing: confirm their step and ask if there is anything else to check.',
  ].join(' ');
}

// Short context the model gets every turn: the rule-based flags heard so far.
export function riskContext(risk, lang) {
  if (!risk.hits.length) return 'Rule-based check: no red flags detected yet.';
  const names = risk.hits.map((h) => (lang === 'id' ? h.id_txt : h.en_txt)).join('; ');
  return `Rule-based check: risk ${risk.level} (score ${risk.score}). Red flags heard: ${names}.`;
}

export function verdictText(lang, risk) {
  const flags = risk.hits.map((h) => (lang === 'id' ? h.id_txt : h.en_txt)).slice(0, 2).join(lang === 'id' ? ' dan ' : ' and ');
  if (risk.level === 'high') {
    return lang === 'id'
      ? `Ini kemungkinan besar penipuan, karena kamu ${flags}. Jangan transfer apa pun, dan blokir saja nomornya.`
      : `This is very likely a scam, because you were ${flags}. Don't send any money and block the contact.`;
  }
  if (risk.level === 'medium') {
    return lang === 'id'
      ? `Masih belum jelas, tapi ada tanda bahaya: kamu ${flags}. Cek dulu nama perusahaannya di situs resmi sebelum lanjut.`
      : `It's unclear, but there's a warning sign: you were ${flags}. Check the company on its official site before going further.`;
  }
  return lang === 'id'
    ? 'Sejauh ini belum ada tanda penipuan yang jelas. Tetap jangan pernah kasih kode OTP ke siapa pun.'
    : "So far I don't see clear scam signs. Still, never share a one-time code with anyone.";
}

export function* wordTokens(text) {
  for (const w of text.split(/(\s+)/)) if (w) yield w;
}

// Deterministic stand-in for the LLM. Used offline, in tests, and as the fallback
// whenever Gemini is slow or unavailable, so a caller never hears dead air.
const FOLLOW_UPS = {
  id: [
    'Satu lagi, apakah mereka minta data pribadi seperti KTP atau nomor rekening?',
    'Coba cek nama perusahaannya di situs atau akun resmi mereka. Perusahaan resmi tidak pernah minta bayaran untuk melamar.',
    'Kalau ragu, jangan lanjutkan dulu. Ada hal lain dari tawaran itu yang mau kamu ceritakan?',
  ],
  en: [
    'One more thing: did they ask for personal data like your ID or bank account?',
    'Check the company on its official site or account. Real employers never charge you to apply.',
    "If in doubt, don't go ahead. Is there anything else about the offer you want to tell me?",
  ],
};

// Deterministic stand-in for the LLM. Used offline, in tests, and as the fallback
// whenever Gemini is slow or unavailable, so a caller never hears dead air.
// It never says the same sentence twice in a row: after the verdict it moves to follow-ups.
export async function* mockLLM({ lang, transcript, turn, signal, history = [], spoken = [], verdictGiven = false }) {
  const risk = scoreRisk(transcript);
  const said = [...history.filter((m) => m.role === 'agent').map((m) => m.text.trim()), ...spoken.map((x) => x.trim())];
  const L = lang === 'en' ? 'en' : 'id';
  const candidates = [];
  if (turn < 2 && risk.level !== 'high') {
    candidates.push(L === 'id'
      ? 'Oke, aku catat. Kamu dihubungi lewat apa, dan apakah diminta bayar atau transfer sesuatu?'
      : 'Got it. How did they contact you, and did they ask you to pay or transfer anything?');
  }
  // If a verdict was already given (by Gemini in its own words, or by us), go straight to follow-ups.
  if (!verdictGiven) candidates.push(verdictText(L, risk));
  candidates.push(...FOLLOW_UPS[L]);
  const reply = candidates.find((c) => !said.includes(c.trim())) || FOLLOW_UPS[L][said.length % FOLLOW_UPS[L].length];
  for (const w of wordTokens(reply)) {
    if (signal?.aborted) return;
    yield w;
  }
}

export const MAX_HISTORY = 12; // keep prompts small: lower latency, fewer tokens

export class CekDuluSession {
  constructor({ llm = mockLLM, lang = 'id' } = {}) {
    this.llm = llm;
    this.lang = lang;
    this.langLocked = false;
    this.history = []; // { role: 'caller' | 'agent', text, interrupted? }
    this.turn = 0;
    this.interruptedAt = null;
    this.verdictGiven = false;
    this.spoken = []; // every full line we started saying; interruptions never shorten it
  }

  callerTranscript() {
    return this.history.filter((m) => m.role === 'caller').map((m) => m.text).join(' ');
  }

  // Caller picked a language on the keypad; text detection no longer overrides it.
  setLanguage(lang) {
    this.lang = lang === 'en' ? 'en' : 'id';
    this.langLocked = true;
  }

  // Yields reply tokens for one caller turn. Pass an AbortSignal to stop mid-stream.
  async *respond(utterance, langHint, { signal } = {}) {
    if (!this.langLocked) this.lang = detectLang(utterance, this.lang);
    this.history.push({ role: 'caller', text: utterance });
    if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY);
    const risk = this.risk();
    if (this.verdictGiven && isAcknowledgement(utterance)) {
      const line = closingText(this.lang);
      this.spoken.push(line);
      this.history.push({ role: 'agent', text: line });
      this.interruptedAt = null;
      this.turn += 1;
      for (const w of wordTokens(line)) { if (signal?.aborted) return; yield w; }
      return;
    }
    const agentTurn = { role: 'agent', text: '' };
    let full = ''; // what we generated, even if an interruption later shortens agentTurn.text
    const priorHistory = this.history.slice();
    this.history.push(agentTurn);
    try {
      for await (const token of this.llm({
        lang: this.lang,
        transcript: this.callerTranscript(),
        turn: this.turn,
        history: priorHistory,
        spoken: this.spoken.slice(),
        verdictGiven: this.verdictGiven,
        system: systemPrompt(this.lang),
        context: riskContext(risk, this.lang),
        risk,
        interruptedAt: this.interruptedAt,
        signal,
      })) {
        if (signal?.aborted) break;
        agentTurn.text += token;
        full += token;
        yield token;
      }
    } finally {
      if (full.trim()) this.spoken.push(full.trim());
      if (!agentTurn.text && this.history.at(-1) === agentTurn) this.history.pop();
      if (/penipuan|tanda bahaya|belum ada tanda|scam|warning sign|scam signs|blokir|block the contact|jangan transfer|don't send/i.test(full)) this.verdictGiven = true;
      this.interruptedAt = null;
      this.turn += 1;
    }
  }

  // Twilio reports what the caller actually heard before cutting in. Keep only that in
  // history, so the model knows the rest of its reply was never delivered.
  interrupt(utteranceUntilInterrupt) {
    this.interruptedAt = utteranceUntilInterrupt || '';
    const last = this.history.at(-1);
    if (last && last.role === 'agent') {
      last.text = utteranceUntilInterrupt || '';
      last.interrupted = true;
      if (!last.text) this.history.pop();
    }
  }

  risk() {
    return scoreRisk(this.callerTranscript());
  }
}
