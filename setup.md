# Setup on a new PC

Follow these steps in order after you get the code from GitHub.

## Before you start

- Windows 10 or 11, **64-bit**
- At least **16 GB free** on the drive you use (setup downloads about 11 GB; about 7 GB with `.\start.cmd --no-actors`, which leaves out the original actors' voices)
- A working internet connection. The app also needs it later, to make the Khmer text and voices
- **Git**: <https://git-scm.com/download/win>

You do **not** need to install Node.js, Python or ffmpeg. Setup gets them for you.

Do **not** copy these folders from another PC: `node_modules`, `.next`, `bin`, `py`. Setup makes them on each PC.

## Step 1 – Clone the code

Open **PowerShell**:

```powershell
D:
git clone https://github.com/SILAMEAS/AI-khmer-dub.git
cd AI-khmer-dub
```

No drive D? Use another drive or folder with enough space.

## Step 2 – Run setup and start the app

```powershell
.\start.cmd
```

- The first time takes about 10–20 minutes, or longer on slow internet. Keep the window open.
- If Windows asks to install **Microsoft Visual C++**, click **Yes**.
- If it stops, run `.\start.cmd` again. Finished steps are skipped.

## Step 3 – Check the result

Near the end of setup you must see three ✓:

```text
Checking the online services (Khmer text and voice)
  ✓ Khmer text (Google Translate)
  ✓ Khmer voice, female (Microsoft)
  ✓ Khmer voice, male (Microsoft)
```

If you see ✗, the reason is on the same line. See [Problems](#problems).

## Step 4 – Test with a short video

1. The browser opens <http://127.0.0.1:5000> by itself.
2. Upload a video of about 1 minute and click **Start dubbing**.
3. Check the Khmer text, then click **Generate Khmer voice**.
4. Click **Export**.

When this works, the PC is ready for long videos.

## Every day

```powershell
cd D:\AI-khmer-dub
.\start.cmd
```

Keep the window open while you use the app. Closing it stops the app.

## Get new code (update)

1. **Close the app first**: press **Ctrl + C** in its window, or close the window. Refreshing the browser is not enough.
2. Then run:

```powershell
cd D:\AI-khmer-dub
git pull
.\start.cmd
```

`start.cmd` installs what changed and builds the app again.

## When a step fails in the app

Click the button. It repeats only the step that failed and keeps the finished work.

| Button | What it does again |
|---|---|
| ↻ Try again | Download, speech recognition or translation |
| ↻ Retry Khmer voice | The Khmer voices |
| ↻ Retry failed voices | Only the lines that have no voice |
| ↻ Retry export | The export |

## Problems

First test the online services. In the project folder:

```powershell
npm run check
```

If it says `npm` is not recognized, this PC uses the app's own Node.js. Run this first, in the same window:

```powershell
$env:Path = "$PWD\bin\node;$env:Path"
```

| Problem | What to do |
|---|---|
| Khmer voice: **403** | Close the app, `git pull`, then `.\start.cmd`. If a fresh start still gives 403, Microsoft changed its service again and the code needs a newer `msedge-tts` |
| Khmer text: **HTTP 429** | Google is limiting this internet connection. Wait a while, then click ↻ Try again |
| `fetch failed`, `ECONNREFUSED` or a timeout | Check the internet, VPN, firewall or proxy |
| `running scripts is disabled` | Run `start.cmd`, not `start.ps1` |
| `Setup is already running in another window` | Wait for the other window to finish |
| `git pull` says local changes would be overwritten, and names only `next-env.d.ts` | `git checkout -- next-env.d.ts`, then `git pull` again |
| It still fails | Close the app, run `.\start.cmd --clean`. This installs the programs again and keeps the models and your projects |

More details are in [README.md](README.md).
