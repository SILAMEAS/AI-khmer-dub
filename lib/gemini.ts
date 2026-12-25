/**
 * Translation by Google's Gemini, with your own free key (branding/gemini.json, never sent to the browser or put in git).
 * It is given the whole story first (who is who, how names are written in Khmer), then the lines in batches, each with the
 * lines around it: names, "he / she" and jokes come out right far more often than line by line.
 *
 * Free keys allow only some requests a day, so there are few big ones; when one model's are used up the next is asked,
 * and lib/pipeline.ts gives whatever is left to Google Translate.
 */
import { fs, path } from "./rt";
import { BRANDING_DIR, type GlossEntry } from "./branding";
import { checkStop, stopSignal } from "./stop";

const FILE = path.join(BRANDING_DIR, "gemini.json");
const HOST = process.env.GEMINI_HOST || "https://generativelanguage.googleapis.com"; // (another address only for tests)
const SMALL_WAITS = Number(process.env.GEMINI_PATIENCE) || 45_000; // ms: the small models answer in 8-17 s, or hang
type Saved = { key: string; models: string[] };

function saved(): Saved | null {
  try {
    const s = JSON.parse(fs.readFileSync(FILE, "utf8")) as Saved;
    return s.key && s.models?.length ? s : null;
  } catch { return null; }
}
export const geminiKey = () => !!saved();
/** What the page may know: that there is a key and its last letters, not the key. */
export const geminiState = () => { const s = saved(); return { on: !!s, end: s ? s.key.slice(-4) : "", models: s?.models ?? [] }; };
export const forgetGemini = () => fs.rmSync(FILE, { force: true });

class Refused extends Error {
  constructor(message: string, public kind: "key" | "quota" | "busy" | "down" | "other", public wait = 0) { super(message); }
}

async function call(key: string, what: string, body?: object, dropped?: AbortSignal): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(`${HOST}/v1beta/${what}`, {
      method: body ? "POST" : "GET", headers: { "x-goog-api-key": key, "Content-Type": "application/json" }, body: body && JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(!body ? 30_000 : /lite/.test(what) ? SMALL_WAITS : 110_000), ...(stopSignal() ? [stopSignal()!] : []), ...(dropped ? [dropped] : [])]) });
  } catch (e) {
    checkStop();
    throw new Refused(`Gemini did not answer (${e instanceof Error ? e.message : e})`, "down");
  }
  const data = await res.json().catch(() => ({})) as { error?: { message?: string; details?: { retryDelay?: string; violations?: { quotaId?: string }[] }[] } };
  if (res.ok) return data as Record<string, unknown>;
  const said = data.error?.message ?? `HTTP ${res.status}`, details = data.error?.details ?? [];
  if (res.status === 429) {
    const day = /per ?day/i.test(said + details.flatMap((d) => d.violations ?? []).map((v) => v.quotaId).join(" "));
    const wait = parseFloat(details.find((d) => d.retryDelay)?.retryDelay ?? "") || 20;
    throw new Refused(day ? "today's free Gemini requests are used up" : "too many Gemini requests at once", day ? "quota" : "busy", wait);
  }
  if (res.status >= 500) throw new Refused("Gemini is overloaded", "down", 2);
  if (/location is not supported/i.test(said)) throw new Refused("Google does not offer Gemini where this connection comes from (a VPN or proxy?)", "key");
  if (res.status === 401 || res.status === 403 || /API key/i.test(said)) throw new Refused("Google refused the Gemini key: " + said.slice(0, 160), "key");
  throw new Refused(`Gemini: ${said.slice(0, 200)}`, "other");
}

