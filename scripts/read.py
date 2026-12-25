"""
Reads the subtitles that are part of the picture (Chinese or English), so nothing has to be recognised by ear.
Started by lib/stems.ts for lib/pipeline.ts.

  python read.py read <request.json> <result.json>
  python read.py check - -              (does everything load? npm run setup asks)

read      {"input", "ffmpeg", "width", "height", "from", "to", "language"}   "zh", "en" or "auto"
          -> {"language": "zh"|"en"|null, "lines": [[start, end, text], ...]}   null: no subtitles in the picture

First some 60 moments of the video are looked at (a few seconds): is there text, always at the same height, that keeps
changing? Without it that is all. Else only that strip of the picture is read, five times a second, and each subtitle
once, when it changes. PP-OCRv6 (PaddleOCR, Apache 2.0) on OpenVINO.

Progress is printed as "PROGRESS <done> <total>".
"""

import difflib
import json
import os
import re
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import openvino as ov

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODELS = os.path.join(ROOT, "models", "read")
FPS, HIGH = 5, 48  # looks a second; height of the strip in pixels, what the reader takes
LOOKS = 60
MEAN, SPREAD = np.array([0.485, 0.456, 0.406], np.float32), np.array([0.229, 0.224, 0.225], np.float32)


# ---------------------------------------------------------------- reading

class Net:
    """A model that takes several pictures at once. Only ever used by one thread at a time: with more, OpenVINO's requests
    now and then waited for each other for ever."""

    def __init__(self, core, name):
        self.model = core.compile_model(os.path.join(MODELS, name), "CPU", {"PERFORMANCE_HINT": "LATENCY"})
        self.request = self.model.create_infer_request()

    def __call__(self, x):
        self.request.infer({0: x})
        return self.request.get_output_tensor(0).data.copy()


