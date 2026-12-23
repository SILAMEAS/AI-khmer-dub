// Checks the two online services the app cannot work without, from this PC:
//   - Google's translator (Khmer text)
//   - Microsoft's Khmer voices
// Setup runs it at the end; run it alone with: npm run check
import { HttpsProxyAgent } from "https-proxy-agent";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import { ProxyAgent, setGlobalDispatcher } from "undici";

const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || "";
const viaProxy = /^https?:\/\//i.test(proxy);
if (viaProxy) setGlobalDispatcher(new ProxyAgent(proxy));
const reason = (e) => [e?.message ?? String(e), e?.cause?.message].filter(Boolean).join(" - ");

// the same addresses as ENDPOINTS in lib/pipeline.ts
async function text() {
  let last;
  for (const host of ["clients5.google.com", "translate.googleapis.com", "translate.google.com"]) {
    try {
      const res = await fetch(`https://${host}/translate_a/t?client=dict-chrome-ex&sl=en&tl=km`, {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: new URLSearchParams({ q: "Hello friend" }), signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (/[\u1780-\u17FF]/.test(await res.text())) return;
      throw new Error("the answer has no Khmer in it");
    } catch (e) { last = new Error(`${host}: ${reason(e)}`); }
  }
  throw last;
}

async function voice(name) {
  const tts = new MsEdgeTTS({ agent: viaProxy ? new HttpsProxyAgent(proxy) : undefined });
  let timer;
  try {
    await Promise.race([(async () => {
      await tts.setMetadata(name, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
      let size = 0;
      for await (const c of tts.toStream("សួស្តី").audioStream) size += c.length;
      if (!size) throw new Error("the service sent no sound");
    })(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("no answer in 30 s")), 30_000); })]);
  } finally { clearTimeout(timer); tts.close(); }
}

const checks = [
  ["Khmer text (Google Translate)", text],
  ["Khmer voice, female (Microsoft)", () => voice("km-KH-SreymomNeural")],
  ["Khmer voice, male (Microsoft)", () => voice("km-KH-PisethNeural")],
];
const results = await Promise.all(checks.map(([label, fn]) => fn().then(() => [label], (e) => [label, reason(e)])));
for (const [label, why] of results) console.log(why ? `  ✗ ${label}: ${why}` : `  ✓ ${label}`);
process.exitCode = results.some(([, why]) => why) ? 1 : 0;
