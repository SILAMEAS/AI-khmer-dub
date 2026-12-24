/**
 * Stopping a job. Everything a job does runs inside stoppable(signal, ...): every program it starts (lib/tools.ts
 * run), every wait and every request finds the signal by itself, without it being handed through all the steps.
 * Work outside a job (previews, a pasted link's download) has no signal here and is not affected.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";

// on globalThis: every route bundle has its own copy of this file, and they must all see the same signal
const g = globalThis as unknown as { __khmerStop?: AsyncLocalStorage<AbortSignal | undefined> };
const store = (g.__khmerStop ??= new AsyncLocalStorage<AbortSignal | undefined>());

export class Stopped extends Error {
  constructor() { super("Stopped"); }
}

/** The signal of the job this code runs for (undefined outside a job). */
export const stopSignal = () => store.getStore();
export const stoppable = <T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> => store.run(signal, fn);
/** Work whose result other jobs use too (what ffmpeg can do, updating yt-dlp): one job's stop must not end it. */
export const forEveryone = <T>(fn: () => Promise<T>): Promise<T> => store.run(undefined, fn);

/** Ends the job here when it was stopped. */
export function checkStop() {
  if (stopSignal()?.aborted) throw new Stopped();
}

/** `p`, or Stopped as soon as the job is stopped. */
export function orStop<T>(p: Promise<T>): Promise<T> {
  const s = stopSignal();
  if (!s) return p;
  return new Promise<T>((resolve, reject) => {
    const halt = () => reject(new Stopped());
    if (s.aborted) halt(); else s.addEventListener("abort", halt, { once: true });
    p.then(resolve, reject).finally(() => s.removeEventListener("abort", halt));
  });
}

/** Promise.all; when the job is stopped it waits until every one has ended, so nothing writes files afterwards. */
export async function allOrStop<T>(ps: Promise<T>[]): Promise<T[]> {
  try { return await Promise.all(ps); } catch (e) {
    if (stopSignal()?.aborted) await Promise.allSettled(ps);
    throw e;
  }
}

/** Ends a program started without run() (the sound pipes) when the job is stopped. */
export function killOnStop(p: ChildProcess) {
  const s = stopSignal();
  if (!s) return;
  const halt = () => { p.kill(); };
  if (s.aborted) halt(); else s.addEventListener("abort", halt, { once: true });
  p.once("close", () => s.removeEventListener("abort", halt));
}
