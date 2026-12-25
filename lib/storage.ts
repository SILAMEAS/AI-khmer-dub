/** What takes space, and what of it can go because the app makes it again when needed. */
import { fs, fsp, path } from "./rt";
import { jobDir, jobs } from "./jobs";
import { BACKGROUND, VOCALS } from "./stems";
import { MODELS_DIR } from "./tools";

const CACHE = path.join(MODELS_DIR, "mdx", "cache");

async function size(p: string): Promise<number> {
  const s = await fsp.stat(p).catch(() => null);
  if (!s) return 0;
  if (!s.isDirectory()) return s.size;
  const inside = await fsp.readdir(p).catch(() => [] as string[]);
  return (await Promise.all(inside.map((n) => size(path.join(p, n))))).reduce((a, b) => a + b, 0);
}

/** Files of a project that are made again by themselves: the separated sound (minutes) and the lined-up voice clips (seconds). */
async function workFiles(id: string): Promise<string[]> {
  const jd = jobDir(id), tts = path.join(jd, "tts");
  const clips = (await fsp.readdir(tts).catch(() => [] as string[])).filter((n) => /^(\d+\.(pcm|f32)|clips\.json)$/.test(n));
  return [path.join(jd, VOCALS), path.join(jd, BACKGROUND), ...clips.map((n) => path.join(tts, n))].filter((f) => fs.existsSync(f));
}
const resting = (id: string) => { const j = jobs.get(id); return !!j && !j.task && j.status !== "running" && j.status !== "queued"; };

export async function storage() {
  const projects: Record<string, { total: number; work: number }> = {};
  for (const id of jobs.keys()) {
    const work = (await Promise.all((await workFiles(id)).map(size))).reduce((a, b) => a + b, 0);
    projects[id] = { total: await size(jobDir(id)), work };
  }
  return { projects, cache: await size(CACHE) };
}

/** Frees the work files of the projects that are not working (`keep`: the one that is open) and the separation's cache. */
export async function cleanUp(keep?: string): Promise<number> {
  let freed = 0;
  const drop = async (f: string) => {
    const n = await size(f);
    try { await fsp.rm(f, { recursive: true, force: true }); freed += n; } catch { /* in use: it stays */ }
  };
  for (const id of [...jobs.keys()]) {
    if (id === keep || !resting(id)) continue;
    for (const f of await workFiles(id)) await drop(f);
  }
  if (![...jobs.values()].some((j) => j.task || j.status === "running")) {
    for (const n of await fsp.readdir(CACHE).catch(() => [] as string[])) await drop(path.join(CACHE, n));
  }
  return freed;
}
