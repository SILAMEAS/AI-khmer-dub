/** Reading subtitle files (.srt, .vtt). Shared by the server and the editor; no Node imports here. */
export type Cue = { start: number; end: number; text: string };

/** "00:01:02,345", "01:02.345" or "1:02:03.4" -> seconds. */
function seconds(t: string): number {
  const p = t.trim().replace(",", ".").split(":").map(Number);
  return p.reduce((acc, v) => acc * 60 + v, 0);
}

/** One line of text without styling, sound tags ([Music], (laughs), ♪) or speaker dashes. */
function clean(t: string): string {
  return t
    .replace(/\{\\[^}]*\}/g, "")        // ASS tags
    .replace(/<[^>]+>/g, "")            // <i>, <font>, <c.colorE5E5E5>, VTT timestamps
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/[\[(（【][^\])）】]*[\])）】]/g, "") // sound tags
    .replace(/♪/g, "")
    .replace(/^\s*[-–]\s*/, "")        // "- line" when two people speak in one cue
    .trim();
}

/** SRT or WebVTT text -> cues in time order; repeated cues (rolling captions) are merged unless `every` one is wanted. */
export function parseSubs(raw: string, every = false): Cue[] {
  const cues: Cue[] = [];
  for (const block of raw.replace(/^﻿/, "").replace(/\r/g, "").split(/\n\s*\n/)) {
    const rows = block.split("\n");
    const at = rows.findIndex((r) => r.includes("-->"));
    if (at < 0) continue;
    const m = rows[at].match(/([\d:.,]+)\s*-->\s*([\d:.,]+)/);
    if (!m) continue;
    const start = seconds(m[1]), end = seconds(m[2]);
    const parts = rows.slice(at + 1).map(clean).filter(Boolean);
    if (!parts.length || !(end > start)) continue;
    // Chinese lines join without a space
    const text = parts.reduce((a, b) => a + (/[　-鿿＀-￯]$/.test(a) ? "" : " ") + b);
    const prev = cues[cues.length - 1];
    if (!every && prev && prev.text === text && start - prev.end < 0.5) { prev.end = Math.max(prev.end, end); continue; }
    cues.push({ start, end, text });
  }
  return cues.sort((a, b) => a.start - b.start);
}

/** The bytes of a subtitle file as text: UTF-8 or UTF-16, else the Chinese encoding (GB18030) many Chinese files are in. */
export function subtitleText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return new TextDecoder("gb18030").decode(bytes); }
}

/**
 * A Khmer subtitle file laid over the lines: as many as there are lines, one after the other; else each cue goes to the
 * line it overlaps most. Lines without a cue keep their text (undefined here).
 */
export function matchCues(cues: Cue[], lines: { start: number; end: number }[]): (string | undefined)[] {
  const near = cues.length === lines.length && cues.every((c, i) => Math.abs(c.start - lines[i].start) < 3);
  if (near) return cues.map((c) => c.text);
  const out: (string | undefined)[] = lines.map(() => undefined);
  let from = 0;
  for (const c of cues) {
    while (from < lines.length && lines[from].end <= c.start) from++;
    let best = -1, most = 0;
    for (let i = from; i < lines.length && lines[i].start < c.end; i++) {
      const both = Math.min(c.end, lines[i].end) - Math.max(c.start, lines[i].start);
      if (both > most) { most = both; best = i; }
    }
    if (best >= 0) out[best] = out[best] ? `${out[best]} ${c.text}` : c.text;
  }
  return out;
}
