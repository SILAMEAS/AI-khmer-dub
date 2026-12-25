"use client";
/**
 * Smaller helpers of the editor: your own subtitle files, the free Gemini key, the characters, a message when work is
 * done, and the space the projects take.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { matchCues, parseSubs, subtitleText } from "@/lib/srt";
import { api, clock, type Job, type Segment, type Voice } from "./common";

const post = (body: object) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

// ---------------------------------------------------------------- subtitle files

export type OwnFile = { id: string; name: string; language: "km" | "zh" | "en"; lines: number };
const NAMES = { km: "Khmer", zh: "Chinese", en: "English" };

/** A subtitle file for a new video: used instead of listening; a Khmer one also instead of translating. */
export function OwnSubtitles({ value, onChange, onError }: { value: OwnFile | null; onChange: (f: OwnFile | null) => void; onError: (e: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  async function pick(f: File) {
    setBusy(true);
    try {
      const r = await api<Omit<OwnFile, "name">>("/api/subtitles", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: f });
      onChange({ ...r, name: f.name });
    } catch (e) { onError((e as Error).message); } finally { setBusy(false); }
  }
  return (
    <>
      <label className="f">Your own subtitle file (optional)</label>
      <div className="row nowrap">
        <button type="button" className="btn ghost sm" disabled={busy} onClick={() => input.current?.click()}>{busy ? "Reading…" : value ? value.name.slice(0, 26) : "＋ .srt or .vtt"}</button>
        {value && <button type="button" className="btn ghost sm" aria-label="Without the subtitle file" onClick={() => onChange(null)}>✕</button>}
      </div>
      <input ref={input} type="file" accept=".srt,.vtt" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) pick(f); }} />
      <small className="note">{value ? `${NAMES[value.language]}, ${value.lines} lines – ${value.language === "km" ? "used as they are: no listening and no translating" : "translated to Khmer, no listening"}.`
        : "Khmer: goes straight to the voice. Chinese or English: only translated."}</small>
    </>
  );
}

/** A Khmer subtitle file put into the lines there are (translated somewhere else, or corrected by someone). */
export function ImportKhmer({ segs, onSegs, onError, srt }: { segs: Segment[]; onSegs: (s: Segment[]) => void; onError: (e: string) => void; srt: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [done, setDone] = useState("");
  async function pick(f: File) {
    const cues = parseSubs(subtitleText(new Uint8Array(await f.arrayBuffer())), true);
    if (!cues.length) { onError("No subtitles found in this file - it should be an .srt or .vtt file"); return; }
    if (cues.filter((c) => /[ក-៿]/.test(c.text)).length < cues.length / 2) { onError("These subtitles are not in Khmer"); return; }
    const km = matchCues(cues, segs), n = km.filter(Boolean).length;
    if (!n) { onError("The times in this file do not fit this video"); return; }
    onSegs(segs.map((s, i) => (km[i] ? { ...s, km: km[i]! } : s)));
    setDone(`${n} of ${segs.length} lines replaced (Ctrl+Z undoes it)`);
  }
  return (
    <details className="net">
      <summary>📄 Khmer from a file</summary>
      <small className="note">Download the original lines, translate the file anywhere you like, and bring it back: the Khmer goes into the same lines.</small>
      <div className="row">
        {srt && <a className="btn ghost sm" href={srt}>⬇ Original .srt</a>}
        <button type="button" className="btn ghost sm" onClick={() => input.current?.click()}>⬆ Khmer .srt</button>
      </div>
      <input ref={input} type="file" accept=".srt,.vtt" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) pick(f).catch((x) => onError((x as Error).message)); }} />
      {done && <small className="ok-note">{done}</small>}
    </details>
  );
}

// ---------------------------------------------------------------- translation by Gemini

