"""
Fast speech recognition for the Khmer dubber (CPU). Started by lib/stems.ts for lib/pipeline.ts; whisper.cpp does
the work when this is not installed or fails.

  python listen.py listen <request.json> <result.json>
  python listen.py words <request.json> <result.json>
  python listen.py check - -              (does everything load? npm run setup asks)

listen    {"wav", "language", "careful"}   16 kHz mono WAV; "zh", "en" or "auto"
          Gives whisper.cpp's JSON: lines with the time of every word, in ms.
words     {"clips": [files of 16-bit mono sound], "rate", "language"} -> {"words": [text, ...]}
          The words said in each short sound, "" for a laugh, a cry, a gasp ("ah", "haha" are not words here).

Whisper large-v3-turbo in two halves: listening (the encoder, three quarters of the work) on Intel's OpenVINO, which
does it ~3 times faster than whisper.cpp; writing the words on faster-whisper. Scored against a film's own Chinese
subtitles (1261 characters): 4.7% wrong, whisper.cpp 5.9%, in half the time.
Speech cut at its silences is written in pieces of up to 28 s, eight at a time: a third less work, as right as one after
the other (24 and 25 wrong characters of the 925 in four minutes of subtitles). The Intel graphics beside the processor
gained nothing: both wait for the same memory. A piece that comes back doubtful is heard again the careful way, as is all sound that is not
cut at silences ("careful": always so).

Progress is printed as "PROGRESS <done> <total>".
"""

import json
import os
import re
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "py", "listen"))  # its packages, apart from those of the voice separation
MODEL = os.path.join(ROOT, "models", "listen")
ENCODER = os.path.join(MODEL, "openvino_encoder_model.xml")
os.environ["HF_HUB_OFFLINE"] = "1"  # everything is in MODEL: never look for it online

import numpy as np  # noqa: E402
import openvino as ov  # noqa: E402
import soundfile as sf  # noqa: E402
import ctranslate2  # noqa: E402
from faster_whisper import BatchedInferencePipeline, WhisperModel  # noqa: E402


