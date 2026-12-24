"""
The actors' own voices speaking Khmer (CPU). Started by lib/stems.ts for lib/pipeline.ts.

  python speak.py speak <request.json> <result.json>
  python speak.py check - -              (does everything load and speak? npm run setup asks)

speak     {"vocals", "items": [{"text", "start", "end", "out"}]}
          Each Khmer line spoken by VoxCPM2 in the voice of the person who says it. The sample it copies is that very
          line of the original (the voices without the music): a line said crying, angry or laughing is spoken so too.
          Each result is listened to again (Whisper for Khmer) and made once more when words are wrong; a line that
          stays unclear gives no file. "DONE <n>" / "UNCLEAR <n>" is printed after each line.
Progress is printed as "PROGRESS <done> <total>".
"""

import io
import json
import os
import re
import socket
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "py", "listen"))  # faster-whisper, shared with listen.py
MODELS = os.path.join(ROOT, "models", "speak")
ENGINE = os.path.join(ROOT, "bin", "speak", "llama-server.exe")
os.environ["HF_HUB_OFFLINE"] = "1"  # everything is in MODELS: never look for it online

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402

CPUS = os.cpu_count() or 4
TRIES = 3            # a line with wrong words is made again this many times at most
CLEAR, USABLE = 0.25, 0.5  # share of wrong letters: good at once; still used when no try was better


def resample(x, a, b):
    import torch
    import torchaudio
    x = np.array(x, dtype=np.float32)
    return x if a == b else torchaudio.functional.resample(torch.from_numpy(x), a, b).numpy()


# ---------------------------------------------------------------- speaking