/** Checks a key by asking which models it may use (costs no free request) and keeps it. */
export async function saveGemini(key: string) {
  key = key.trim();
  if (!/^[\w.-]{20,200}$/.test(key)) throw new Error("That does not look like a Gemini key - copy it whole from Google AI Studio");
  const names: string[] = [];
  let page = "";
  do {
    const r = await call(key, `models?pageSize=1000${page && `&pageToken=${encodeURIComponent(page)}`}`) as { models?: { name: string; supportedGenerationMethods?: string[] }[]; nextPageToken?: string };
    names.push(...(r.models ?? []).filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent")).map((m) => m.name.replace(/^models\//, "")));
    page = r.nextPageToken ?? "";
  } while (page);
  // the stable Flash models, newest first (the best that are free), then the smaller Flash-Lite, which allow more a day
  const pick = (re: RegExp) => names.flatMap((n) => { const m = n.match(re); return m ? [[+m[1], n] as [number, string]] : []; })
    .sort((a, b) => b[0] - a[0]).slice(0, 2).map(([, n]) => n);
  const models = [...pick(/^gemini-(\d+(?:\.\d+)?)-flash$/), ...pick(/^gemini-(\d+(?:\.\d+)?)-flash-lite$/)];
  if (!models.length) throw new Error("This key has no Gemini Flash model");
  fs.mkdirSync(BRANDING_DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify({ key, models } satisfies Saved, null, 1), "utf8");
}

export type Ask = { text: string; seconds?: number; voice?: string; who?: string };
const BATCH = 80, AROUND = 12, AT_ONCE = 4, BUSY_TRIES = 4;
const PATIENCE = Number(process.env.GEMINI_PATIENCE) || 40_000; // ms a big model gets before a small one is asked beside it (it answers in 8-17 s)
/** Letters that are neither Khmer nor Latin (Thai, Burmese, Chinese...): now and then one slips in, and the Khmer voice can't say it. */
const FOREIGN = /[^\p{Script=Khmer}\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;
/** "Spanish" for "es": speech may be in any language. */
const languageName = (code: string) => { try { return new Intl.DisplayNames("en", { type: "language" }).of(code) || code; } catch { return "the original language"; } };

/** Asks the models one after another, until one answers. */
function asker(s: Saved, single = false) {
  let models = single && s.models.length > 1 ? [...s.models].reverse() : [...s.models]; // one line: not one of the few big requests
  const plain = new Set<string>(); // models that don't know the thinking setting
  const isSmall = (m: string) => /lite/.test(m);

  const once = async (model: string, system: string, text: string, schema: object, dropped?: AbortSignal): Promise<unknown> => {
    const think = !plain.has(model);
    let r: { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
    try {
      r = await call(s.key, `models/${model}:generateContent`, {
        systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts: [{ text }] }],
        generationConfig: { responseMimeType: "application/json", responseSchema: schema, maxOutputTokens: 60_000,
          ...(think && { thinkingConfig: { thinkingLevel: "LOW" } }) },
      }, dropped);
    } catch (e) {
      if (!(e instanceof Refused && e.kind === "other" && /think/i.test(e.message) && think)) throw e;
      plain.add(model);
      return once(model, system, text, schema, dropped);
    }
    const out = (r.candidates?.[0]?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? "").join("");
    try { return JSON.parse(out); } catch { return null; } // blocked, or cut off: those lines are asked for again, or left to Google Translate
  };

  /** A big model that takes long gets a small one beside it: the first answer is taken. */
  const quickest = async (model: string, system: string, text: string, schema: object): Promise<unknown> => {
    if (isSmall(model) || !models.some(isSmall)) return once(model, system, text, schema);
    const helper = async () => { // the small ones one after another, as they too can hang
      let last: unknown;
      for (const m of models.filter(isSmall)) {
        try {
          const v = await once(m, system, text, schema, ctl.signal);
          models = [m, ...models.filter((x) => isSmall(x) && x !== m)]; // it was quicker: the other batches go straight to it
          return v;
        } catch (e) { last = e; if (ctl.signal.aborted) break; }
      }
      throw last;
    };
    const ctl = new AbortController(), first = once(model, system, text, schema, ctl.signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((r) => { timer = setTimeout(() => r("late"), PATIENCE); });
    try {
      const got = await Promise.race([first.then((v) => ({ v })), late]);
      if (got !== "late") return got.v;
      return await Promise.any([first, helper()]).catch(() => first); // (both failed: as the big one says)
    } finally { clearTimeout(timer); ctl.abort(); first.catch(() => {}); }
  };

  const ask = async (system: string, text: string, schema: object): Promise<unknown> => {
    for (let tries = 0; ;) {
      checkStop();
      const model = models[0];
      if (!model) throw new Error("today's free Gemini requests are used up");
      try { return await quickest(model, system, text, schema); } catch (e) {
        if (!(e instanceof Refused) || e.kind === "key") throw e;
        if (e.kind === "busy" && ++tries < BUSY_TRIES) {
          await new Promise((r) => setTimeout(r, Math.min(65, Math.max(e.wait, 3 * tries)) * 1000));
          continue;
        }
        // overloaded (often so for the newest free model): asked once more, then the next one; no answer at all: the next at once
        if (e.kind === "down" && e.wait && !tries++) { await new Promise((r) => setTimeout(r, e.wait * 1000)); continue; }
        // (when the big model is overloaded its older sister is too: straight to the small ones, which answer in seconds)
        if (e.kind === "down" && !isSmall(model) && models.some(isSmall)) models = models.filter(isSmall);
        else if (models[0] === model) models = models.slice(1); // (another batch may have moved on already)
        tries = 0;
        if (!models.length) throw e;
      }
    }
  };
  return { ask, small: () => { if (s.models.some(isSmall)) models = s.models.filter(isSmall); } };
}

/** The story and its people, for the translation to go by ("" when it can't be told). Can be asked for before the lines are ready. */
export async function geminiStory(texts: string[], language: string): Promise<string> {
  const s = saved();
  if (!s || texts.length <= 20) return "";
  try {
    const told = await asker(s).ask(
      `You prepare the Khmer dubbing of a video. Read its ${languageName(language)} dialogue and list, in short: every person's name with ONE Khmer spelling to use everywhere, `
      + "whether each is a man or a woman, who is related to whom and how they address each other, and what the story is about (two sentences).",
      texts.join("\n").slice(0, 200_000),
      { type: "OBJECT", properties: { story: { type: "STRING" }, people: { type: "ARRAY", items: { type: "OBJECT",
        properties: { name: { type: "STRING" }, khmer: { type: "STRING" }, about: { type: "STRING" } }, required: ["name", "khmer"] } } }, required: ["people"] },
    ) as { story?: string; people?: { name: string; khmer: string; about?: string }[] } | null;
    if (!told) return "";
    return `\n\nThe story: ${told.story ?? ""}\nPeople:\n${(told.people ?? []).map((p) => `${p.name} = ${p.khmer}${p.about ? ` (${p.about})` : ""}`).join("\n")}`;
  } catch { return ""; } // (the lines are translated without it; a key that is refused shows there)
}

/**
 * Translates `lines[i]` for each i of `open`; `got` is called with every Khmer line, `batch` after each batch. `story`: from geminiStory.
 * Throws when it can't go on (the lines given so far stay).
 */
export async function geminiTranslate(lines: Ask[], open: number[], language: string, glossary: GlossEntry[],
                                      got: (i: number, km: string) => void, batch: () => void, story?: Promise<string>) {
  const s = saved();
  if (!s) throw new Error("No Gemini key");
  const { ask, small } = asker(s, lines.length === 1);

  const from = languageName(language);
  const notes = open.length > 20 ? await (story ?? geminiStory(lines.map((l) => l.text), language)) : ""; // without it the batches are still translated
  checkStop();
  const words = glossary.slice(0, 200).map((g) => `${g.from} = ${g.to}`).join("\n");
  const system = `You translate film dialogue from ${from} into Khmer that people really say, for a voice actor to speak. `
    + "Translate the meaning, not word by word; natural spoken Khmer with the pronouns and politeness that fit who speaks to whom. "
    + "Each line has the seconds there are to say it (s): keep it short enough. Write everything in Khmer script, also names and numbers. "
    + "Give exactly one translation for each line number n in \"lines\", never join or split lines. \"before\" and \"after\" are only there to understand; do not translate them."
    + (words && `\n\nAlways use these words:\n${words}`) + notes;
  const schema = { type: "ARRAY", items: { type: "OBJECT", properties: { n: { type: "INTEGER" }, km: { type: "STRING" } }, required: ["n", "km"] } };

  let batches: number[][] = [], next = 0, failure: unknown;
  const left = new Set(open);
  const split = (all: number[]) => { batches = []; next = 0; for (let k = 0; k < all.length; k += BATCH) batches.push(all.slice(k, k + BATCH)); };
  const worker = async () => {
    while (next < batches.length && !failure) {
      const mine = batches[next++], want = new Set(mine), a = mine[0], b = mine[mine.length - 1];
      try {
        const out = await ask(system, JSON.stringify({
          before: lines.slice(Math.max(0, a - AROUND), a).map((l) => l.text),
          lines: mine.map((n) => ({ n, text: lines[n].text, ...(lines[n].seconds && { s: Math.round(lines[n].seconds! * 10) / 10 }),
            ...(lines[n].who && !/^Person \d+$/.test(lines[n].who!) && { speaker: lines[n].who }) })),
          after: lines.slice(b + 1, b + 1 + AROUND).map((l) => l.text),
        }), schema);
        for (const x of Array.isArray(out) ? out as { n?: unknown; km?: unknown }[] : []) {
          if (typeof x?.n === "number" && typeof x.km === "string" && want.has(x.n) && !FOREIGN.test(x.km)) { want.delete(x.n); left.delete(x.n); got(x.n, x.km); }
        }
        batch();
      } catch (e) { failure ??= e; }
    }
  };
  const all = () => Promise.all(Array.from({ length: Math.min(AT_ONCE, batches.length) }, worker));
  split(open);
  await all();
  // lines left out, or with a foreign letter in them: once more, by the small models
  if (!failure && left.size && left.size < open.length) { small(); split([...left]); await all(); }
  if (failure) throw failure;
}