type Key = { on: boolean; end: string; models: string[] };
export function GeminiKey({ onState }: { onState: (on: boolean) => void }) {
  const [state, setState] = useState<Key | null>(null);
  const [key, setKey] = useState(""), [busy, setBusy] = useState(false), [err, setErr] = useState("");
  const told = useRef(onState);
  told.current = onState;
  const take = (k: Key) => { setState(k); told.current(k.on); };
  useEffect(() => { api<Key>("/api/gemini").then(take).catch(() => {}); }, []);
  if (!state) return null;
  async function go(init: RequestInit) {
    setBusy(true); setErr("");
    try { take(await api<Key>("/api/gemini", init)); setKey(""); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }
  return (
    <details className="net">
      <summary>✨ Better translation: {state.on ? "Gemini is on" : "add a free Gemini key"}</summary>
      {state.on ? (
        <div className="row"><span className="note">Key …{state.end}</span>
          <button type="button" className="btn ghost sm" disabled={busy} onClick={() => go({ method: "DELETE" })}>Remove the key</button></div>
      ) : (
        <>
          <small className="note">Google&apos;s AI reads the whole story, so names and “he / she” come out right more often. Get a key at{" "}
            <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">aistudio.google.com/apikey</a> and paste it here.</small>
          <div className="row nowrap">
            <input type="password" autoComplete="off" value={key} placeholder="Gemini key" onChange={(e) => setKey(e.target.value)} />
            <button type="button" className="btn ghost sm" disabled={busy || !key.trim()} onClick={() => go(post({ key }))}>{busy ? "Checking…" : "Save"}</button>
          </div>
        </>
      )}
      {err && <small className="err">{err}</small>}
      <small className="note">It stays free as long as billing is off in your Google project. The lines are sent to Google, which may use them to improve its products on
        the free plan. When the day&apos;s free requests are used up, Google Translate does the rest.</small>
    </details>
  );
}

/** Every line of a finished project translated once more. */
export function TranslateAll({ jobId, disabled, onDone, onError }: { jobId: string; disabled: boolean; onDone: (km: string[]) => void; onError: (e: string) => void }) {
  const [busy, setBusy] = useState(false), [done, setDone] = useState("");
  async function go() {
    if (!confirm("Translate every line again with Gemini? Khmer you changed by hand is replaced too (Ctrl+Z brings it back).")) return;
    setBusy(true); setDone("");
    try {
      const r = await api<{ km: string[]; done: number }>(`/api/jobs/${jobId}/translate`, post({ all: true }));
      onDone(r.km);
      setDone(r.done < r.km.length ? `${r.done} of ${r.km.length} lines done; the others stay as they were` : "All lines translated again");
    } catch (e) { onError((e as Error).message); } finally { setBusy(false); }
  }
  return (
    <div className="row"><button type="button" className="btn ghost sm" disabled={busy || disabled} onClick={go}>{busy ? "✨ Gemini is translating…" : "✨ Translate all again"}</button>
      {done && <small className="ok-note">{done}</small>}</div>
  );
}

// ---------------------------------------------------------------- characters

/** Who is in the video: found by the sound of their voices, named by you, each with one voice for all their lines. */
export function Characters({ jobId, segs, auto, canFind, busy, onFound, onChange, onGo, onError }: {
  jobId: string; segs: Segment[]; auto: boolean; canFind: boolean; busy: boolean; onFound: (who: string[]) => void;
  onChange: (who: string, p: Partial<Segment>) => void; onGo: (i: number) => void; onError: (e: string) => void;
}) {
  const [finding, setFinding] = useState(false), [all, setAll] = useState(false);
  const people = useMemo(() => {
    const m = new Map<string, { n: number; male: number; first: number; seconds: number }>();
    segs.forEach((s, i) => {
      if (!s.who) return;
      const p = m.get(s.who) ?? { n: 0, male: 0, first: i, seconds: 0 };
      p.n++; p.seconds += s.end - s.start; if (s.voice === "male") p.male++;
      if (segs[p.first].end - segs[p.first].start < 1.5 && s.end - s.start >= 1.5) p.first = i; // a line long enough to know the voice by
      m.set(s.who, p);
    });
    return [...m].sort((a, b) => b[1].seconds - a[1].seconds);
  }, [segs]);
  const mixed = people.filter(([, p]) => p.male && p.male < p.n);
  async function find() {
    if (people.length && !confirm("Look for the characters again? The names given so far are replaced (Ctrl+Z brings them back).")) return;
    setFinding(true);
    try { onFound((await api<{ who: string[] }>(`/api/jobs/${jobId}/people`, { method: "POST" })).who); }
    catch (e) { onError((e as Error).message); } finally { setFinding(false); }
  }
  return (
    <div className="people">
      <div className="row between"><h4>👥 Characters</h4>
        <button type="button" className="btn ghost sm" disabled={!canFind || finding || busy} title={canFind ? "By the sound of their voices" : "Run start.cmd once: setup installs what this needs"} onClick={find}>
          {finding ? "Listening…" : people.length ? "↻ Find again" : "🔍 Find them"}</button></div>
      {!people.length && <small className="note">Finds who says each line, so a character gets one voice in the whole video. Takes a minute or two for a film. You can also type a name at a line.</small>}
      {(all ? people : people.slice(0, 8)).map(([who, p]) => (
        <div key={who} className="person">
          <Name who={who} onName={(name) => onChange(who, { who: name })} />
          <button type="button" className="btn ghost sm" title={`Go to a line of ${who} (${clock(segs[p.first].start)})`} onClick={() => onGo(p.first)}>{p.n}</button>
          {auto && (["male", "female"] as Voice[]).map((g) => (
            <button type="button" key={g} className={`btn ghost sm ${(g === "male" ? p.male === p.n : p.male === 0) ? "on" : ""}`} title={`${g === "male" ? "Boy" : "Girl"} voice for all ${p.n} lines`}
              onClick={() => onChange(who, { voice: g })}>{g === "male" ? "👦" : "👧"}{p.male && p.male < p.n ? <small>{g === "male" ? p.male : p.n - p.male}</small> : null}</button>
          ))}
        </div>
      ))}
      {people.length > 8 && <button type="button" className="btn ghost sm" onClick={() => setAll(!all)}>{all ? "Fewer" : `${people.length - 8} more`}</button>}
      {people.length > 0 && <small className="note">Is one person listed twice? Give both the same name. The number goes to one of their lines.
        {auto && mixed.length > 0 && ` ${mixed.length} ${mixed.length > 1 ? "characters have" : "character has"} boy and girl lines: choose one.`}</small>}
    </div>
  );
}
function Name({ who, onName }: { who: string; onName: (n: string) => void }) {
  const [name, setName] = useState(who);
  useEffect(() => setName(who), [who]);
  const done = () => { const n = name.trim(); if (!n) setName(who); else if (n !== who) onName(n); };
  return <input type="text" className="km" value={name} maxLength={40} aria-label="Name of the character" onChange={(e) => setName(e.target.value)} onBlur={done}
    onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />;
}

// ---------------------------------------------------------------- a message when work is done

const TELL = "khmerDubTell";
const canTell = () => typeof Notification !== "undefined";
const wanted = () => { try { return localStorage.getItem(TELL) === "1"; } catch { return false; } };
/** Shown by Windows, only when this page is not what you are looking at. */
export function tell(title: string, body: string) {
  if (!wanted() || !canTell() || Notification.permission !== "granted" || document.visibilityState === "visible" && document.hasFocus()) return;
  try { const n = new Notification(title, { body, icon: "/icon.svg" }); n.onclick = () => { window.focus(); n.close(); }; } catch { /* not allowed here */ }
}
export function TellMe() {
  const [on, setOn] = useState(false), [no, setNo] = useState(false);
  useEffect(() => setOn(wanted() && canTell() && Notification.permission === "granted"), []);
  async function change(want: boolean) {
    const ok = want && canTell() && await Notification.requestPermission() === "granted";
    setNo(want && !ok); setOn(ok);
    try { localStorage.setItem(TELL, ok ? "1" : "0"); } catch { /* private window */ }
  }
  return <label className="check"><input type="checkbox" checked={on} onChange={(e) => change(e.target.checked)} />
    <span>🔔 Tell me when it is ready<small>{no ? "The browser does not allow messages from this page: click the icon beside the address to allow them" : "A Windows message, so you can do something else meanwhile"}</small></span></label>;
}

// ---------------------------------------------------------------- space

type Space = { projects: Record<string, { total: number; work: number }>; cache: number };
const gb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`);
export function Storage({ keep, projects }: { keep?: string; projects: Job[] }) {
  const [space, setSpace] = useState<Space | null>(null), [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [note, setNote] = useState("");
  useEffect(() => { if (open) api<Space>("/api/storage").then(setSpace).catch((e) => setNote((e as Error).message)); }, [open, projects.length]);
  const sums = space && Object.entries(space.projects).reduce((s, [id, p]) => ({ total: s.total + p.total, work: s.work + (id === keep ? 0 : p.work) }), { total: 0, work: 0 });
  const free = sums ? sums.work + space.cache : 0;
  async function clean() {
    setBusy(true); setNote("");
    try { const r = await api<Space & { freed: number }>("/api/storage", post({ keep })); setSpace(r); setNote(`${gb(r.freed)} freed`); }
    catch (e) { setNote((e as Error).message); } finally { setBusy(false); }
  }
  return (
    <details className="net" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>💾 Space used</summary>
      {!space ? <small className="note">{note || "Counting…"}</small> : <>
        {projects.map((p) => space.projects[p.id] && <div key={p.id} className="row between nowrap space"><span>{p.meta?.title || p.title || p.id}</span><b>{gb(space.projects[p.id].total)}</b></div>)}
        <div className="row between nowrap space"><span>Speed cache</span><b>{gb(space.cache)}</b></div>
        <button type="button" className="btn ghost sm" disabled={busy || free < 1e6} onClick={clean}>{busy ? "Cleaning…" : `🧹 Free ${gb(free)}`}</button>
        <small className="note">Removes only what is made again when needed: the speed cache and the separated sound of projects that are not open (opening one then takes a few minutes for it).
          Videos, texts, voices and exports stay. {note}</small></>}
    </details>
  );
}
