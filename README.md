# Khmer AI Dubber · បញ្ចូលសំឡេងខ្មែរ (Next.js)

Upload a Chinese or English video (or paste a link) and get back:

- 🎬 the video dubbed in Khmer with a **Khmer AI voice**: 🎭 auto (boy or girl per line, like the original speaker),
  👦 boy (Piseth) or 👧 girl (Sreymom)
- 📝 **Khmer subtitles** as a `.srt` file and as a selectable track, optionally burned into the picture
  in your own style (any Khmer font – also your own .ttf/.otf –, size, colours, outline or box, top or bottom)
- 🏷️ **your logo** sliding across the picture once a minute (or every 30 s … 5 min)
- ✂️ only **part of the video** if you like (cut from … to …)
- 📱 in the **shape for each platform**: as the source, 16:9 YouTube, 9:16 TikTok / Reels / Shorts, 1:1 or 4:5 posts,
  at 1080p / 720p / 480p
- 🔊 a **sound mix you control**: the original voices removed (or kept quietly), music level, Khmer voice level and
  sound, your own background music, other levels for parts of the video – normalised to −14 LUFS like YouTube plays
- 🧽 the **subtitles and logo already in the video removed** – found automatically, filled in from the picture
  around them (or blurred, or covered)
- ✨ CapCut-style **effects**: filters (Vivid, Warm, Cool, Cinematic,
  Vintage, Black & white), brightness / contrast / saturation, sharpen, mirror, fade in & out, a progress bar,
  your text on the picture (channel name, episode) and animated subtitles (fade or pop)
- 📝 the original-language `.srt`, plus the Khmer audio on its own
- ✂ **a video editor too** (like CapCut / Premiere) – also for videos you don't dub (**Edit only** projects keep
  their own sound): cut parts out with In / Out marks (keys `I`, `O`, `Delete` – ripple delete, picture, sound and
  subtitles together), **remove silent parts** in one click (jump cut), **speed** 0.5×–2×, **undo / redo**
  (`Ctrl+Z` / `Ctrl+Y`), **image stickers** (PNG, animated GIF) dragged on the picture, slow **zoom** (Ken Burns)
  or **punch-in** zoom, **karaoke subtitles** (the word being said lights up), **noise reduction**, your channel's
  **intro / outro** clips, **several shapes in one export** (16:9 + 9:16 …), a **thumbnail maker** (frame + big
  Khmer title) and a **translation glossary** (names always translated the same way)
- 📦 **batch**: many links and / or files at once, each dubbed (or edited) and exported one after the other
- ⚡ **subtitles the video already has** (an English or Chinese track in the file, or the uploader's subtitles on
  YouTube / Bilibili …) are used as they are instead of listening with Whisper – much faster. Chinese or English
  subtitles that are **part of the picture** are found and read too (PP-OCRv6), and used when they cover at least 80% of the
  speech (one or more rows; also English ones under Chinese speech); *Get the words from: Always the speech* turns all of this off. With 🎭 auto, 👦 boy or 👧 girl the voices are separated from the music in the
  background, so the Khmer voice is ready without waiting for it

---

## Quick start (Windows 10/11)

New PC? [setup.md](setup.md) has every step in order.

### Step 1 – Get the code (once)

Open **PowerShell**, go to the drive with the most free space (the app downloads ~11 GB into its own folder,
never onto drive C:), and clone the project:

```powershell
D:
git clone https://github.com/SILAMEAS/AI-khmer-dub.git
cd AI-khmer-dub
```

No git? Download the ZIP from GitHub (**Code → Download ZIP**), unzip it on drive D: and open that folder instead.

### Step 2 – Run one command

```powershell
.\start.cmd
```

Or **double-click `start.cmd`** in File Explorer. That's all – nothing else to install or configure by hand.

The first time, it installs everything by itself (10–20 minutes, mostly downloads):

