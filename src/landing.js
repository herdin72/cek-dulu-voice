// Public landing page served at GET /. Plain HTML, inline CSS, no external assets, no tracking.

export const PHONE_E164 = '+18392443527';
export const PHONE_DISPLAY = '+1 (839) 244-3527';
const REPO = 'https://github.com/herdin72/cek-dulu-voice';
const VIDEO = 'https://youtu.be/hqih4MBathM';

export function landingPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cek Dulu — call before you pay</title>
<meta name="description" content="A bilingual Indonesian/English phone hotline that checks scams before you pay.">
<style>
  *{box-sizing:border-box}
  body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f6f7f9;color:#14171c;line-height:1.5}
  main{max-width:640px;margin:0 auto;padding:32px 20px 48px}
  h1{font-size:2rem;margin:0 0 8px}
  .pitch{font-size:1.1rem;color:#3b4250;margin:0 0 28px}
  .call{display:block;text-align:center;text-decoration:none;background:#e11d48;color:#fff;border-radius:14px;padding:22px 16px;font-size:1.6rem;font-weight:700}
  .call small{display:block;font-size:.95rem;font-weight:400;opacity:.9}
  section{background:#fff;border:1px solid #e3e6eb;border-radius:12px;padding:16px 20px;margin-top:20px}
  h2{font-size:1.05rem;margin:0 0 8px}
  ul{margin:0;padding-left:20px}
  li{margin:4px 0}
  .keys span{display:inline-block;background:#eef0f4;border-radius:6px;padding:2px 8px;font-weight:700;margin-right:4px}
  footer{margin-top:28px;font-size:.95rem;color:#3b4250}
  a{color:#1d4ed8}
  @media (prefers-color-scheme:dark){
    body{background:#111418;color:#eef0f4}.pitch,footer{color:#b8bfcc}
    section{background:#1a1e24;border-color:#2c323b}.keys span{background:#2c323b}a{color:#8ab4ff}
  }
</style>
</head>
<body>
<main>
  <h1>Cek Dulu — call before you pay</h1>
  <p class="pitch">A bilingual Indonesian/English phone hotline that checks suspicious job offers, messages and investments before you send any money.</p>

  <a class="call" href="tel:${PHONE_E164}">${PHONE_DISPLAY}<small>Tap to call · works from any phone (carrier rates may apply)</small></a>

  <section>
    <h2>Things you can say</h2>
    <ul>
      <li>"Someone on Telegram offered me 500 thousand rupiah a day to like videos, but I have to top up 100 thousand first."</li>
      <li>"A courier says my package is stuck and asks me to pay a fee by transfer."</li>
      <li>"A friend invited me to an investment that promises 10% profit every week."</li>
    </ul>
  </section>

  <section>
    <h2>Safe by design</h2>
    <p style="margin:0">Cek Dulu never asks for an OTP, PIN or card number. If you start reading one out, it cuts you off and reminds you never to share it with anyone.</p>
  </section>

  <section class="keys">
    <h2>Keypad</h2>
    <p style="margin:0"><span>1</span> Indonesian &nbsp; <span>2</span> English &nbsp; <span>0</span> end the call</p>
  </section>

  <footer>
    <p><a href="${VIDEO}">Watch the demo video</a> · <a href="${REPO}">Source code on GitHub</a> (MIT)</p>
    <p>Built with Twilio ConversationRelay, Cloudflare Workers, Gemini.</p>
  </footer>
</main>
</body>
</html>
`;
}