def load():
    # more threads are slower here: the small efficiency cores hold the fast ones up (12 took twice as long as 8)
    threads = max(1, min(8, (os.cpu_count() or 4) // 2))
    model = WhisperModel(MODEL, device="cpu", compute_type="int8", cpu_threads=threads, local_files_only=True)
    encoder = ov.Core().compile_model(ENCODER, "CPU", {"PERFORMANCE_HINT": "LATENCY"}).create_infer_request()

    def encode(features):
        x = np.asarray(features, np.float32)
        x = x[None] if x.ndim == 2 else x
        out = np.concatenate([encoder.infer({0: x[n:n + 1]})[0].astype(np.float32) for n in range(len(x))])
        return ctranslate2.StorageView.from_array(np.ascontiguousarray(out))

    model.encode = encode
    return model


def pieces(audio, longest=28 * 16000):
    """Stretches of sound (samples) between the silences lib/pipeline.ts put in, joined up to 28 s. []: there are none."""
    quiet = np.flatnonzero(np.diff(np.concatenate([[0], (audio == 0).view(np.int8), [0]])))
    gaps = [(a, b) for a, b in quiet.reshape(-1, 2) if b - a >= 4000]
    if not gaps and len(audio) > longest:
        return []
    out, start, end = [], 0, 0
    for a, b in gaps + [(len(audio), len(audio))]:
        if a - start > longest and end > start:
            out.append((start, end))
            start = after
        while a - start > longest:  # someone talks on and on: cut where it is quietest
            part = audio[start + longest // 2:start + longest]
            loud = np.convolve(np.add.reduceat(part ** 2, np.arange(0, len(part), 1600)), np.ones(3), "same")
            cut = start + longest // 2 + int(loud[1:-1].argmin() + 1) * 1600 + 800
            out.append((start, cut))
            start = cut
        end, after = a, b
    if end > start:
        out.append((start, end))
    return [(a, b) for a, b in out if b - a > 1600]


def checked(model, audio, clips, segments, language, usual):
    """The lines of each piece; one that is doubtful (repeats itself, very unsure, nothing heard) is heard again carefully."""
    def of(a, b, said):
        if said and not any(s.compression_ratio > 2.4 or s.avg_logprob < -1 for s in said):
            return said
        again = list(model.transcribe(audio[a:b], language=language, **usual)[0])
        for s in again:
            s.start, s.end = s.start + a / 16000, s.end + a / 16000
            for w in s.words or []:
                w.start, w.end = w.start + a / 16000, w.end + a / 16000
        return again

    n, said = 0, []
    for s in segments:
        while n + 1 < len(clips) and s.seek >= int(clips[n + 1][0] / 160):  # (seek: where its piece starts, in 10 ms)
            yield from of(*clips[n], said)
            n, said = n + 1, []
        said.append(s)
    for k in range(n, len(clips)):
        yield from of(*clips[k], said if k == n else [])


def cmd_listen(req):
    audio, rate = sf.read(req["wav"], dtype="float32")
    if rate != 16000 or audio.ndim != 1:
        raise ValueError(f"expected 16 kHz mono, got {rate} Hz, {audio.ndim} dimensions")
    language = None if req["language"] == "auto" else req["language"]
    model, total, lines, last = load(), len(audio) / rate, [], 0.0
    usual = {"beam_size": 5, "word_timestamps": True, "condition_on_previous_text": False}  # each stretch on its own: no endless repeats
    clips = [] if req.get("careful") else pieces(audio)
    heard = [0.0, 0]  # seconds written, pieces listened to

    def progress():  # listening is well over half of the work, and eight pieces are listened to before their words come
        done = heard[0] if not clips else 0.6 * min(1, heard[1] / len(clips)) * total + 0.4 * heard[0]
        print(f"PROGRESS {int(min(done, total))} {max(1, int(total))}", flush=True)

    if clips:
        if language is None:
            language = model.detect_language(audio, language_detection_segments=3)[0]
        encode_one = model.encode

        def encode(features):
            out = []
            for x in features if np.ndim(features) == 3 else [features]:
                out.append(np.asarray(encode_one(x)))
                heard[1] += 1
                progress()
            return ctranslate2.StorageView.from_array(np.ascontiguousarray(np.concatenate(out)))

        model.encode = encode
        segments, info = BatchedInferencePipeline(model).transcribe(
            audio, language=language, batch_size=8, vad_filter=False, without_timestamps=False,
            clip_timestamps=[{"start": a / rate, "end": b / rate} for a, b in clips], **usual)
        segments = checked(model, audio, clips, segments, language, usual)
    else:
        segments, info = model.transcribe(audio, language=language, **usual)
    ms = lambda t: int(round(t * 1000))  # noqa: E731
    for s in segments:
        words = [{"text": w.word, "offsets": {"from": ms(w.start), "to": ms(w.end)}} for w in s.words or []]
        lines.append({"text": s.text, "offsets": {"from": ms(s.start), "to": ms(s.end)}, "tokens": words})
        if time.time() - last > 0.5:
            last = time.time()
            heard[0] = s.end
            progress()
    return {"result": {"language": info.language}, "transcription": lines}


# what recognisers write for a laugh, a sob, a gasp, a groan
SOUNDS = re.compile(r"[啊哈呵嗯哦噢喔呜嗚唉哎嘿哼呀喂嗨咳吼哇嘻欸诶呃额呼嘘嘶哟]|\b(?:a+h*|o+h*|u+h*|(?:ha|he|hi|ho)+h?|e+h|h?m+|hey|hu+h|wow|ow|ugh|argh)\b", re.I)


def cmd_words(req):
    rate, said = int(req["rate"]), []
    clips = [np.fromfile(f, np.int16).astype(np.float32) / 32768 for f in req["clips"]]
    language = None if req["language"] not in ("zh", "en") else req["language"]
    import torch
    import torchaudio
    clips = [torchaudio.functional.resample(torch.from_numpy(c), rate, 16000).numpy() for c in clips]
    model, gap, n = load(), np.zeros(16000, np.float32), 0
    while n < len(clips):  # as many as fit in the 30 s the model hears at once, a second of silence between them
        batch, spans, at = [], [], 0
        while n < len(clips) and (not batch or at + len(clips[n]) <= 28 * 16000):
            c = clips[n]
            batch += [c / max(1e-4, float(np.abs(c).max(initial=0))) * 0.5, gap]
            spans.append((at / 16000 - 0.5, (at + len(c)) / 16000 + 0.5))
            at += len(c) + len(gap)
            n += 1
        lines, _ = model.transcribe(np.concatenate(batch), language=language, beam_size=1, word_timestamps=True,
                                    condition_on_previous_text=False)
        words = [w for s in lines for w in s.words or []]
        for a, b in spans:
            text = "".join(w.word for w in words if a <= (w.start + w.end) / 2 < b)
            said.append("".join(re.findall(r"\w", SOUNDS.sub("", text))))
        print(f"PROGRESS {n} {len(clips)}", flush=True)
    return {"words": said}


def cmd_check(_req):
    load().encode(np.zeros((128, 3000), np.float32))
    print("ok")
    return {}


if __name__ == "__main__":
    command, req_path, res_path = sys.argv[1:4]
    request = {} if req_path == "-" else json.load(open(req_path, encoding="utf-8"))
    result = {"listen": cmd_listen, "words": cmd_words, "check": cmd_check}[command](request)
    if res_path != "-":
        with open(res_path, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False)
