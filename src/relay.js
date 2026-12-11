// Transport-agnostic ConversationRelay call handler. The Node server and the Cloudflare
// Durable Object both feed parsed JSON messages into handle() and give it a send() function.
// Message shapes follow https://www.twilio.com/docs/voice/conversationrelay/websocket-messages

import { CekDuluSession } from './agent.js';

const LANG_TAG = { id: 'id-ID', en: 'en-US' };

const LINES = {
  nudge: { id: 'Masih di sana? Ceritakan saja, aku dengarkan.', en: "Are you still there? Go ahead, I'm listening." },
  bye: { id: 'Terima kasih sudah cek dulu. Ingat, jangan pernah kasih kode OTP ke siapa pun. Sampai jumpa.', en: 'Thanks for checking first. Remember, never share a one-time code with anyone. Goodbye.' },
  guard: { id: 'Stop dulu, jangan sebutkan angka atau kodenya ke siapa pun, termasuk ke aku. Ceritakan saja siapa yang memintanya.', en: "Stop there, please don't read out that number or code to anyone, including me. Just tell me who asked for it." },
  langId: { id: 'Oke, kita pakai bahasa Indonesia.', en: 'Oke, kita pakai bahasa Indonesia.' },
  langEn: { id: "Okay, let's continue in English.", en: "Okay, let's continue in English." },
};

// Four or more digits in a row (spaces/dashes allowed) are removed before anything is stored
// or sent to the model, so codes, card or ID numbers never leave the call.
const LONG_NUMBER = /\d(?:[\s-]?\d){3,}/g;
export function redact(text) {
  return String(text || '').replace(LONG_NUMBER, '[number removed]');
}