class Reader:
    """Text in a strip of the picture (grey, HIGH pixels high)."""

    def __init__(self):
        core = ov.Core()
        self.net, self.finder = Net(core, "rec.onnx"), Net(core, "det.onnx")
        with open(os.path.join(MODELS, "rec.onnx"), "rb") as f:  # its characters are kept inside the file
            raw = f.read()
        at = raw.rindex(b"\n\x09character\x12") + 12
        size = shift = 0
        while True:  # (a protobuf length)
            b = raw[at]
            size |= (b & 127) << shift
            at, shift = at + 1, shift + 7
            if b < 128:
                break
        chars = raw[at:at + size].decode("utf-8").split("\n")
        total = self.net.model.output(0).partial_shape[2].get_length()
        self.chars = ([""] + chars + [" "] * total)[:total]

    def letters(self, pictures):
        """Where there are letters in colour pictures (all of one size, its sides multiples of 32)."""
        out = []
        for k in range(0, len(pictures), 8):
            x = (np.stack(pictures[k:k + 8]).astype(np.float32) / 255 - MEAN) / SPREAD
            out.extend(self.finder(x.transpose(0, 3, 1, 2))[:, 0] > 0.3)
        return out

    def reach(self, strips):
        """From where to where the letters go in colour strips of one size (None: there are none)."""
        if not strips:
            return []
        long = strips[0].shape[1]
        room = ((8, 8), (0, -(-long // 32) * 32 - long), (0, 0))
        out = []
        for p in self.letters([np.pad(x, room, "edge") for x in strips]):
            at = np.flatnonzero(p[HIGH // 4:HIGH // 4 * 3 + 16].sum(0) >= 6)
            out.append((max(0, at[0] - HIGH // 2), min(long, at[-1] + HIGH // 2)) if len(at) else None)
        return out

    def read(self, strips):
        """For each strip: its text, how sure (0..1), and from where to where it is (pixels)."""
        out = [("", 0.0, 0, 0)] * len(strips)
        sizes = {}  # those of about the same width go together
        for n, x in enumerate(strips):
            if x is not None:
                sizes.setdefault(max(64, -(-x.shape[1] // 64) * 64), []).append(n)
        for wide, those in sizes.items():
            for k in range(0, len(those), 16):
                some = those[k:k + 16]
                x = np.zeros((len(some), 3, HIGH, wide), np.float32)
                for i, n in enumerate(some):
                    one = strips[n].astype(np.float32) / 127.5 - 1
                    x[i, :, :, :one.shape[1]] = one.transpose(2, 0, 1) if one.ndim == 3 else one
                for n, p in zip(some, self.net(x)):
                    out[n] = self.words(p, wide)
        return out

    def words(self, p, wide):
        best = p.argmax(1)
        at = np.flatnonzero((best > 0) & np.concatenate([[True], best[1:] != best[:-1]]))
        sure = p[at, best[at]]
        # a bright spot beside the text is read as one more letter, without being sure of it
        spot = lambda k, p: p < 0.4 or p < 0.9 and re.match(r"[^\u3400-\u9fff\uff1f\uff01?!]", self.chars[best[k]])
        while len(at) > 1 and spot(at[0], sure[0]):
            at, sure = at[1:], sure[1:]
        while len(at) > 1 and spot(at[-1], sure[-1]):
            at, sure = at[:-1], sure[:-1]
        if not len(at):
            return "", 0.0, 0, 0
        step = wide / len(p)
        return "".join(self.chars[k] for k in best[at]).strip(), float(sure.mean()), at[0] * step, (at[-1] + 1) * step


def ffmpeg(req, *args):
    return [req["ffmpeg"], "-v", "error", *args]


def strokes(x):
    """Bright pixels right beside dark ones: letters (white or yellow with a dark edge)."""
    x = x.astype(np.int16)
    m = np.zeros(x.shape, bool)
    m[..., 3:-3] = (x[..., 3:-3] > 150) & (x[..., 3:-3] - np.minimum(x[..., :-6], x[..., 6:]) > 45)
    return m


def columns(x):
    """From where to where the text goes in a strip (None: no text)."""
    c = strokes(x).sum(0) >= 2
    c = np.convolve(c, np.ones(HIGH // 2), "same") >= HIGH // 8
    at = np.flatnonzero(c)
    return (max(0, at[0] - HIGH // 3), min(x.shape[1], at[-1] + HIGH // 3)) if len(at) else None


def kind(text):
    """Chinese, English or neither."""
    han, latin = len(re.findall(r"[\u3400-\u9fff]", text)), len(re.findall(r"[A-Za-z]", text))
    if re.search(r"[\u3040-\u30ff\uac00-\ud7af]", text):
        return None  # Japanese or Korean
    return "zh" if han >= 2 and han * 3 >= latin else "en" if latin >= 4 and not han else None


ENGLISH = re.compile(r"\b(?:the|you|your|and|is|are|was|what|that|this|for|my|not|with|have|do|don|it|he|she|we|they|of|in|on|will|can|be|i)\b", re.I)


def english(texts):
    """Whether Latin letters are English: Spanish, French or Vietnamese ones read as English gave a nonsense translation."""
    words = re.findall(r"[^\W\d_]+", " ".join(texts))
    return len(words) < 12 or len(ENGLISH.findall(" ".join(words))) >= 0.12 * len(words)


# ---------------------------------------------------------------- where the subtitles are

def sight(req, reader, times, white=None):
    """The rows of text at some moments: [(moment, top, bottom, text, how sure, language, middle 0..1)], and are they white?"""
    w, h = req["width"], req["height"]
    top = h // 2
    fw = min(w, 960) // 32 * 32
    fh = max(32, round((h - top) * fw / w / 32) * 32)

    def look(t):
        raw = subprocess.run(ffmpeg(req, "-ss", f"{t:.2f}", "-i", req["input"], "-frames:v", "1", "-an", "-vf",
                                    f"crop=iw:{h - top}:0:{top}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"),
                             stdout=subprocess.PIPE).stdout
        if len(raw) < w * (h - top) * 3:
            return None
        x = np.frombuffer(raw, np.uint8)[:w * (h - top) * 3].reshape(h - top, w, 3)
        small = x[(np.arange(fh) + 0.5).astype(float).__mul__((h - top) / fh).astype(int)][:, ((np.arange(fw) + 0.5) * w / fw).astype(int)]
        return x, small

    def text(x, p):
        rows, found = p.sum(1) >= fw * 0.02, []
        edge = np.flatnonzero(np.diff(np.concatenate([[0], rows.view(np.int8), [0]])))
        for y0, y1 in edge.reshape(-1, 2):
            if y1 - y0 < 3:
                continue
            grow = (y1 - y0) * 0.45  # what is found is the core of the letters
            u0, u1 = max(0, (y0 - grow) * (h - top) / fh), min(h - top, (y1 + grow) * (h - top) / fh)
            if u1 - u0 < h * 0.12:
                found.append((top + u0, top + u1, x[int(u0):int(np.ceil(u1))]))
        return found

    with ThreadPoolExecutor(4) as pool:
        pictures = [x for x in pool.map(look, times) if x]
    marks = reader.letters([small for _, small in pictures])
    seen = [(n, *row) for n, ((x, _), p) in enumerate(zip(pictures, marks)) for row in text(x, p)]
    # white letters: every colour is bright in them, in a coloured picture behind them at least one is dark
    if white is None:
        white = np.median([np.percentile(x.min(2), 99) - np.percentile(x.max(2), 99) for *_, x in seen]) > -45 if seen else True
    strips, middles = [], []
    for _, y0, y1, x in seen:
        s = tall(x.min(2) if white else x.max(2))
        c = columns(s)
        middles.append((c[0] + c[1]) / 2 / s.shape[1] if c else 0)
        strips.append(s[:, c[0]:c[1]] if c else None)
    said = reader.read(strips)
    return [(n, y0, y1, t, p, kind(t), m) for (n, y0, y1, _), (t, p, *_), m in zip(seen, said, middles) if p > 0.6 and kind(t)], white


def find(req, reader):
    """The subtitles: (language, top, bottom of their main row, centred?, white?, their other rows), or None."""
    a, b = req["from"], req["to"]
    lines, white = sight(req, reader, [a + (b - a) * (0.03 + 0.94 * (n + 0.5) / LOOKS) for n in range(LOOKS)])
    best = {}
    for lang in ("zh", "en"):
        mine = [x for x in lines if x[5] == lang]
        if lang == "en" and not english({x[3] for x in mine}):
            print("Subtitles in another language than English", flush=True)
            continue
        for _, y0, y1, *_ in mine:
            mid, high = (y0 + y1) / 2, y1 - y0
            same = [x for x in mine if abs((x[1] + x[2]) / 2 - mid) < high * 0.35 and 0.6 < (x[2] - x[1]) / high < 1.6]
            texts = {x[3] for x in same}
            # often enough, and not always the same words (a logo, a watermark)
            if len({x[0] for x in same}) >= max(5, LOOKS * 0.12) and len(texts) > len(same) * 0.6:
                if lang not in best or len(same) > best[lang][0]:
                    best[lang] = (len(same), float(np.median([x[1] for x in same])), float(np.median([x[2] for x in same])),
                                  float(np.mean([x[4] for x in same])), float(np.median([x[6] for x in same])),
                                  float(np.median([abs(x[6] - 0.5) for x in same])))
    print("FOUND", json.dumps(best), flush=True)
    want = req["language"]
    # English translates to Khmer best - when it is large enough to be read without mistakes
    clear = "en" in best and best["en"][3] >= 0.95 and best["en"][2] - best["en"][1] >= 24
    order = ["zh", "en"] if want == "zh" or want != "en" and not clear else ["en", "zh"]
    pick = next((k for k in order if k in best), None)  # (subtitles in the other language are better than none)
    if not pick:
        return None
    _, y0, y1, _, middle, off = best[pick]
    centred = abs(middle - 0.5) < 0.02 and off < 0.04  # in the middle of the picture (nearly always so)?
    return pick, y0, y1, centred, white, others(lines, pick, y0, y1, centred)


def others(lines, lang, y0, y1, centred, enough=2):
    """The middles of further rows, for subtitles too long for one: [y, ...]."""
    high, main, groups = y1 - y0, (y0 + y1) / 2, []
    for n, u0, u1, text, sure, k, m in lines:
        mid = (u0 + u1) / 2
        if k == lang and sure > 0.8 and 0.35 < abs(mid - main) / high < 2.6 and 0.6 < (u1 - u0) / high < 1.6 and (not centred or abs(m - 0.5) < 0.06):
            g = next((g for g in groups if abs(np.median([x[0] for x in g]) - mid) < high * 0.3), None)
            if g is None:
                groups.append(g := [])
            g.append((mid, n, text))
    # (always the same words: a watermark)
    return [float(np.median([x[0] for x in g])) for g in groups
            if len({x[1] for x in g}) >= enough and len({x[2] for x in g}) > len(g) * 0.6]


def tall(x):
    """A strip made HIGH pixels high (as smooth as ffmpeg does it is not needed here)."""
    h, w = x.shape
    wide = max(8, round(w * HIGH / h))
    ys, xs = (np.arange(HIGH) + 0.5) * h / HIGH - 0.5, (np.arange(wide) + 0.5) * w / wide - 0.5
    y0, x0 = np.clip(np.floor(ys).astype(int), 0, h - 1), np.clip(np.floor(xs).astype(int), 0, w - 1)
    y1, x1 = np.minimum(y0 + 1, h - 1), np.minimum(x0 + 1, w - 1)
    fy, fx = np.clip(ys - y0, 0, 1)[:, None], np.clip(xs - x0, 0, 1)[None]
    x = x.astype(np.float32)
    up, low = x[y0][:, x0] * (1 - fx) + x[y0][:, x1] * fx, x[y1][:, x0] * (1 - fx) + x[y1][:, x1] * fx
    return (up * (1 - fy) + low * fy).astype(np.uint8)


# ---------------------------------------------------------------- all of them

def cmd_read(req):
    began = time.time()
    reader = Reader()
    where = find(req, reader)
    print(f"LOOKED {time.time() - began:.1f}", flush=True)
    if not where:
        return {"language": None, "lines": []}
    lang, top, bottom, centred, white, more = where
    pad = (bottom - top) * 0.08
    y0, y1 = max(0, int(top - pad)), min(req["height"], int(np.ceil(bottom + pad)))
    high, main = y1 - y0, (y0 + y1) / 2
    wide = max(64, round(req["width"] * HIGH / high / 2) * 2)
    length = req["to"] - req["from"]

    def cut(x, c):
        """The part of a strip with the text; as far to the left of the middle as to the right when it is centred there."""
        if not c:
            return None
        if centred:
            half = min(wide / 2, max(wide / 2 - c[0], c[1] - wide / 2, HIGH))
            c = int(wide / 2 - half), int(wide / 2 + half)
        return x[:, c[0]:c[1]]

    def good(r, strip):
        """How far a reading can be trusted (0: not at all)."""
        text, sure, x0, x1 = r
        han = re.search(r"[\u3400-\u9fff]", text)
        if not han if lang == "zh" else han or not re.search(r"[A-Za-z]{2}|\bI\b", text):
            return 0
        if centred and abs((x0 + x1) / 2 - strip.shape[1] / 2) > HIGH * 0.8:
            return 0  # subtitles stand in the middle, this doesn't: something in the picture
        return sure

    def words(runs, said):
        """Reads some subtitles: [first look, last look, looks of it]."""
        def clear(x):
            """Where the text is by its strokes alone, when nothing else in the strip looks like letters."""
            c = columns(x.min(2) if white else x.max(2))
            return c if c and c[1] - c[0] < wide * 0.4 else None

        # First where the letters are (scenery without any is not read at all), then only that part is read
        middle = [some[len(some) // 2] for _, _, some in runs]
        strips = [cut(x, c or clear(x)) for x, c in zip(middle, reader.reach(middle))]
        got = [(r, good(r, s) if s is not None else 0) for r, s in zip(reader.read(strips), strips)]
        # not quite sure (white letters on a bright picture): read again in the first and the last look, and as far as the
        # strokes go; the reading most of them agree on counts
        hard = [n for n, (r, g) in enumerate(got) if r[0] and (g < 0.97 or len(r[0]) < 3)]
        looks = [(n, x) for n in hard for x in {id(x): x for x in (runs[n][2][0], runs[n][2][-1]) if x is not middle[n]}.values()]
        again = [(n, cut(x, c)) for (n, x), c in zip(looks, reader.reach([x for _, x in looks]))] + [(n, cut(middle[n], clear(middle[n]))) for n in hard]
        worth = [{r[0]: g ** 4 * (len(r[0]) + 1)} if g > 0.6 else {} for r, g in got]
        sure = [{r[0]: g} for r, g in got]
        for (n, s), r in zip(again, reader.read([s for _, s in again])):
            g = good(r, s) if s is not None else 0
            if g > 0.6:
                worth[n][r[0]] = worth[n].get(r[0], 0) + g ** 4 * (len(r[0]) + 1)
                sure[n][r[0]] = max(g, sure[n].get(r[0], 0))
        said.extend((a, b, w, u) for (a, b, _), w, u in zip(runs, worth, sure) if w)

    def scan(middles):
        """Goes through the video once and reads the rows with these middles: for each the subtitles in it, one after another."""
        tops = [min(req["height"] - high, max(0, round(m - high / 2))) for m in middles]
        parts = [f"crop=iw:{high}:0:{y}:exact=1,scale={wide}:{HIGH}:flags=bicubic" for y in tops]
        k = len(parts)
        graph = f"fps={FPS}:start_time=0," + (parts[0] if k == 1 else f"split={k}" + "".join(f"[a{i}]" for i in range(k)) + ";" + "".join(
            f"[a{i}]{p}[b{i}];" for i, p in enumerate(parts)) + "".join(f"[b{i}]" for i in range(k)) + f"vstack=inputs={k}")
        dec = subprocess.Popen(ffmpeg(req, "-ss", f"{req['from']:.3f}", "-i", req["input"], "-t", f"{length:.3f}", "-an", "-sn", "-vf",
                                      graph, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"), stdout=subprocess.PIPE)
        said = [[] for _ in parts]  # for each row: (first look, last look, {reading: weight}, {reading: how sure})
        rows = [{"runs": [], "before": None} for _ in parts]
        n, last, busy, size = 0, 0.0, None, wide * HIGH * 3
        with ThreadPoolExecutor(1) as behind:  # read while the next part of the video is looked through
            while True:
                raw = dec.stdout.read(size * k)
                if len(raw) < size * k:
                    break
                for i, row in enumerate(rows):
                    x = np.frombuffer(raw, np.uint8, size, i * size).reshape(HIGH, wide, 3)
                    m = strokes(x.min(2) if white else x.max(2))
                    ink, before, runs = int(m.sum()), row["before"], row["runs"]
                    if ink < HIGH * 1.5:
                        row["before"] = None
                        continue
                    # the same strokes as in the look before: the same subtitle (at most 2 s: a change on a bright picture can hide)
                    if before is not None and int((m & before).sum()) >= 0.55 * max(ink, int(before.sum())) and n - runs[-1][0] < 2 * FPS:
                        runs[-1][1] = n
                        if len(runs[-1][2]) < 3:
                            runs[-1][2].append(x.copy())
                    else:
                        if len(runs) >= 64:  # a few at a time: a film's worth of them would fill the memory
                            if busy:
                                busy.result()
                            busy = behind.submit(words, runs, said[i])
                            runs = row["runs"] = []
                        runs.append([n, n, [x.copy()]])
                    row["before"] = m
                n += 1
                if time.time() - last > 0.5:
                    last = time.time()
                    print(f"PROGRESS {int(min(n / FPS, length * 0.99))} {max(1, int(length))}", flush=True)
            if busy:
                busy.result()
            for i, row in enumerate(rows):
                words(row["runs"], said[i])
        dec.wait()
        return [whole(x) for x in said]

    rows = scan([main, *more])
    print(f"READ {time.time() - began:.1f}", flush=True)
    # The longest subtitles are the ones that need another row: is there one the first looks did not show?
    longest = sorted(rows[0], key=lambda x: -len(x[2]))[:LOOKS]
    again, _ = sight(req, reader, sorted(req["from"] + (a + b) / 2 for a, b, _ in longest), white)
    new = [y for y in others(again, lang, top, bottom, centred) if all(abs(y - m) > high * 0.3 for m in more)]
    if new:
        rows += scan(new)
        more = more + new
    print(f"ROWS {1 + len(more)} {time.time() - began:.1f}", flush=True)
    return {"language": lang, "lines": together(rows, [main, *more], high, lang)}


def whole(said):
    """The readings of one row, put together into its subtitles: [start, end, text]."""
    lines = []  # [first look, last look, {reading: how much speaks for it}, {reading: how sure}]
    best = lambda w: max(w, key=w.get)
    for a, b, w, u in said:
        prev = lines[-1] if lines else None
        # (one inside the other, but the short one read clearly for a while: "yes", then "yes, he did")
        apart = prev and any(len(t) < len(o) and s >= 0.97 and n >= 3 for t, o, s, n in (
            (best(prev[2]), best(w), prev[3][best(prev[2])], prev[1] - prev[0] + 1), (best(w), best(prev[2]), u[best(w)], b - a + 1)))
        if prev and a - prev[1] <= 2 and not apart and alike(best(prev[2]), best(w)):  # the same one, read more than once
            prev[1] = b
            for t, v in w.items():
                prev[2][t] = prev[2].get(t, 0) + v
                prev[3][t] = max(u[t], prev[3].get(t, 0))
        else:
            lines.append([a, b, dict(w), dict(u)])
    out = []
    for a, b, w, u in lines:
        text, n = best(w), b - a + 1
        # a flash of one look, or a lone letter that is not quite clear, is no subtitle that anyone could read
        if u[text] > 0.75 and (n > 1 or u[text] > 0.93) and (len(text) > 1 or u[text] > 0.95 and n > 1):
            out.append([round(a / FPS, 2), round((b + 1) / FPS, 2), text])
    return out


def together(rows, middles, high, lang):
    """
    Subtitles of more than one row. A second row is above or below the main one; or, when they are centred in height, a
    subtitle of two rows has them half a row above and below it (and the main row then showed two halves).
    """
    def overlap(x, y):
        return max(0.0, min(x[1], y[1]) - max(x[0], y[0])) / max(0.01, min(x[1] - x[0], y[1] - y[0]))

    main, y = [[a, b, {middles[0]: t}] for a, b, t in rows[0]], middles[0]
    halves = [(m, r) for m, r in zip(middles[1:], rows[1:]) if abs(m - y) < high * 0.7]
    for up, over in halves:
        for down, under in halves:
            if not high * 0.8 < down - up < high * 1.6:
                continue
            for x in over:
                z = max(under, key=lambda z: overlap(x, z), default=None)
                if z and overlap(x, z) > 0.5:
                    pair = [min(x[0], z[0]), max(x[1], z[1]), {up: x[2], down: z[2]}]
                    main = [c for c in main if overlap(c, pair) < 0.5] + [pair]
    for m, row in zip(middles[1:], rows[1:]):
        if abs(m - y) < high * 0.7:
            continue
        for x in row:
            c = max(main, key=lambda c: overlap(c, x), default=None)
            if c and overlap(c, x) > 0.5 and x[2] not in c[2].values():
                c[2][m] = c[2][m] + (" " if lang == "en" else "") + x[2] if m in c[2] else x[2]
    return [[a, b, (" " if lang == "en" else "").join(t[m] for m in sorted(t))] for a, b, t in sorted(main, key=lambda c: c[0])]


def part(a, b):
    """All of a is in b, in the same order."""
    rest = iter(b)
    return all(c in rest for c in a)


def alike(a, b):
    """The same subtitle, read twice."""
    return a == b or part(a, b) or part(b, a) or difflib.SequenceMatcher(None, a, b, False).ratio() > 0.7


def cmd_check(_req):
    Reader().read([np.zeros((HIGH, 128), np.uint8)])
    Reader().letters([np.zeros((64, 64, 3), np.uint8)])
    print("ok")
    return {}


if __name__ == "__main__":
    command, req_path, res_path = sys.argv[1:4]
    request = {} if req_path == "-" else json.load(open(req_path, encoding="utf-8"))
    result = {"read": cmd_read, "check": cmd_check}[command](request)
    if res_path != "-":
        with open(res_path, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False)
    sys.stdout.flush()
    os._exit(0)  # the answer is written: nothing left that could hold up the end
