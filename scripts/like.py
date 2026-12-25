"""
Khmer lines that sound like the actor, quickly (CPU), and who speaks. Started by lib/stems.ts for lib/pipeline.ts.

  python like.py like <request.json> <result.json>
  python like.py turns <request.json> <result.json>
  python like.py build <checkpoint.pth> -   (npm run setup: makes the model files from the downloaded one)
  python like.py check - -                  (does everything load and work? npm run setup asks)

like      {"vocals", "lines": [[start, end, "male"|"female"], ...], "items": [{"n", "src", "out"}]}
          Changes the sound of a made Khmer line (src) to that of the person who says line n: OpenVoice V2's tone colour
          converter. The words, their timing and melody stay those of src. "DONE <n>" is printed after each line; a line
          with no voice to follow gives no file.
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
RATE, HOP = 22050, 256  # what the converter works in
STREAMS = max(1, min(4, (os.cpu_count() or 4) // 4))  # lines at once: more were not faster, only took more memory (18: 9 GB, 4: 2 GB)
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


# ---------------------------------------------------------------- the actor's sound

def spectrum(y):
    y = np.pad(np.asarray(y, np.float32), (384, 384), mode="reflect")
    n = 1 + (len(y) - 1024) // HOP
    f = np.lib.stride_tricks.sliding_window_view(y, 1024)[::HOP][:n] * (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(1024) / 1024))
    return np.sqrt(np.abs(np.fft.rfft(f, axis=1)) ** 2 + 1e-6).T.astype(np.float32)[None]


class Tone:
    """The colour of a voice (`of`), and a sound changed from one colour to another (`queue`, many at once)."""

    def __init__(self, done):
        import openvino as ov
        self.ref = compiled("colour.xml").create_infer_request()
        self.queue = ov.AsyncInferQueue(compiled("tone.xml", NUM_STREAMS=str(STREAMS), INFERENCE_NUM_THREADS=os.cpu_count() or 4))
        self.queue.set_callback(lambda r, tag: done(r.get_output_tensor(0).data[0].copy(), tag))

    def of(self, y):
        if len(y) < RATE * 1.5:  # it needs some sound to go by: a shorter one is repeated
            y = np.tile(y, int(-(-RATE * 1.5 // max(1, len(y)))))
        return self.ref.infer({0: spectrum(y)})[0].copy()

    def change(self, y, target, tag):
        s = spectrum(y)
        frames = s.shape[2]
        s = np.pad(s, ((0, 0), (0, 0), (0, -frames % 128)), constant_values=1e-3)  # few different lengths: less to prepare
        noise = 0.3 * np.random.default_rng(1).standard_normal((1, 192, s.shape[2]), np.float32)
        # the line's own colour as the start (not the average of the voice) came closest to the actor and stayed clearest
        self.queue.start_async([s, self.of(y), target, noise.astype(np.float32)], (tag, frames * HOP))


def cmd_like(req):
    lines, items = req["lines"], req["items"]
    failed, count = [], [0]

    def step():
        count[0] += 1
        print(f"PROGRESS {count[0]} {len(items)}", flush=True)

    def done(y, tag):
        it, n = tag
        try:
            part = it["out"] + ".part"
            sf.write(part, np.clip(y[:n], -1, 1), RATE, format="WAV", subtype="PCM_16")  # whole or not at all
            os.replace(part, it["out"])
            print(f"DONE {it['n']}", flush=True)
        except Exception as e:  # noqa: BLE001 - reported below, from the main thread
            failed.append(e)
        step()

    tone, prints, known = Tone(done), Prints(), {}
    with sf.SoundFile(req["vocals"]) as src:
        def cut(n):
            a, b = lines[n][0], min(lines[n][1], lines[n][0] + 15)
            src.seek(max(0, min(src.frames - 1, int(a * src.samplerate))))
            x = src.read(max(0, int((b - a) * src.samplerate)), dtype="float32")
            return resample(x if x.ndim == 1 else x.mean(1), src.samplerate, RATE)

        def print_of(n):
            if n not in known:
                x = cut(n)
                known[n] = prints.of(resample(x, RATE, 16000)) if len(x) > RATE // 4 else None
            return known[n]

        def sample(n):
            """The person's sound in this very line; a short line also gets the nearest longer line of the same person."""
            x = cut(n)
            if len(x) < RATE // 4 or float(np.sqrt(np.mean(x ** 2))) < 0.0008:
                return None
            if len(x) < RATE * 1.5:
                me, best, like = print_of(n), None, 0.45
                for m in range(max(0, n - 12), min(len(lines), n + 13)):
                    if m != n and lines[m][2] == lines[n][2] and lines[m][1] - lines[m][0] >= 1.5:
                        p = print_of(m)
                        if p is not None and float(me @ p) > like:
                            best, like = m, float(me @ p)
                if best is not None:
                    x = np.concatenate([x, cut(best)])
            return x

        for it in items:
            if failed:
                break
            x = sample(it["n"])
            y, rate = sf.read(it["src"], dtype="float32")
            y = resample(y if y.ndim == 1 else y.mean(1), rate, RATE)
            if x is None or len(y) < 1024:
                step()
                continue
            tone.change(y, tone.of(x), it)
        tone.queue.wait_all()
    if failed:
        raise failed[0]
    return {}