class Voice:
    """VoxCPM2 in llama.cpp's server, on this PC only (127.0.0.1); `with` ends it."""

    def __enter__(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        self.log = os.path.join(ROOT, "py", "tmp", f"speak-{os.getpid()}.log")
        os.makedirs(os.path.dirname(self.log), exist_ok=True)
        threads = max(2, min(12, CPUS * 3 // 5))  # 12 of 20 was the fastest; two servers at once gained nothing
        with open(self.log, "wb") as out:
            self.p = subprocess.Popen(
                [ENGINE, "-m", os.path.join(MODELS, "voice.gguf"), "-mm", os.path.join(MODELS, "codec.gguf"),
                 "--host", "127.0.0.1", "--port", str(self.port), "-t", str(threads), "-np", "1"],
                # its threads rest 2 ms after their work, not 200: they held up the word check (0 made speaking slower)
                env={**os.environ, "KMP_BLOCKTIME": "2"},
                stdin=subprocess.DEVNULL, stdout=out, stderr=out, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        import requests
        self.http = requests.Session()
        self.http.trust_env = False  # a proxy set on the PC is not for this
        try:
            until = time.time() + 300  # read from a slow disk the first time
            while True:
                if self.p.poll() is not None:
                    raise RuntimeError("The voice program stopped while starting:\n" + self.tail())
                try:
                    if self.http.get(f"http://127.0.0.1:{self.port}/health", timeout=3).status_code == 200:
                        return self
                except requests.RequestException:
                    pass
                if time.time() > until:
                    raise RuntimeError("The voice program did not start in 5 minutes:\n" + self.tail())
                time.sleep(0.3)
        except BaseException:
            self.__exit__()
            raise

    def __exit__(self, *_):
        self.p.kill()
        self.p.wait()
        try:
            os.remove(self.log)
        except OSError:
            pass

    def tail(self):
        with open(self.log, encoding="utf-8", errors="replace") as f:
            return f.read()[-1200:]

    def say(self, text, sample16k, seed):
        wav = io.BytesIO()
        sf.write(wav, sample16k, 16000, format="WAV", subtype="PCM_16")
        r = self.http.post(f"http://127.0.0.1:{self.port}/tts", data={"input": text, "seed": str(seed)},
                           files={"speaker_ref": ("line.wav", wav.getvalue(), "audio/wav")}, timeout=900)
        if r.status_code != 200:
            raise RuntimeError(f"The voice program answered {r.status_code}: {r.text[:300]}")
        y, rate = sf.read(io.BytesIO(r.content), dtype="float32")
        return (y if y.ndim == 1 else y.mean(1)), rate


class Ear:
    """Whisper for Khmer: what a made line sounds like."""

    def __init__(self):
        from faster_whisper import WhisperModel
        self.m = WhisperModel(os.path.join(MODELS, "check"), device="cpu", compute_type="int8",
                              cpu_threads=max(1, min(8, CPUS // 2)), local_files_only=True)

    def hears(self, y, rate, text=""):
        x = resample(y, rate, 16000)
        most = min(440, 40 + 4 * len(text))  # Khmer takes up to ~3 tokens a letter; more is the recogniser going round in circles
        return "".join(s.text for s in self.m.transcribe(x, language="km", beam_size=1, temperature=0, max_new_tokens=most,
                                                         condition_on_previous_text=False)[0])


# only Khmer letters: numbers, Latin names and signs are written in many ways
letters = lambda t: re.sub(r"[^\u1780-\u17b3\u17b6-\u17d2]", "", t)  # noqa: E731


def wrong(asked, heard):
    """Share of letters that differ (0: the same)."""
    a, b = letters(asked), letters(heard)
    if len(a) < 4:
        return 0.0  # too short to judge (a name, a number)
    row = list(range(len(b) + 1))
    for i, c in enumerate(a, 1):
        new = [i]
        for j, d in enumerate(b, 1):
            new.append(min(row[j] + 1, new[-1] + 1, row[j - 1] + (c != d)))
        row = new
    return row[-1] / len(a)


def drawn_out(asked, seconds):
    """Far longer than the words need (~12 letters a second): sounds or words were added. Tells it for short lines too."""
    return seconds > 1 + len(re.sub(r"\s", "", asked)) / 7


def spoken(text):
    # zero-width spaces are for line breaks; words in brackets at the start would describe a voice, not be said
    text = re.sub(r"[\u200b\u200c\u200d\ufeff]", "", text)
    return re.sub(r"\s+", " ", re.sub(r"[()\[\]{}<>|]", " ", text)).strip()


def cmd_speak(req):
    items = req["items"]
    unclear = []
    with sf.SoundFile(req["vocals"]) as src, Voice() as voice:
        ear, rate = Ear(), src.samplerate
        print(f"PROGRESS 0 {len(items)}", flush=True)
        for n, it in enumerate(items):
            src.seek(max(0, min(src.frames - 1, int((it["start"] - 0.05) * rate))))
            sample = src.read(int((min(it["end"] - it["start"], 15) + 0.1) * rate), dtype="float32")
            sample = resample(sample if sample.ndim == 1 else sample.mean(1), rate, 16000)
            text, best, best_wrong = spoken(it["text"]), None, 9.0
            heard_voice = len(sample) >= 4000 and float(np.sqrt(np.mean(sample ** 2))) > 0.0008
            for k in range(TRIES if heard_voice else 0):
                y, sr = voice.say(text, sample, int(it.get("seed", 1)) + k)
                if len(y) < sr // 10:
                    continue
                w = wrong(text, ear.hears(y, sr, text))
                if drawn_out(text, len(y) / sr):
                    w = max(w, USABLE + 0.1)
                if w < best_wrong:
                    best, best_wrong = (y, sr), w
                if w <= CLEAR:
                    break
            if best is not None and best_wrong <= USABLE:
                y, sr = best
                part = it["out"] + ".part"
                sf.write(part, np.clip(y, -1, 1), sr, format="MP3")  # whole or not at all
                os.replace(part, it["out"])
                print(f"DONE {n}", flush=True)
            else:
                unclear.append(n)
                print(f"UNCLEAR {n}", flush=True)
            print(f"PROGRESS {n + 1} {len(items)}", flush=True)
    return {"unclear": unclear}


def cmd_check(_req):
    Ear()
    t = np.arange(32000) / 16000
    with Voice() as v:
        y, sr = v.say("សួស្តី", (0.1 * np.sin(2 * np.pi * 150 * t)).astype(np.float32), 1)
    if len(y) < sr // 10:
        raise RuntimeError("no sound came out")
    sf.write(io.BytesIO(), y, sr, format="MP3")
    print("ok")
    return {}


if __name__ == "__main__":
    command, req_path, res_path = sys.argv[1:4]
    request = {} if req_path == "-" else json.load(open(req_path, encoding="utf-8"))
    result = {"speak": cmd_speak, "check": cmd_check}[command](request)
    if res_path != "-":
        with open(res_path, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False)
