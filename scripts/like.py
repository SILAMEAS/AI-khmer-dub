"""
Who speaks: tells people apart by the sound of their voices (CPU). Started by lib/stems.ts for lib/pipeline.ts.

  python like.py turns <request.json> <result.json>
  python like.py people <request.json> <result.json>
  python like.py check - -                  (does everything load and work? npm run setup asks)

people    {"wav", "lines": [[start, end], ...]} -> {"who": [number or null, ...]}
          Which lines are said by the same person: 0 talks most; null can't be told.
turns     {"wav", "phrases": [[start, end], ...]} -> {"same": [likeness or null, ...]}
          How much each phrase and the next sound like one person (CAMPPlus voice prints; null: can't be told).

Progress is printed as "PROGRESS <done> <total>".
"""

import json
import math
import os
import sys
import time

import numpy as np
import soundfile as sf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODELS = os.path.join(ROOT, "models", "like")
OTHER = 0.4             # voice prints: the same person going on scored 0.44 or more in our tests, another mostly 0.36 or less


def resample(x, a, b):
    x = np.array(x, dtype=np.float32)
    if a == b:
        return x
    # through its spectrum (PyTorch's takes 3 s to load: long for one edited line); silence at the end, so it does not wrap
    k = math.gcd(int(a), int(b))
    up, down = int(b) // k, int(a) // k
    parts = -(-(len(x) + 2048) // down)
    y = np.fft.irfft(np.fft.rfft(x, parts * down)[:parts * min(up, down) // 2 + 1], parts * up) * (up / down)
    return y[:-(-len(x) * up // down)].astype(np.float32)


def compiled(name, **hints):
    import openvino as ov
    return ov.Core().compile_model(os.path.join(MODELS, name), "CPU", hints)


# ---------------------------------------------------------------- who speaks

class Prints:
    def __init__(self):
        self.net = None

    def of(self, x):
        self.net = self.net or compiled("campplus.onnx").create_infer_request()  # most lines do not need it
        import torch
        import torchaudio.compliance.kaldi as kaldi
        if len(x) < 34000:  # the model needs 2 s: a shorter sound is repeated
            x = np.tile(x, -(-34000 // len(x)))
        f = kaldi.fbank(torch.from_numpy(np.array(x, np.float32))[None], num_mel_bins=80, sample_frequency=16000, dither=0)
        e = self.net.infer({0: (f - f.mean(0))[None].numpy()})[0][0]
        return e / (np.linalg.norm(e) + 1e-8)


class ManyPrints:
    """Voice prints of many sounds at once, one thread each."""

    def __init__(self):
        import threading
        import torch
        torch.set_num_threads(1)
        self.net, self.mine = compiled("campplus.onnx", PERFORMANCE_HINT="THROUGHPUT"), threading.local()

    def of(self, x):
        if not hasattr(self.mine, "prints"):
            self.mine.prints = Prints()
            self.mine.prints.net = self.net.create_infer_request()
        return self.mine.prints.of(x)

    def all(self, fn, items):
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max(1, min(6, (os.cpu_count() or 4) // 2))) as pool:
            yield from pool.map(fn, items)


def cmd_turns(req):
    x, rate = sf.read(req["wav"], dtype="float32")
    if rate != 16000 or x.ndim != 1:
        raise ValueError(f"expected 16 kHz mono, got {rate} Hz, {x.ndim} dimensions")
    prints, spans, same, last, kept = Prints(), req["phrases"], [], 0.0, None
    cut = lambda a, b: x[int(a * 16000):int(b * 16000)]  # noqa: E731
    since = spans[0][0] if spans else 0  # where this person started
    for (a, b), (c, d) in zip(spans, spans[1:]):
        like = None
        if c - b < 0.6:  # (after a longer pause a new line starts anyway)
            left, right = cut(max(since, b - 2.5), b), cut(c, min(d, c + 2.5))
            if min(len(left), len(right)) >= 9600:
                # (a short phrase is the right side of one pair and the left side of the next: worked out once)
                now = prints.of(right)
                like = round(float((kept[1] if kept and np.array_equal(kept[0], left) else prints.of(left)) @ now), 3)
                kept = (right, now)
        if c - b >= 0.6 or (like is not None and like < OTHER):
            since = c
        same.append(like)
        if time.time() - last > 0.5:
            last = time.time()
            print(f"PROGRESS {len(same)} {len(spans)}", flush=True)
    return {"same": same}


# How alike two groups of lines are to be one person. In two films 0.5 split one person into many (55 groups of 959 lines), from
# 0.36 down different people came together. Rather split: two groups are joined in the editor in a moment, mixed ones not.
PEOPLE = {"join": 0.42, "near": 0.4, "least": 3}


def cmd_people(req):
    import threading
    lines, prints, reading = req["lines"], ManyPrints(), threading.Lock()
    with sf.SoundFile(req["wav"]) as src:
        def one(line):
            a, b = line
            with reading:
                src.seek(max(0, min(src.frames - 1, int(a * src.samplerate))))
                x = src.read(max(0, int((min(b, a + 6) - a) * src.samplerate)), dtype="float32")
            x = resample(x if x.ndim == 1 else x.mean(1), src.samplerate, 16000)
            if len(x) < 9600 or float(np.sqrt(np.mean(x ** 2))) <= 0.002:
                return None
            return prints.of(x)

        vectors = list(prints.all(one, lines))
    return {"who": groups(vectors, [b - a for a, b in lines])}


def groups(vectors, seconds):
    """Lines of one person together: the clear (long) lines are joined, most alike first; the short ones go to the nearest."""
    clear = [i for i, v in enumerate(vectors) if v is not None and seconds[i] >= 1.5]
    if not clear:
        return [None] * len(vectors)
    v = np.stack([vectors[i] for i in clear])
    like = v @ v.T  # average likeness between two groups, kept up to date as they are joined
    np.fill_diagonal(like, -1)
    size, member = np.ones(len(v)), [[i] for i in clear]
    while True:
        a, b = np.unravel_index(int(like.argmax()), like.shape)
        if like[a, b] < PEOPLE["join"]:
            break
        row = (like[a] * size[a] + like[b] * size[b]) / (size[a] + size[b])
        like[a], like[:, a] = row, row
        like[a, a], like[b], like[:, b] = -1, -1, -1
        size[a] += size[b]
        member[a] += member[b]
        member[b] = []
    big = sorted((m for m in member if len(m) >= min(PEOPLE["least"], len(clear))), key=lambda m: -sum(seconds[i] for i in m))
    if not big:
        big = [max(member, key=len)]
    centre = np.stack([c / np.linalg.norm(c) for c in (np.sum([vectors[i] for i in m], 0) for m in big)])
    who = [None] * len(vectors)
    for g, m in enumerate(big):
        for i in m:
            who[i] = g
    for i, x in enumerate(vectors):
        if who[i] is None and x is not None:
            near = centre @ x
            if near.max() >= PEOPLE["near"]:
                who[i] = int(near.argmax())
    return who


# ---------------------------------------------------------------- setup

def cmd_check(_req):
    v = Prints().of((0.1 * np.sin(2 * np.pi * 150 * np.arange(32000) / 16000)).astype(np.float32))
    if not np.isfinite(v).all():
        raise RuntimeError("no voice print came out")
    print("ok")
    return {}


if __name__ == "__main__":
    command, req_path, res_path = sys.argv[1:4]
    request = {} if req_path == "-" else json.load(open(req_path, encoding="utf-8"))
    result = {"turns": cmd_turns, "people": cmd_people, "check": cmd_check}[command](request)
    if res_path != "-":
        with open(res_path, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False)