const GOODBYE = /\b(sudah cukup|udah cukup|cukup (?:segitu|sampai sini|itu aja|itu saja|dulu)|makasih ya|terima kasih,? (?:dah|daah|bye)|bye|goodbye|that's all|dadah|sampai jumpa)\b/i;
// Only when the whole utterance is short ("cukup segitu aja", "sudah, tidak ada", "gak ada lagi"),
// so a story like "uangnya tidak ada lagi" never ends the call.
const SHORT_DONE = /\b(cukup|segitu (?:aja|saja|dulu)|(?:udah|sudah) (?:gitu|begitu|itu) (?:aja|saja)|(?:tidak|nggak|gak|enggak|ga) ada(?: lagi)?|udahan|selesai|sekian|itu aja|itu saja|enough|done)\b/i;
// Short utterances that only mean "I'm done" ("cukup, cukup", "udah", "selesai").
const DONE_ONLY = /^(?:\s*(?:cukup|sudah|udah|udahan|selesai|dadah|dah|bye|itu aja|itu saja|sekian|enough|done|that's all|ya|oke|ok|makasih|terima kasih)\s*[,.!]*)+$/i;
export function isGoodbye(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (GOODBYE.test(t)) return true;
  const words = t.split(/\s+/).length;
  if (words <= 6 && SHORT_DONE.test(t) && !/\?|kenapa|gimana|bagaimana|apa(?:kah)? /i.test(t)) return true;
  return words <= 6 && DONE_ONLY.test(t) && /(cukup|sudah|udah|selesai|dadah|\bdah\b|bye|itu aja|itu saja|sekian|enough|done|that's all)/i.test(t);
}

export class RelayConnection {
  constructor({
    llm,
    send = () => {},
    silenceMs = 15000,
    endDelayMs = 6000,
    timers = { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis) },
    log = () => {},
    now = () => Date.now(),
  } = {}) {
    this.session = new CekDuluSession({ llm });
    this.send = send;
    this.silenceMs = silenceMs;
    this.endDelayMs = endDelayMs;
    this.timers = timers;
    this.log = log;
    this.now = now;
    this.current = null; // { controller, id }
    this.turnId = 0;
    this.silenceTimer = null;
    this.nudges = 0;
    this.ended = false;
    this.callSid = null;
    this.sttLang = LANG_TAG.id; // TwiML starts the call in Indonesian
  }

  // A reconnecting socket (applicationReconnect) takes over the same call state.
  attach(send) {
    this.send = send;
  }

  out(msg) {
    try { this.send(msg); } catch (e) { this.log({ event: 'send_failed' }); }
  }

  async handle(msg) {
    if (!msg || typeof msg !== 'object' || this.ended && msg.type !== 'setup') return;
    switch (msg.type) {
      case 'setup':
        this.callSid = msg.callSid || this.callSid;
        this.log({ event: 'setup', reconnect: msg.connectionType === 'reconnect' || Boolean(msg.reconnectAttempt) });
        return;
      case 'prompt':
        if (msg.last === false) return; // partial transcript; wait for the final one
        return this.onPrompt(msg.voicePrompt || '', msg.lang);
      case 'interrupt':
        return this.onInterrupt(msg);
      case 'dtmf':
        return this.onDigit(String(msg.digit || ''));
      case 'error':
        this.log({ event: 'relay_error', description: String(msg.description || '').slice(0, 120) });
        return;
      default:
        return; // info and future message types are ignored safely
    }
  }

  cancelReply() {
    if (this.current) {
      this.current.controller.abort();
      this.current = null;
    }
  }

  clearSilence() {
    if (this.silenceTimer) this.timers.clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
  }

  armSilence() {
    this.clearSilence();
    if (this.ended || !this.silenceMs) return;
    this.silenceTimer = this.timers.setTimeout(() => {
      this.silenceTimer = null;
      if (this.nudges === 0) {
        this.nudges += 1;
        this.say(LINES.nudge[this.session.lang]);
        this.armSilence();
      } else {
        this.finish('silence');
      }
    }, this.silenceMs);
  }

  // Tells ConversationRelay to listen and speak in the session language (dynamic config).
  syncLanguage() {
    const tag = LANG_TAG[this.session.lang];
    if (this.sttLang === tag) return;
    this.sttLang = tag;
    this.out({ type: 'config', session: { ttsLanguage: tag, transcriptionLanguage: tag } });
  }

  // Sends a fixed line as one reply (first token carries the language tag).
  say(text) {
    this.out({ type: 'text', token: text, last: true, lang: LANG_TAG[this.session.lang], interruptible: true, preemptible: true });
  }

  finish(reason) {
    if (this.ended) return;
    this.cancelReply();
    this.clearSilence();
    this.say(LINES.bye[this.session.lang]);
    this.ended = true;
    const handoffData = JSON.stringify({ reason, risk: this.session.risk().level, turns: this.session.turn });
    // Give the goodbye line time to play before hanging up.
    this.timers.setTimeout(() => this.out({ type: 'end', handoffData }), this.endDelayMs);
  }

  async onPrompt(rawText, langHint) {
    this.clearSilence();
    this.nudges = 0;
    this.cancelReply(); // caller spoke again: drop any reply still streaming
    const text = redact(rawText);
    const id = ++this.turnId;
    const controller = new AbortController();
    this.current = { controller, id };
    const started = this.now();

    if (text !== rawText && /\[number removed\]/.test(text)) {
      // The caller is reading out a number: interject with a fixed safety line, no model call.
      this.session.history.push({ role: 'caller', text });
      this.say(LINES.guard[this.session.lang]);
      this.session.history.push({ role: 'agent', text: LINES.guard[this.session.lang] });
      this.current = null;
      this.armSilence();
      return;
    }

    if (isGoodbye(text) && this.session.turn > 0) {
      this.session.history.push({ role: 'caller', text });
      this.current = null;
      this.finish('caller_goodbye');
      return;
    }

    let first = true;
    try {
      for await (const token of this.session.respond(text, langHint, { signal: controller.signal })) {
        if (controller.signal.aborted || this.turnId !== id) break;
        const msg = { type: 'text', token, last: false };
        if (first) {
          this.syncLanguage();
          msg.lang = LANG_TAG[this.session.lang];
          msg.interruptible = true;
          msg.preemptible = true;
          this.log({ event: 'first_token', ms: this.now() - started });
          first = false;
        }
        this.out(msg);
      }
    } catch (e) {
      this.log({ event: 'reply_failed', reason: String(e.message || e).slice(0, 80) });
    }
    if (this.turnId === id && !controller.signal.aborted) {
      this.out({ type: 'text', token: '', last: true });
      this.current = null;
      this.armSilence();
    }
  }

  onInterrupt(msg) {
    this.cancelReply();
    this.clearSilence();
    this.session.interrupt(redact(msg.utteranceUntilInterrupt || ''));
    this.log({ event: 'interrupt', heardMs: Number(msg.durationUntilInterruptMs) || null });
  }

  onDigit(digit) {
    if (digit === '0') return this.finish('caller_pressed_0');
    if (digit === '1' || digit === '2') {
      this.cancelReply();
      this.session.setLanguage(digit === '1' ? 'id' : 'en');
      this.syncLanguage();
      this.say((digit === '1' ? LINES.langId : LINES.langEn)[this.session.lang]);
      this.armSilence();
    }
  }

  close() {
    this.cancelReply();
    this.clearSilence();
  }
}
