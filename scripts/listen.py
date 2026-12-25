"""
Fast speech recognition for the Khmer dubber (CPU). Started by lib/stems.ts for lib/pipeline.ts; whisper.cpp does
the work when this is not installed or fails.

  python listen.py listen <request.json> <result.json>
  python listen.py check - -              (does everything load? npm run setup asks)
  python listen.py sense - -              (the same for SenseVoice)
  python listen.py europe - -             (the same for Parakeet)

listen    {"wav", "language", "careful"}   16 kHz mono WAV; "zh", "en" or "auto"
          Gives whisper.cpp's JSON: lines with the time of every word, in ms.

Whisper large-v3-turbo in two halves: listening (the encoder, three quarters of the work) on Intel's OpenVINO, which
does it ~3 times faster than whisper.cpp; writing the words on faster-whisper. Scored against a film's own Chinese
subtitles (1261 characters): 4.7% wrong, whisper.cpp 5.9%, in half the time.
Speech cut at its silences is written in pieces of up to 28 s, eight at a time: a third less work, as right as one after
the other (24 and 25 wrong characters of the 925 in four minutes of subtitles). The Intel graphics beside the processor
gained nothing: both wait for the same memory. A piece that comes back doubtful is heard again the careful way, as is all sound that is not
cut at silences ("careful": always so).

Chinese is heard by SenseVoice Small (models/sense) when it is installed: 230 wrong characters of 3245 in six scenes of a film,
Whisper 473, in a quarter of the time, and it writes punctuation. Whisper still hears every other language, the parts that
came back without words ("careful"), and everything when SenseVoice is missing or fails.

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


SENSE = os.path.join(ROOT, "models", "sense")


def sense(language):
    """SenseVoice Small (FunAudioLLM, Alibaba Group; FunASR Model License 1.1)."""
    sys.path.insert(0, os.path.join(ROOT, "py", "sense"))
    import sherpa_onnx
    return sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=os.path.join(SENSE, "model.int8.onnx"), tokens=os.path.join(SENSE, "tokens.txt"), num_threads=1, language=language, use_itn=True)


def hear_chinese(audio, language):
    """The lines when Chinese is spoken; None when it is another language (Whisper listens then)."""
    clips = pieces(audio)
    if not clips:
        return None

    def hear(model, a, b):
        s = model.create_stream()
        s.accept_waveform(16000, audio[a:b])
        model.decode_stream(s)
        return s.result

    if language == "auto":  # what the longest pieces are in
        model, votes = sense("auto"), {}
        for a, b in sorted(clips, key=lambda c: c[0] - c[1])[:6]:
            lang = hear(model, a, b).lang
            votes[lang] = votes.get(lang, 0) + b - a
        if votes.get("<|zh|>", 0) < 0.7 * sum(votes.values()):
            return None
    model = sense("zh")
    total, heard, last = sum(b - a for a, b in clips) / 16000, 0.0, 0.0
    found = [None] * len(clips)
    # four pieces at once on one thread each: faster than one after the other on many threads (8.9 s, 12.3 s)
    from concurrent.futures import ThreadPoolExecutor, as_completed
    with ThreadPoolExecutor(max(1, min(4, (os.cpu_count() or 4) // 2))) as pool:
        jobs = {pool.submit(hear, model, a, b): n for n, (a, b) in enumerate(clips)}
        for job in as_completed(jobs):
            n = jobs[job]
            found[n] = job.result()
            heard += (clips[n][1] - clips[n][0]) / 16000
            if time.time() - last > 0.5:
                last = time.time()
                print(f"PROGRESS {int(heard)} {max(1, int(total))}", flush=True)
    lines = []
    for (a, b), r in zip(clips, found):
        if not re.search(r"[\u3400-\u9fff]", r.text) and "Speech" not in r.event:
            continue  # music or noise taken for a word
        words, times = [], list(r.timestamps) + [(b - a) / 16000]

        def line():
            if any(re.search(r"\w", w["text"]) for w in words):
                lines.append({"text": "".join(w["text"] for w in words), "tokens": list(words),
                              "offsets": {"from": words[0]["offsets"]["from"], "to": words[-1]["offsets"]["to"]}})
            words.clear()

        for k, token in enumerate(r.tokens):
            # a token's start is known, not its end: the next one's start, a character takes 0.4 s at most
            at = times[k]
            to = min(max(times[k + 1], at + 0.05), at + (0.4 if re.search(r"\w", token) else 0.05), times[-1])
            token = token.replace("\u2581", " ")
            words.append({"text": token, "offsets": {"from": int((a / 16000 + at) * 1000), "to": int((a / 16000 + max(at, to)) * 1000)}})
            # a phrase ends (it writes far more commas than full stops); lib/pipeline.ts joins those one person says in one go
            if token.strip() in ("。", "？", "！", "?", "!", "，", ","):
                line()
        line()
    return {"result": {"language": "zh"}, "transcription": lines} if lines else None


EUROPE = os.path.join(ROOT, "models", "europe")
EUROPEAN = set("en es fr de it pt nl pl ru uk cs sk sl hr bg ro hu el da sv fi et lv lt mt".split())


def parakeet():
    """Parakeet TDT 0.6B v3 (NVIDIA, CC-BY-4.0)."""
    sys.path.insert(0, os.path.join(ROOT, "py", "sense"))
    import sherpa_onnx
    of = lambda name: os.path.join(EUROPE, name)  # noqa: E731
    return sherpa_onnx.OfflineRecognizer.from_transducer(encoder=of("encoder.int8.onnx"), decoder=of("decoder.int8.onnx"),
                                                         joiner=of("joiner.int8.onnx"), tokens=of("tokens.txt"), num_threads=1, model_type="nemo_transducer")


def hear_european(audio, clips, language):
    """The lines in one of 25 European languages, in a quarter of Whisper's time. A stretch without words is heard again by Whisper (lib/pipeline.ts)."""
    from concurrent.futures import ThreadPoolExecutor
    model, total, heard, last, lines = parakeet(), sum(b - a for a, b in clips) / 16000, 0.0, 0.0, []

    def hear(clip):
        s = model.create_stream()
        s.accept_waveform(16000, audio[clip[0]:clip[1]])
        model.decode_stream(s)
        return s.result

    def line(words):
        if any(re.search(r"\w", w["text"]) for w in words):
            lines.append({"text": "".join(w["text"] for w in words), "tokens": words,
                          "offsets": {"from": words[0]["offsets"]["from"], "to": words[-1]["offsets"]["to"]}})

    with ThreadPoolExecutor(max(1, min(6, (os.cpu_count() or 4) // 2))) as pool:
        for (a, b), r in zip(clips, pool.map(hear, clips)):
            words, times = [], list(r.timestamps) + [(b - a) / 16000]
            for k, token in enumerate(r.tokens):
                token = token.replace("\u2581", " ")
                # a token's start is known; it ends at the next one's, after 0.4 s at most
                at, to = int((a / 16000 + times[k]) * 1000), int((a / 16000 + min(max(times[k + 1], times[k] + 0.05), times[k] + 0.4)) * 1000)
                if token.startswith(" ") or not words:
                    words.append({"text": token if token.startswith(" ") else " " + token, "offsets": {"from": at, "to": to}})
                else:  # the rest of a word, or its punctuation (which has no sound of its own)
                    words[-1]["text"] += token
                    if re.search(r"\w", token):
                        words[-1]["offsets"]["to"] = to
            some = []
            for w in words:
                long = some and w["offsets"]["to"] - some[0]["offsets"]["from"] > 7000 and some[-1]["text"].endswith(",")
                if some and (re.search(r"[.?!\u2026]$", some[-1]["text"]) or long or w["offsets"]["from"] - some[-1]["offsets"]["to"] > 700):
                    line(some)
                    some = []
                some.append(w)
            line(some)
            heard += (b - a) / 16000
            if time.time() - last > 0.5:
                last = time.time()
                print(f"PROGRESS {int(heard)} {max(1, int(total))}", flush=True)
    return {"result": {"language": language}, "transcription": lines}


def cmd_listen(req):
    audio, rate = sf.read(req["wav"], dtype="float32")
    if rate != 16000 or audio.ndim != 1:
        raise ValueError(f"expected 16 kHz mono, got {rate} Hz, {audio.ndim} dimensions")
    if not req.get("careful") and req["language"] in ("zh", "auto") and os.path.exists(os.path.join(SENSE, ".ready")):
        try:
            got = hear_chinese(audio, req["language"])
            if got:
                return got
        except Exception as e:  # noqa: BLE001 - Whisper does it then
            print(f"SenseVoice failed, Whisper listens: {e}", file=sys.stderr, flush=True)
    language = None if req["language"] == "auto" else req["language"]
    clips = [] if req.get("careful") else pieces(audio)
    european = lambda code: clips and code in EUROPEAN and os.path.exists(os.path.join(EUROPE, ".ready"))  # noqa: E731

    def quickly(code):
        try:
            return hear_european(audio, clips, code)
        except Exception as e:  # noqa: BLE001 - Whisper does it then
            print(f"Parakeet failed, Whisper listens: {e}", file=sys.stderr, flush=True)

    got = quickly(language) if european(language) else None
    if got:
        return got
    model, total, lines, last = load(), len(audio) / rate, [], 0.0
    usual = {"beam_size": 5, "word_timestamps": True, "condition_on_previous_text": False}  # each stretch on its own: no endless repeats
    heard = [0.0, 0]  # seconds written, pieces listened to

    def progress():  # listening is well over half of the work, and eight pieces are listened to before their words come
        done = heard[0] if not clips else 0.6 * min(1, heard[1] / len(clips)) * total + 0.4 * heard[0]
        print(f"PROGRESS {int(min(done, total))} {max(1, int(total))}", flush=True)

    if clips:
        if language is None:
            language = model.detect_language(audio, language_detection_segments=3)[0]
            got = quickly(language) if european(language) else None
            if got:
                return got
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


def cmd_sense(_req):  # does SenseVoice load and run? (npm run setup asks)
    return works(sense("zh"))


def cmd_europe(_req):  # the same for Parakeet
    return works(parakeet())


def works(model):
    s = model.create_stream()
    s.accept_waveform(16000, np.zeros(16000, np.float32))
    model.decode_stream(s)
    print("ok")
    return {}


def cmd_check(_req):
    load().encode(np.zeros((128, 3000), np.float32))
    print("ok")
    return {}


if __name__ == "__main__":
    command, req_path, res_path = sys.argv[1:4]
    request = {} if req_path == "-" else json.load(open(req_path, encoding="utf-8"))
    result = {"listen": cmd_listen, "check": cmd_check, "sense": cmd_sense, "europe": cmd_europe}[command](request)
    if res_path != "-":
        with open(res_path, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False)