```text
[1/7] Checking this PC and installing Node packages
[2/7] ffmpeg (audio and video processing)
[3/7] Speech recognition (whisper.cpp) and video downloader (yt-dlp)
[4/7] Speech recognition models
[5/8] Python for removing the original voices from the music
[6/8] Voice separation packages and models (~2 GB, takes a while the first time)
[7/8] Removing duplicates and files the app does not use
[8/8] Building the app
Khmer AI Dubber: http://127.0.0.1:5000
```

Nothing is installed on drive C: ffmpeg, Python and (when the PC has none) Node.js are downloaded as portable
copies into the project folder, and npm's cache and temporary files stay there too.
If it stops with a message, follow it (see [If something goes wrong](#if-something-goes-wrong)) and run `.\start.cmd` again –
it continues where it stopped.

### Step 3 – Use it

The browser opens **<http://127.0.0.1:5000>** by itself. Upload a video, pick a voice, click **Start dubbing**.
**Keep the `start.cmd` window open** while you use the app – closing it stops the app.

### Every time after that

```powershell
cd D:\AI-khmer-dub
.\start.cmd
```

(or double-click `start.cmd`). It starts in a few seconds.

### Getting updates

```powershell
cd D:\AI-khmer-dub
git pull
.\start.cmd
```

`start.cmd` notices what changed and re-installs or rebuilds only what is needed.

### What `start.cmd` does

1. Uses the Node.js on the PC if it is 20.9 or newer, or else downloads a portable Node.js LTS into `bin\node`. npm's cache
   (`.cache\npm`) and all temporary files (`tmp\`) are kept in the project folder.
2. Runs **`npm run setup`** – the first time, and again whenever `scripts/setup.mjs` or `package-lock.json` changed
   (it remembers a fingerprint in `.setup-done.json`). Setup is the table below.
3. Runs **`npm run build`** when the code changed since the last build.
4. Starts the app and opens the browser.

It is a `.cmd` file on purpose: new Windows PCs block PowerShell scripts (`.ps1`) by default; `start.cmd` runs
`start.ps1` anyway, so nothing has to be changed in Windows.

### What setup installs and configures

| # | Step | What happens | Where it goes | Size |
|---|---|---|---|---|
| 1 | Checks | Node.js version, free disk space; removes leftovers of interrupted runs | – | – |
|   | **Visual C++ runtime** | installed when missing (whisper.cpp and PyTorch need it; Windows asks for permission once) | Windows | small |
|   | Node packages | `npm install` (Next.js, React, msedge-tts) | `node_modules/` | ~0.5 GB |
| 2 | **ffmpeg** | **downloaded**: gyan.dev's full build (`.zip` from GitHub; it has rubberband and draws Khmer subtitles correctly – other builds don't), or copied in if that build is already on the PC | `bin/` | ~0.4 GB |
| 3 | **whisper.cpp** | speech recognition program (build b5454, the one tested with this app); only the 2 programs the app uses are kept | `bin/whisper/` | small |
|   | **yt-dlp** | downloads videos from links (updates itself once a day) | `bin/yt-dlp.exe` | small |
|   | **aria2c** | downloads each video file over 8 connections at once | `bin/aria2c.exe` | small |
|   | **Deno** | runs YouTube's JavaScript for yt-dlp (without it: 480p at most, or "not a bot" errors) | `bin/deno.exe` | ~0.1 GB |
| 4 | Speech models | Whisper `large-v3-turbo` (q8) + Silero VAD (skips music and silence) | `models/` | ~0.9 GB |
| 5 | **Python 3.12** | a **portable** Python downloaded into the project (nothing installed in Windows); an existing environment made from a Python elsewhere is moved here | `py/python/` | ~0.1 GB |
|   | Python environment | a private environment just for this app | `py/venv/` | – |
| 6 | Voice separation packages | PyTorch (CPU) 2.14.1, Demucs 4.1.0, OpenVINO 2026.4.1 – **exact tested versions**; packages left from older versions of the app are uninstalled | `py/venv/` | ~1 GB |
|   | **OpenCL** (Windows x64) | Khronos' current `OpenCL.dll`, used only by the voice separation: with the old one many PCs have in Windows, the Intel graphics are not found and the slower CPU does the work. Nothing in Windows is changed | `py/opencl/` | < 1 MB |
|   | **Fast speech recognition** | the same Whisper `large-v3-turbo` in two halves: listening on Intel's OpenVINO, words on faster-whisper 1.2.1 – twice as fast as whisper.cpp, which takes over when this can't be installed or fails | `py/listen/`, `models/listen/` | ~2.4 GB |
|   | **Chinese speech** | SenseVoice Small by FunAudioLLM, Alibaba Group ([FunASR Model License 1.1](https://github.com/modelscope/FunASR/blob/main/MODEL_LICENSE)), run by sherpa-onnx (Apache-2.0) | `py/sense/`, `models/sense/` | ~0.3 GB |
|   | **English, Spanish and 23 more European languages** | Parakeet TDT 0.6B v3 by NVIDIA ([CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/)), run by the same sherpa-onnx | `models/europe/` | ~0.7 GB |
|   | **Who speaks** | CAMPPlus voice prints (Apache-2.0), which tell people apart | `models/like/` | 28 MB |
|   | **Subtitle reader** | PP-OCRv6 small (Apache-2.0): finds and reads subtitles in the picture | `models/read/` | 31 MB |
|   | Separation models | MDX-Net Kim Vocal 2 + Demucs (voices apart from the music) | `models/` | ~0.2 GB |
| 7 | **Duplicates** | removes older versions of a model, second copies and anything the app does not use: other `ggml-*.bin` files, old voice-model versions, Node packages not in `package-lock.json`, a second version of a Python package, OpenVINO's compiled model after an OpenVINO upgrade, the portable Node.js once the PC's own is new enough. Old models and programs are also looked for at **every** `start.cmd`, before anything is downloaded (`scripts/clean.mjs`); your projects are never touched | – | frees space |
| 8 | Build | `npm run build` | `.next/` | small |

Temporary files and download caches stay in the folder too (`tmp/`, `.cache/npm/`, `py/tmp/`); pip's download
cache (`py/cache/`) is deleted once the packages are installed.

**Setup repairs itself.** Every time it runs it checks that each program actually starts, not only that it is
there: a program that does not start is downloaded again, a broken `node_modules` is reinstalled with `npm ci`, a
broken Python environment is rebuilt, and a project folder that was moved or copied to another drive or PC gets
its Python environment pointed at the new place. Half-finished downloads (`*.part`) are thrown away, and a
download that fails is tried again (3 times).

### Setup options

You normally don't need these: `start.cmd` runs setup for you. To choose options, add them to `start.cmd`
(`.\start.cmd --no-separation`) or run setup yourself – `start.cmd` remembers your choice next time.

Removing the original voices is optional: if it cannot be installed (no internet, a blocked download), setup says
so, the app starts anyway (the original voices are then lowered instead), and setup tries again the next time
`start.cmd` runs. A setup that is already
up to date takes about half a minute and works offline.

```powershell
npm run setup                   # everything (recommended)
npm run setup -- --no-separation   # no Python, ~5 GB less: the original voices can only be lowered, not removed, and speech recognition takes twice as long
npm run setup -- --all          # also the medium + small Whisper models (faster, less accurate recognition)
npm run setup -- --no-build     # skip the build at the end
npm run setup -- --clean        # reinstall all programs and packages from scratch (keeps the downloaded models)
```

`--no-separation` can be undone later: just run `npm run setup` again.

### If something goes wrong

| Message | What to do |
|---|---|
| `Node.js 20.9 or newer is needed` | you ran `npm run setup` with an old Node.js: use `start.cmd` (it brings its own Node.js), or install the current LTS from <https://nodejs.org> |
| `whisper-cli failed (code 3221225781)` | a DLL is missing (the Visual C++ runtime): run `start.cmd` again – setup installs it – or install <https://aka.ms/vs/17/release/vc_redist.x64.exe> |
| Downloads fail at work or school (a proxy) | `start.cmd` uses the proxy Windows is set to (also an automatic "PAC" script) for everything. A proxy that needs a password: set it yourself first, `$env:HTTPS_PROXY = "http://user:password@proxy:8080"`, then `.\start.cmd`. The proxy in the app's network settings is used too (a `socks5://` one only for video links) |
| `This PC has an ARM processor with Windows 10` | the programs are made for x64 PCs; Windows 11 on ARM runs them, Windows 10 on ARM cannot |
| `Setup is already running in another window` | `start.cmd` was opened twice during the install: wait for the first window to finish |
| No Khmer text or no Khmer voice | run `npm run check`: it tests Google's translator and Microsoft's Khmer voices from this PC and says why one fails. `403` for the voices: Microsoft changed its access - `git pull`, close the app, run `start.cmd` (or update `msedge-tts`) |
| Anything else that keeps failing | `npm run setup -- --clean`, then `start.cmd` – reinstalls everything except the big model downloads |
| A download of ffmpeg, Python or Node.js failed | check the internet connection and run `start.cmd` again; or put `ffmpeg.exe` + `ffprobe.exe` into `bin\`, or set `$env:PYTHON` to a Python 3.12 |
| `running scripts is disabled on this system` | you ran `start.ps1` directly – use `start.cmd` instead |
| `Only X GB free on D:\` | free some space, or move the project folder to a bigger drive and run `start.cmd` there |
| A download stopped halfway | run `start.cmd` again – it continues where it stopped |
| `The Python environment is broken` | happens when the Python it was made from is uninstalled; setup rebuilds it by itself |

To use a specific Python, set it before running setup: `$env:PYTHON = "D:\Python312\python.exe"; npm run setup`

---

## Start the app (every time)

```powershell
.\start.cmd
```

It opens **<http://127.0.0.1:5000>** for you. Translation and the Khmer AI voices need internet.

## Using it

The editor looks like CapCut: **tools on the left**, **the video in the middle**, **settings on the right** and a
**timeline** at the bottom. Everything you change shows **live in the player** – subtitles, text, logo, filters,
the band over old subtitles, the shape, and the sound (levels, bass / treble, echo, music, parts). Nothing is
merged until you press **Export**, so editing is instant.

```text
┌─ top bar: project · progress · Export ─────────────────────────────────────────┐
│ 📁 🗣 💬 T │ left panel       │          video player          │ right panel     │
│ 🎨 ✨ 🎵 🏷 │ (choose)         │   ▶ 0:12 / 1:47 · shape · 📷   │ (adjust)        │
├───────────┴─────────── timeline: cut · subtitle lines · sound parts ────────────┤
```

1. **📁 Media** – **Import video** (or drop it on the player, or paste a link), the original language, and
   *Check the translation first*. To dub only a part, drag the white **cut handles** in the timeline (or type the
   times on the right). Press **▶ Start dubbing**. **Your own subtitle file** (`.srt`, `.vtt`) replaces the listening, a Khmer one
   the translation too. **🔔 Tell me when it is ready** shows a Windows message; **💾 Space used** frees what is made again when needed.
   Your projects are listed here too (✕ deletes one with its files, also while it is
   working). **■ Stop** ends what a project is doing: finished work is kept, *Try again* goes on from there, and the
   next project in the queue starts.
2. **🗣 Voice** – 🎭 *Auto* (the usual choice): a boy or girl voice for each line, following the pitch and loudness of the person who
   speaks. Or 👦 *Boy*, 👧 *Girl*; speaking speed,
   *sound like the speaker*. **👥 Characters** finds who says each line by the sound of the voices: name them, and give each one voice for
   the whole video. One person can be listed twice: give both the same name.
3. **💬 Captions** – every line, editable, with **Find / Replace all**. Click a line (here or in the timeline) to
   jump to it; on the right you can play it, edit the Khmer, change who says it (or 👦 / 👧). Edited lines get a
   yellow dot. On the right: the **subtitle style** – presets, font (or *Upload*), size, colours, outline or box,
   top or bottom, animation (fade / pop), *Khmer + original*.
   **⚠ Problems** (Captions) lists every line that needs you, with the reason: no Khmer voice, text that is not
   Khmer (often a name: type it, or add it to the Glossary), or words repeated many times. Click one to go to it;
   **↻ Voice** or **↻ Translate** does only that line again. The same lines are orange in the list and the timeline.
   On a line: change its **times**, **✂ Split** it at the playhead, **⛓ Join** it with the next, say **who** speaks. Voices already made
   move along; only what changed is made again. **📄 Khmer from a file**: download the original lines, translate the `.srt` anywhere, bring it back.
   **✨ Better translation**: paste a free [Gemini key](https://aistudio.google.com/apikey) (kept in `branding/gemini.json`, never in git); leave billing off
   in that Google project and it costs nothing. The lines are sent to Google, which may use them to improve its products on the free plan.
4. **T Text** – text shown the whole time (channel name, episode), its corner, size and colour.
5. **🎨 Filters** – Vivid, Warm, Cool, Cinematic, Vintage, B & W; brightness, contrast, saturation, sharpen.
6. **✨ Effects** – **remove the subtitles and logo already in the video**: *🔍 Find the subtitles and logo* puts a
   band over the old subtitles and a box over each logo (or place them yourself: drag them on the player, the corner
   resizes); each is *filled in* from the picture around it, *blurred* or covered with a *solid colour* – 📷 under the
   player shows the exact result. Also mirror, fade in & out, progress bar.
7. **🎵 Audio** – *Keep original sound* or *Khmer voice only*; **Original voices: Keep, lower / Remove / Custom**
   (*Remove* is the default: the voices are separated from the music by themselves, in the background, about half
   a minute for 2 minutes of video, the preview then plays the music without them; every new project starts with it, and with music and effects at 100%); music level between lines
   and while someone speaks; **your own background music**; the Khmer voice's volume, bass, treble and echo;
   **volume for parts** of the video (shown in the timeline). Only *pitch* is heard after the voices are remade or
   the video is exported.
8. **🏷 Logo** – upload it once; it slides across the picture every 30 s – 5 min.
9. **⬆ Export** – shape (16:9, 9:16 TikTok, 1:1, 4:5), how the empty space is filled, resolution, quality. **Export**
   merges everything into one MP4 and lists the downloads: the video, Khmer `.srt`, Khmer + original `.srt`,
   original `.srt`, Khmer audio. *Exported* in the player shows the finished file; 📷 renders one exact frame.

**Voice changes apply by themselves**: change the voice, the speed or *sound like the speaker* and the new voices
are made in a moment; edit a line and its voice is remade 2 s after you stop typing – only what changed, in seconds.
The player then uses them; no need to export.

You can open a project at a tool and a moment with a link: `http://127.0.0.1:5000/?job=<id>&tab=captions&t=1:30`.

### How long it takes

Without an NVIDIA graphics card everything runs on the processor. On a 12-core PC:

| Voice | Speed |
|---|---|
| 🎭 Auto / 👦 Boy / 👧 Girl | ~1 minute for a 5-minute video. A 99-minute film with Chinese subtitles in the picture: 8 minutes until the Khmer voices were ready (reading the subtitles 4½, translation ½, voices 3). Without subtitles the speech is recognised, which takes about twice as long as reading |
| Editing (subtitles, logo, effects, sound) | instant – shown live in the player |
| Update voices after editing lines | a few seconds: only the edited lines |
| Export | measured ~35 s for a 1:47 video with burned-in subtitles (the picture is encoded again); faster when nothing on the picture changes |

Times vary by ±30% from run to run on the same PC, and grow when anything else uses the processor
(for example two dubbing jobs at once).
A 5-minute video in 20 seconds would need a fast NVIDIA graphics card – and even then only for the AI voices.

Start with a short clip to try it.

---

## How it works

| Step | Tool |
|---|---|
| Download link | `bin/yt-dlp.exe` + `bin/deno.exe` (YouTube, Facebook, TikTok, Bilibili, Douyin … up to 1080p), with the site's own subtitles – see [Video links](#video-links) |
| Subtitles already there | an English / Chinese subtitle track in the file, or the uploader's subtitles on the site, are used instead of Whisper (`lib/captions.ts`); else those in the picture (`scripts/read.py`): 60 moments are looked at for text that keeps its place and changes, then that strip is read five times a second |
| Speech → text | Chinese: SenseVoice Small (`scripts/listen.py`) - on a 99-minute film 177 s instead of Whisper's 388 s, and 410 wrong characters of 3245 instead of 473. Every other language, and parts that came back empty: `large-v3-turbo` on OpenVINO + faster-whisper (`scripts/listen.py`), or whisper.cpp when that is not installed (and for medium / small). Silero VAD finds where people speak (on the voices separated from the music when possible); the speech is glued together, recognised, and every word is put back at its real time – a new line at every pause; speech that came back empty is listened to again |
| Who speaks (AI voices) | pitch of each line (YIN, `lib/voice.ts`) → boy or girl voice. A question and its answer become two lines: voice prints tell where another person starts (`scripts/like.py`) |
| Voices apart from the music | MDX-Net Kim Vocal 2 (OpenVINO, on the Intel graphics; on the CPU when there are none), Demucs when that is missing – in the background, so the original voices can be removed (`scripts/separate.py`, `lib/stems.ts`) |
| Translate → Khmer | Google Translate, sent in batches so lines keep their context; or Google's Gemini with your own free key (`lib/gemini.ts`): it reads the whole story first, then the lines in batches of 80. What it can't do (free requests used up) Google Translate does |
| Khmer voice | Microsoft Edge neural voices via `msedge-tts`, 24 lines in parallel, asked for again after 0.9 s without an answer; pitch moved toward the original speaker; long lines spoken faster by the voice itself |
| Sync | each line fitted into its original time slot (ffmpeg `rubberband`, or `atempo`, at most 1.6× faster), loudness follows the original, short fades against clicks |
| Soundtrack | original voices removed (separated in the background, see above), lowered, or kept at a level you choose; music dips while people speak; your own music mixed in |
| Output | ffmpeg: video copied as-is, or re-encoded when subtitles are burned in |

### Video links

A link goes through these steps (`lib/download.ts`); after step 7 it is exactly like an uploaded file.

| # | Step | What happens |
|---|---|---|
| 1 | Read the link | the first `https://…` in what was pasted – a whole share text works too ("复制打开抖音 https://v.douyin.com/… 看看") |
| 2 | Start on paste | the moment a link is pasted it starts downloading by itself – what the site says (title and length are shown, or why it can't be downloaded) and then the **sound** – into `jobs/_prefetch/`; while you choose the voice and settings it keeps going, and **Start** takes it over (in our test the sound was handed to the pipeline 0.08 s after Start). Not started within 2 hours: deleted |
| 3 | Update yt-dlp | at most once a day (`yt-dlp -U`); sites change often, and an old yt-dlp is the most common reason links stop working |
| 4 | Ask the site once | title, formats and subtitles are read once (on paste, or on Start) (yt-dlp with Deno for YouTube's JavaScript, the proxy from **Network**, 30 s timeouts and many retries) and saved as `info.json`; the downloads use it instead of asking again |
| 5 | Download, fast | the **picture and the sound at the same time**, each file over **8 connections** (aria2c) or 8 pieces at once (streamed formats); the picture no bigger than the export size (Export → size, short side: 480 / 720 / 1080), so nothing is downloaded only to be thrown away; a stopped download goes on where it stopped |
| 6 | Start before the end | as soon as the **sound** is in (a few MB), subtitles, speech recognition and translation start; the picture keeps coming meanwhile and is merged into `input.mp4` (and cut, for a part of the video) at the end – for most videos the download takes no extra time at all |
| – | Sign-in (only if asked) | when YouTube says "confirm you're not a bot", the download runs again with the YouTube login of Firefox, Edge or Chrome on this PC (as chosen under **Network**) |
| 7 | Subtitles | the uploader's English / Chinese subtitles come down with the sound into `captions/` and are used instead of Whisper |
| 8 | Checked whole | every downloaded file's length is compared with the video's: a download can end early while saying all went well (an 82-minute film once came back as 25 s of picture and 60 s of sound). A short file is deleted and downloaded again with fresh addresses (still over 8 connections), and only after a second short file with yt-dlp's own downloader in 10 MB requests (one connection: on networks that slow each connection down it measured ~2 KB/s against ~3.6 MB/s with aria2c); a short `input.mp4` from an earlier try is never reused |
| ✗ | When it fails | the reason in plain words with what to do (network blocked, sign-in, private, removed, blocked in your country, unsupported link, live stream), then yt-dlp's own last error line; a download where nothing comes through for 4 minutes (aria2c keeps printing `DL:0B` then) is reconnected with fresh addresses and goes on where it stopped, up to 5 times |

**Long videos (up to 4 hours and more).** Before downloading, the free disk space is checked against the video's
length (about 25 GB for 4 hours at 1080p: the download, the work files and the export). The site's download
addresses expire after some hours (YouTube's after ~6): when the site starts answering "403 Forbidden", the download
is stopped at once, the site is asked for new addresses, and it goes on where it stopped (an hour-old answer is
renewed before a download even starts). Waits between retries grow from 1 s to 8 s at most. Progress shows the file size, speed and time left (`Downloading video 40% of 3.0GiB · 3.5MiB/s · 9m35s left`); the free-space check also uses the file size the site gives (plain `.mp4` links often have no length), and the picture and sound are merged without a second pass over the file. Unfinished pieces of
streamed videos are an error, never silently left out. The dubbed lines are lined up on disk, not in memory
(a 4-hour film: 0.12 GB instead of 2.5 GB).

**If links fail but uploads work**, the network is the cause almost every time. Some networks (offices, schools)
block or slow video sites: `google.com` loads but YouTube, TikTok, Facebook and Bilibili time out, and after a few
timeouts YouTube starts asking "confirm you're not a bot". Then:

- use another connection (a phone hotspot or home Wi-Fi), or
- put your proxy / VPN address under **Media → Video link → Network** (e.g. `http://127.0.0.1:7890` or `socks5://127.0.0.1:1080`), or
- download the video another way and use **Upload file** (it is processed exactly the same).

For "not a bot" on a good connection: sign in to YouTube in Firefox (works best – Chrome and Edge often lock their
logins away from other programs), close Firefox, and try again.

### Folders

| Folder | Contents | In git? |
|---|---|---|
| `app/` | the editor (`page.tsx`; `editor/`: `Player.tsx` live preview, `Timeline.tsx`, `look.tsx` picture settings, `sound.tsx` sound settings and live sound, `common.ts`) and API routes (`api/*`) | yes |
| `lib/` | `pipeline.ts` (all processing steps), `download.ts` (video links), `captions.ts` (subtitles already in the video), `jobs.ts` (queue), `voice.ts` (pitch), `stems.ts` (voice separation bridge), `branding.ts` (subtitle style, fonts, logo), `tools.ts` | yes |
| `branding/` | your logo and uploaded fonts, used for every video | no |
| `scripts/` | `setup.mjs` (installer), `separate.py` (voices apart from the music), `listen.py` (speech recognition), `read.py` (subtitles in the picture), `like.py` (who speaks) | yes |
| `bin/`, `models/`, `py/` | downloaded programs (ffmpeg, whisper.cpp, yt-dlp, a portable Node.js if needed), models, the portable Python (`py/python`) and its environment (`py/venv`) – made by `npm run setup` | no |
| `tmp/`, `.cache/` | temporary files and npm's download cache (kept off drive C:) | no |
| `jobs/<id>/` | one folder per video you dub (input, subtitles, voices, output) – delete old ones to free space | no |

Only dub videos you have the rights to use, and only copy people's voices with their permission.