# ---------------------------------------------------------------- setup

def cmd_build(checkpoint):
    """OpenVoice V2's converter (MIT) as OpenVINO models. Written from its published layers; only what is used here."""
    import openvino as ov
    import torch
    import torch.nn as nn
    import torch.nn.functional as F

    def leaky(x):
        return F.leaky_relu(x, 0.1)

    class Waves(nn.Module):
        def __init__(self, n):
            super().__init__()
            self.cond_layer = nn.Conv1d(256, 384 * n, 1)
            self.in_layers = nn.ModuleList(nn.Conv1d(192, 384, 5, padding=2) for _ in range(n))
            self.res_skip_layers = nn.ModuleList(nn.Conv1d(192, 384 if i < n - 1 else 192, 1) for i in range(n))

        def forward(self, x, g):
            out, g, n = 0, self.cond_layer(g), len(self.in_layers)
            for i in range(n):
                a = self.in_layers[i](x) + g[:, i * 384:(i + 1) * 384]
                r = self.res_skip_layers[i](torch.tanh(a[:, :192]) * torch.sigmoid(a[:, 192:]))
                if i < n - 1:
                    x, out = x + r[:, :192], out + r[:, 192:]
                else:
                    out = out + r
            return out

    class Shift(nn.Module):
        def __init__(self):
            super().__init__()
            self.pre, self.enc, self.post = nn.Conv1d(96, 192, 1), Waves(4), nn.Conv1d(192, 96, 1)

        def forward(self, x, g):
            return self.post(self.enc(self.pre(x), g))

    class Flow(nn.Module):
        def __init__(self):
            super().__init__()
            self.flows = nn.ModuleList(Shift() if i % 2 == 0 else nn.Identity() for i in range(8))

        def forward(self, x, g, back):
            for i in ((6, 4, 2, 0) if back else (0, 2, 4, 6)):
                if back:
                    x = x.flip(1)
                a, b = x[:, :96], x[:, 96:]
                m = self.flows[i](a, g)
                x = torch.cat([a, b - m if back else b + m], 1)
                if not back:
                    x = x.flip(1)
            return x

    class Encoder(nn.Module):
        def __init__(self):
            super().__init__()
            self.pre, self.enc, self.proj = nn.Conv1d(513, 192, 1), Waves(16), nn.Conv1d(192, 384, 1)

        def forward(self, x, g):
            return self.proj(self.enc(self.pre(x), g))

    class Block(nn.Module):
        def __init__(self, c, k):
            super().__init__()
            self.convs1 = nn.ModuleList(nn.Conv1d(c, c, k, dilation=d, padding=d * (k - 1) // 2) for d in (1, 3, 5))
            self.convs2 = nn.ModuleList(nn.Conv1d(c, c, k, padding=(k - 1) // 2) for _ in range(3))

        def forward(self, x):
            for a, b in zip(self.convs1, self.convs2):
                x = x + b(leaky(a(leaky(x))))
            return x

    class Decoder(nn.Module):
        def __init__(self):
            super().__init__()
            self.conv_pre, self.cond = nn.Conv1d(192, 512, 7, padding=3), nn.Conv1d(256, 512, 1)
            self.ups = nn.ModuleList(nn.ConvTranspose1d(512 >> i, 256 >> i, k, u, padding=(k - u) // 2)
                                     for i, (u, k) in enumerate([(8, 16), (8, 16), (2, 4), (2, 4)]))
            self.resblocks = nn.ModuleList(Block(256 >> i, k) for i in range(4) for k in (3, 7, 11))
            self.conv_post = nn.Conv1d(32, 1, 7, padding=3, bias=False)

        def forward(self, x, g):
            x = self.conv_pre(x) + self.cond(g)
            for i in range(4):
                x = self.ups[i](leaky(x))
                x = sum(self.resblocks[i * 3 + j](x) for j in range(3)) / 3
            return torch.tanh(self.conv_post(F.leaky_relu(x)))

    class Colour(nn.Module):
        def __init__(self):
            super().__init__()
            f = [1, 32, 32, 64, 64, 128, 128]
            self.convs = nn.ModuleList(nn.Conv2d(f[i], f[i + 1], 3, 2, 1) for i in range(6))
            self.gru, self.proj, self.layernorm = nn.GRU(1152, 128, batch_first=True), nn.Linear(128, 256), nn.LayerNorm(513)

        def forward(self, spec):
            x = self.layernorm(spec.transpose(1, 2)).unsqueeze(1)
            for c in self.convs:
                x = F.relu(c(x))
            return self.proj(self.gru(x.transpose(1, 2).flatten(2))[1][0]).unsqueeze(-1)

    class Converter(nn.Module):
        def __init__(self):
            super().__init__()
            self.enc_q, self.flow, self.dec, self.ref_enc = Encoder(), Flow(), Decoder(), Colour()

        def forward(self, spec, src, tgt, noise):
            zero = torch.zeros_like(src)
            h = self.enc_q(spec, zero)
            z = h[:, :192] + noise * torch.exp(h[:, 192:])
            return self.dec(self.flow(self.flow(z, src, False), tgt, True), zero)[:, 0]

    state = torch.load(checkpoint, map_location="cpu", weights_only=True)["model"]
    for k in [k for k in state if k.endswith(".weight_g")]:  # size and direction of the weights are stored apart
        g, v = state.pop(k), state.pop(k[:-1] + "v")
        state[k[:-2]] = v * (g / v.flatten(1).norm(dim=1).view(-1, *[1] * (v.dim() - 1)))
    net = Converter()
    net.load_state_dict(state)
    net.eval()
    n = 200
    r = torch.randn
    ov.save_model(ov.convert_model(net, example_input=(r(1, 513, n), r(1, 256, 1), r(1, 256, 1), r(1, 192, n)),
                                   input=[[1, 513, -1], [1, 256, 1], [1, 256, 1], [1, 192, -1]]), os.path.join(MODELS, "tone.xml"))
    ov.save_model(ov.convert_model(net.ref_enc, example_input=r(1, 513, n), input=[1, 513, -1]), os.path.join(MODELS, "colour.xml"))
    return {}


def cmd_check(_req):
    got = []
    t = np.arange(RATE * 2) / RATE
    y = (0.1 * np.sin(2 * np.pi * 150 * t)).astype(np.float32)
    Prints().of(resample(y, RATE, 16000))
    tone = Tone(lambda out, tag: got.append((out, tag)))
    tone.change(y, tone.of(y[::-1]), "x")
    tone.queue.wait_all()
    if not got or not np.isfinite(got[0][0]).all() or abs(len(got[0][0]) - len(y)) > RATE:
        raise RuntimeError("no sound came out")
    print("ok")
    return {}


if __name__ == "__main__":
    command, req_path, res_path = sys.argv[1:4]
    if command == "build":
        request = req_path
    else:
        request = {} if req_path == "-" else json.load(open(req_path, encoding="utf-8"))
    result = {"like": cmd_like, "turns": cmd_turns, "build": cmd_build, "check": cmd_check}[command](request)
    if res_path != "-":
        with open(res_path, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False)
