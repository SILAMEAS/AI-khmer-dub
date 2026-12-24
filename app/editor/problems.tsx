/**
 * What went wrong, said exactly: which line has no Khmer voice or no Khmer text and why, each with its own retry;
 * and what to do about an error that stopped a whole step.
 */
import { useState } from "react";
import { clock, type Issue, type Segment } from "./common";

/** What to do about an error, in plain words (null: the message says enough). */
export function adviceFor(error: string): string | null {
  const has = (r: RegExp) => r.test(error);
  if (has(/Server restarted/i)) return "The app was closed while it was working. Retry goes on from there.";
  if (has(/The voice program/i)) return "The program that copies the actors' voices could not run. Close other programs and retry. If it fails again, close the app and run start.cmd, which repairs it - or choose the Auto voice.";
  if (has(/ENOSPC|no space left|drive is full/i)) return "The drive is full. Free some space on it, then retry.";
  if (has(/EBUSY|EPERM|EACCES|being used by another|Permission denied/i)) return "Another program is using a file of this project (a video player, Explorer). Close it, then retry.";
  if (has(/bad allocation|out of memory|failed to allocate|ENOMEM|3221225477/i)) return "The PC ran out of memory. Close other programs, then retry.";
  if (has(/fetch failed|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRE|network|timed out/i)) return "The internet connection failed. Check it, then retry.";
  return null;
}

export function Problems({ issues, segs, busy, selected, translating, onPick, onVoice, onVoices, onText }: {
  issues: Issue[]; segs: Segment[]; busy: boolean; selected: number | null; translating: number | null;
  onPick: (i: number, t: number) => void; onVoice: (i: number) => void; onVoices: () => void; onText: (i: number) => void;
}) {
  const [open, setOpen] = useState(true);
  const voices = issues.filter((x) => x.kind === "voice").length;
  if (!issues.length) return null;
  return (
    <div className="problems">
      <div className="problems-head">
        <button type="button" className="problems-title" onClick={() => setOpen(!open)}>{open ? "▾" : "▸"} {issues.length} {issues.length > 1 ? "problems" : "problem"}</button>
        {voices > 1 && <button type="button" className="btn retry sm" disabled={busy} onClick={onVoices}>↻ All {voices} voices</button>}
      </div>
      {open && <div className="problems-list">
        {issues.map(({ line, kind, why }) => segs[line] && (
          <div key={`${kind}${line}`} className={`problem ${selected === line ? "on" : ""}`}>
            <button type="button" className="problem-go" onClick={() => onPick(line, segs[line].start)}>
              <b>Line {line + 1} · {clock(segs[line].start)}</b><small>{why}</small></button>
            {kind === "voice"
              ? <button type="button" className="btn ghost sm" disabled={busy} onClick={() => onVoice(line)}>↻ Voice</button>
              : kind === "text" && <button type="button" className="btn ghost sm" disabled={busy || translating !== null} onClick={() => onText(line)}>{translating === line ? "…" : "↻ Translate"}</button>}
          </div>
        ))}
      </div>}
    </div>
  );
}
