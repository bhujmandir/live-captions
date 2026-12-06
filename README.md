# Live Captions

Live subtitles for a spoken event. Someone speaks Gujarati; English text appears on the
screen two or three seconds later, burnt into the video that the hall and the livestream
both see.

It was built for a Swaminarayan katha and proven on one — 28 hours of a swami speaking
Gujarati, captioned live into a vMix broadcast. Nothing in it is specific to that event.
It handles 23 Indic languages and English, in any direction.

**You do not need to be a programmer to run this.** Download the installer for your computer,
open it, and a five-minute setup asks for your two keys, your audio input and where the
captions go. Nothing else needs installing first: no Python, no command line.

---

## Contents

- [What you need before you start](#what-you-need-before-you-start)
- [Install](#install)
- [Running without a screen (CLI only)](#running-without-a-screen-cli-only)
- [Building the installers](#building-the-installers)
- [From source — macOS and Linux](#quick-start--macos-and-linux)
- [From source — Windows](#quick-start--windows)
- [Stopping it](#stopping-it)
- [Choosing your translator: Gemini or Mayura](#choosing-your-translator-gemini-or-mayura)
- [The glossary — the single most important file](#the-glossary--the-single-most-important-file)
- [Getting the captions on screen](#getting-the-captions-on-screen)
- [What the operator sees](#what-the-operator-sees)
- [Settings](#settings)
- [Running the tests](#running-the-tests)
- [Known problems](#known-problems)
- [Things that were tried and do not work](#things-that-were-tried-and-do-not-work)
- [Changing it](#changing-it)
- [Licence](#licence)

---

## What you need before you start

**A Sarvam AI account and API key.** This does the listening, and it is the speech service
this tool was built and proven on. Around £8 for a 28-hour event. An experimental
[Gemini-only mode](#experimental-gemini-only-no-sarvam-key) can run without it; it has not been
tested on live audio. <https://dashboard.sarvam.ai>

**A Google Gemini API key, on the paid tier.** This does the translating, and it is what
makes the captions good rather than passable. Around £2.50 for a 28-hour event.
<https://aistudio.google.com/apikey>

> ⚠️ **The Gemini free tier cannot run this live.** A speaker produces roughly 15 captions a
> minute, which is exactly the free tier's per-minute limit. A six-minute test already hit a
> rate-limit error. You need Tier 1. The cost is small; the free tier is simply the wrong
> shape.

**A computer with an audio input**, on the same machine or the same network as whatever puts
the video on screen. A Mac, a Linux box or a Windows PC all work.

**Somewhere to put the captions** — vMix, OBS, ProPresenter, or just a browser window on a
second screen. See [Getting the captions on screen](#getting-the-captions-on-screen).

You do **not** need a Gemini key to try it out. Without one the tool uses Sarvam's own
translator and still works — just less well. See the comparison below.

### Experimental: Gemini only, no Sarvam key

> ⚠️ **UNTESTED on live audio, and not yet scored on a replay.** Everything above was measured
> with Sarvam listening. This mode has only been exercised by the automated tests, against a
> fake speech service. Replay a real recording through it (`tools/replay_audio.py`) and read
> the result against the published translation before it goes anywhere near a hall.

Set `CAPTION_SPEECH=gemini` in `.env` and the tool runs with only a `GEMINI_API_KEY`: Gemini
Live does the listening instead of Sarvam. `SARVAM_API_KEY` can be left empty. Two modes,
chosen with `GEMINI_LIVE_MODE`:

- **`transcribe`** (the default). Gemini Live writes down the Gujarati; the briefed Gemini
  translator then turns it into English, exactly as on the default setup. This keeps the path
  that scored 24 out of 24 on terminology.
- **`translate`**. Gemini Live hands back English directly, in one step, with the glossary in
  its instructions. Fewer moving parts, but this is not the path that was scored.

Without a Sarvam key there is no Mayura underneath: if Gemini cannot translate a line, the
original Gujarati goes up instead. Still never a blank caption.

**Cost.** Roughly **US$0.037 per minute of audio** for the default live model
(`gemini-3.5-live-translate-preview`) — about **US$62 for a 28-hour event**, an estimate, not a
measured bill. In `transcribe` mode the text translator is on top of that (around £2.50).

**The Gemini free tier is unsuitable** — its rate limits are the wrong shape for live captions
(see the warning above), and on the free tier Google may use what you send to improve its
products. For a recording of a katha, use a paid (Tier 1 or above) key.

---

## Install

Download the file for your computer from the
[latest release](https://github.com/bhujmandir/live-captions/releases/latest):

| Computer | File |
|---|---|
| Windows 10/11 | `Live-Captions-Setup-<version>.exe` |
| Mac (Apple silicon) | `Live-Captions-<version>-mac-arm64.dmg` |
| Mac (Intel) | `Live-Captions-<version>-mac-x64.dmg` |
| Linux | `Live-Captions-<version>-linux-x86_64.AppImage`, or `…-linux-amd64.deb` |

Open it and the setup takes you through: bringing settings across from an older install (the
hall PC), the keys (each with a **Test** button), the audio input and its level, the glossary,
and the overlay URL for vMix. Everything there can be changed later in **Preferences**.

How the app behaves, because it is not a normal window:

- **Closing the window does not stop the captions.** It goes to the tray (the menu bar on a Mac).
  The captions keep going until someone stops them on purpose.
- **Quitting while captions are on asks first**, and says that the hall loses them.
- **It starts when the computer starts** (Windows by default; a switch in Preferences → Startup).
- **Updates are offered, never forced, and never installed while captions are on.**
- The overlay URL is unchanged: `http://127.0.0.1:8765/?overlay=1`, so an existing vMix
  preset keeps working.

> ⚠️ The installers are **not code-signed yet.** Windows shows a SmartScreen warning (More info →
> Run anyway); on a Mac, right-click the app → Open the first time. See
> [`docs/releasing.md`](docs/releasing.md).

## Running without a screen (CLI only)

The same engine ships on its own as `live-captions-cli-<version>-<os>-<arch>` (`.zip` on Windows,
`.tar.gz` elsewhere), for a machine nobody sits at. Unpack it and:

```bash
live-captions config set SARVAM_API_KEY -     # paste the key, then Ctrl+D (never on the command line)
live-captions config set GEMINI_API_KEY -
live-captions doctor                          # checks keys, audio devices, port, glossary
live-captions serve                           # operator page at http://<this machine>:8765/
live-captions config list                     # every setting, where it comes from
```

Keys go to the system keychain where there is one, otherwise a file only this user can read.
A real environment variable still overrides anything saved. Settings can also be changed from
the operator page's Preferences, but only from the machine itself unless `ALLOW_REMOTE_ADMIN=on`.

## Building the installers

Install Node 20+, then from the repository folder:

```bash
node scripts/dist.mjs                  # installers for this computer, into release/<version>/
node scripts/dist.mjs --linux-docker   # Linux installers from any computer with Docker
```

Each computer builds its own operating system's installers (the engine cannot be
cross-compiled). To build all of them at once, push a version tag and GitHub builds Windows,
both Macs and Linux, and leaves a draft release. The full procedure is in
[`docs/releasing.md`](docs/releasing.md).

---

## From source (developers, and the hall PC's existing setup)

The sections below are how this ran before the desktop app, and how the hall PC still runs
until it moves to the installer: its logon task points at these scripts, so they stay where
they are.

## Quick start — macOS and Linux

```bash
# 1. Install everything (Homebrew, portaudio, uv, and a starter .env)
bash deploy.sh

# 2. Put your keys in .env
#    Open .env in any text editor and fill in:
#      SARVAM_API_KEY=...
#      GEMINI_API_KEY=...

# 3. Start it
uv run python live_captions.py
```

Then open <http://localhost:8765/> in a browser **on the same machine**. Pick your source and
target languages, pick your microphone, and click ▶ Start.

> **macOS microphone permission.** The first time, macOS will not prompt you — the audio
> meter just sits at SILENT forever. Go to System Settings → Privacy & Security →
> Microphone and switch on your terminal app. Then quit the terminal and open it again.

`deploy.sh` also builds the operator page and the overlay. It needs
[Node.js](https://nodejs.org) for that — if Node is missing it says so, the server still
starts, and the operator page shows a placeholder until you build it.

If you would rather do it by hand instead of running `deploy.sh`:

```bash
uv sync
cp .env.template .env
# edit .env, paste your keys

# Build the web UI. Skip this and http://localhost:8765/ is a
# "UI not built yet" placeholder — web/dist/ is not in the repository.
cd web && pnpm install && pnpm build && cd ..

uv run python live_captions.py
```

> **If the operator page says "UI not built yet"**, that is this step. Run
> `cd web && pnpm install && pnpm build`. You need Node.js; `npm install -g pnpm` gets pnpm.
> Re-run it after any change under `web/src/`.

---

## Quick start — Windows

```powershell
# In PowerShell, from the folder you cloned into:
powershell -ExecutionPolicy Bypass -File deploy.ps1
```

Then put your keys in `.env`. `deploy.ps1` leaves the server running in its own window; stop it
with `stop-captions.bat`, and make the PC run the captions by itself:

```powershell
powershell -ExecutionPolicy Bypass -File register-startup-task.ps1 -StartNow
```

Setting up a whole hall PC step by step, with a check after each step? Follow
[`docs/setup.md`](docs/setup.md); what follows is the short form.

That registers two background jobs for the Windows user who runs katha: the **captions
server** and the **overlay gate**, the small program that starts the captions when the desk
presses vMix's overlay 2 button and stops them when it is turned off. Both start at logon with
no window, and start again if they stop.

The last step is vMix: add a browser input titled `Captions Overlay`, put it on overlay 2 and
save the preset. It is spelled out in [`docs/windows.md`](docs/windows.md#setting-up-vmix-once-per-vmix-preset).
After that a katha needs nobody at the PC: the desk presses overlay 2.

- **At the desk:** print [`docs/desk-checklist.md`](docs/desk-checklist.md) and keep it next to vMix.
- **Before the first katha:** do the dry run in `docs/windows.md`, on a day with no katha.
- **Without the logon tasks** you can still start the server by double-clicking
  **`start-captions.bat`**.

> **Be honest with yourself about what is proven here.** `deploy.ps1` broke in four separate
> places the first time it was ever run on a real Windows machine, and three of those four
> printed `OK` while failing. They are fixed, and the fixed version has been run from a clean
> checkout. The two logon tasks, their restart on failure and the overlay gate's recovery of a
> blank overlay were written and tested on a Mac against fakes, and **have not yet been run on
> Windows or against a real vMix**. The dry run in `docs/windows.md` is how that gets proven.
>
> Related: Windows Task Scheduler reports a task as **Running** even after the program inside
> it has died. Do not use that as your check that captions are alive. Look at the captions, and
> at the two log files in `logs\`.

`docs/windows.md` has the longer sequence and the full list of what has and has not been verified.

---

## Stopping it

**Use `stop-captions.bat` (Windows) or `./stop-captions.sh` (macOS/Linux).**

**And do not close the server's window.** During a live event the captions died twice in one
evening because a console window appeared, said nothing about what it was, and the person who
found it closed it — reasonably. On Windows, prefer `register-startup-task.ps1`, which runs the
server with no window at all: what does not exist cannot be closed by someone tidying up. A
server stopped with `stop-captions.bat` stays stopped; one that crashes is started again within
a minute.

A stray Ctrl+C is separately guarded:

- **A single Ctrl+C is refused** and logged, and the captions stay up. Proven with real
  signals on macOS and Linux; see the Windows caveat under Known problems.
- **Three presses within two seconds still exit**, so a developer at a terminal always has a
  way out. It just cannot happen by accident.
- Set `CAPTION_INTERRUPT_PRESSES=0` to refuse every interrupt — the right setting for a
  control-room machine.

⚠️ **Closing the console window still ends the server**, and always will. The operating system
does not let a program refuse that. While captions are live, treat that window as untouchable.

The stop scripts call `POST /api/shutdown`. Two things guard it, and both are needed:

- **Localhost only.** The server listens on every interface so vMix on another machine can
  reach the overlay. Ending the whole process is not something the network is offered.
- **A custom header**, `X-Captions-Control: shutdown`. Localhost alone is not a guard, because
  the operator's own browser is *also* 127.0.0.1 — any web page open on that machine could
  otherwise auto-submit a form to this URL and stop the captions, with no preflight and no
  visible sign. A cross-origin form cannot set a custom header. The stop scripts send it; you
  do not have to think about it.

The scripts report honestly: a refused or failed request prints **FAILED**, not "sent".

---

## Choosing your translator: Gemini or Mayura

**Sarvam does the listening** (unless you have switched on the experimental
[Gemini-only mode](#experimental-gemini-only-no-sarvam-key)). The choice here is only about who
turns the Gujarati into English.

| | Terminology correct | Speed | Needs |
|---|---|---|---|
| **Gemini, with the glossary** | **24 out of 24** | ~1.8s | A Gemini key, paid tier |
| Gemini, no glossary | about half | ~1.8s | A Gemini key, paid tier |
| Sarvam Mayura | 13 out of 24 | ~0.7s | Nothing extra |

Scored against a published English translation of the same text, so "correct" means a human
translator's rendering, not a nice-sounding guess.

Set it in `.env`:

```ini
CAPTION_TRANSLATOR=gemini    # the default
CAPTION_TRANSLATOR=sarvam    # use Mayura instead
```

> ⚠️ **A confusing name, and we would rather warn you than quietly rename it.** The value
> `sarvam` selects the **Mayura** translator. Sarvam also does the listening, in both
> settings — so the word means two different things here. Setting `CAPTION_TRANSLATOR=sarvam`
> does **not** change anything about the speech recognition. It only means "let Sarvam do the
> translating too, instead of Gemini".

**What the difference looks like in practice**, from six minutes of real katha audio replayed
through the tool:

| Sarvam Mayura | Gemini, briefed |
|---|---|
| "Maharaja Shikshapatri is written" | "Maharaj wrote the Shikshapatri" |
| "Write down all your **movements**" | "Write down all your news" |
| "then Start the details" | "he should begin the details" |

**Nothing ever returns an empty caption.** If Gemini times out, is blocked, or errors, Mayura
answers instead. If Mayura fails — or there is no Sarvam key, so no Mayura — the original
text goes up. A blank caption bar in a full
hall is the one outcome with no recovery, so the tool is built never to produce one — it will
show you a worse caption rather than none.

**Check which translator you are actually using.** Read the startup log. It names the
translator that is *really* in the path, not the one you asked for, and complains loudly if
they differ. This matters: an early version accepted `CAPTION_TRANSLATOR=gemeni` — one letter
wrong — and quietly used Mayura while the log said "Gemini". You would have paid for one and
received the other, and everything would have looked fine.

---

## The glossary — the single most important file

Read this section even if you skip everything else.

`glossary.json` is a short brief about what is being spoken, plus a list of terms and how you
want them rendered in English. It is what makes Gemini worth choosing. **Briefed, Gemini gets
24 out of 24 terms right. Asked cold, with no glossary, it makes the same mistakes as the
cheap translator** — it rendered "the recital of scripture" as "the story of God".

The model is not the margin. The briefing is the margin.

### What is in it

```json
{
  "brief": "A live Hindu devotional katha (scriptural discourse) given in Gujarati by a
            swami at a Swaminarayan mandir. The audience is a temple congregation.
            Register is reverent and plain — not academic, not casual.",
  "reference": "",
  "terms": {
    "કથા": "katha",
    "...": "..."
  }
}
```

- **`brief`** — a few sentences telling the model what kind of speech this is and who is
  listening. Change this first if you are running a different sort of event.
- **`terms`** — the words you want rendered a particular way. Proper nouns, scripture names,
  anything a general translator would turn into an English word and destroy.
- **`reference`** — optional; a published translation to match the register of.

### How to add terms

**Open `glossary.json` in any text editor and add lines to `terms`.** That is the whole
procedure. It is a plain JSON file, it is not compiled into anything, and you do not need to
touch the code. Restart the tool to pick up the changes.

To start an empty one, the whole schema is:

```json
{
  "brief": "",
  "reference": "",
  "terms": {}
}
```

> ⚠️ **Please check the terms that ship with this, and change the ones that are wrong.** The
> 24 terms in `glossary.json` were chosen by a software developer working from published
> translations. **No native Gujarati reader has ever reviewed them.** They are our best guess,
> offered because a wrong-but-consistent rendering is still better than the tool inventing a
> different one every line — not because they are authoritative. If you read Gujarati, you are
> better qualified to fix this file than anyone who has touched it so far.

---

## Getting the captions on screen

The tool serves a **transparent overlay** at:

```
http://<the machine's address>:8765/?overlay=1
```

Point any browser source at that URL and it will composite over your video with a transparent
background. The server listens on all network interfaces, so this works from another machine.

**Out of the box** that URL shows **two lines** that scroll up line by line, on a 25% dark
panel, with a small **"AI-generated subtitles"** label in the bottom-right corner. Add
`&ailabel=0` to hide the label. Any setting in the URL wins over the defaults. If an old
overlay URL carries `lines=1`, take it out, or you will get one line.

**Profiles — the short URL.** Rather than carry every setting in the URL, name a profile:

```
http://<the machine's address>:8765/?overlay=1&profile=hall
```

Two ship with the tool, in `profiles.builtin.json`: **`hall`** (two lines, 64px at weight 600,
the 25% panel, the AI label) and **`fullscreen`** (eight lines filling the frame, no panel).
Save your own, or change a built-in, from the operator page's settings; each is a file in
`data/profiles/` on the captions PC (not tracked, so an update does not overwrite it). A saved
profile with a built-in's name replaces it; deleting it brings the built-in back.

The point is that the look can now change without touching vMix: re-save the profile at the
desk and the overlay picks it up **the next time the page loads** (not while it is showing).
Settings in the URL still win over the profile, so `?overlay=1&profile=hall&fs=80` is the hall
look at 80px. A profile name that does not exist shows the default layout, never a blank
screen, and the server log and `/api/overlay-status` (`profile_warnings`) say which surface
asked for it.

**vMix** — add a **Web Browser** input with that URL, and place it on an overlay channel.
vMix keeps the URL saved in its preset, not one changed by hand later, so put the settings you
want in the URL itself and save the preset. The hall used `?overlay=1&lines=2&fs=64&fw=600&tbg=25&panel=1&ailabel=1`.
The **overlay gate** (`tools/vmix/overlay_gate.py`, installed by `register-startup-task.ps1`)
lets the desk's overlay 2 button start and stop the captions, and puts the page back when the
overlay is on but has not loaded (vMix was opened before the server, say). Its input title,
audio device name and the rest are in `overlay-gate.json` (copy `overlay-gate.example.json`;
any key left out keeps its default). Set `device_name` to the hall's input: left empty, the
gate starts on the server's default input. The step-by-step vMix setup, the settings and the gate's
log are in [`docs/windows.md`](docs/windows.md#setting-up-vmix-once-per-vmix-preset).

**OBS** — add a **Browser Source** with that URL, 1920×1080.

**ProPresenter** — add a **Web** prop pointing at that URL. There is also an optional
ProPresenter Messages path; start the tool with `--propresenter`.

**A plain screen** — just open the URL fullscreen in a browser.

**YouTube closed captions** — the tool can also push captions straight to YouTube as real
toggleable CC, with a stream key, entirely separately from any of the above. Each feed has its
own target language and timing offset. See the Outputs tab.

> ⚠️ **vMix's browser input is Chromium 51** — a 2016 browser, not the modern one you are
> reading this in. The overlay is deliberately written to stay inside what it supports. If you
> modify the overlay's CSS or JavaScript, test it in vMix and not only in Chrome.
>
> ⚠️ **vMix refuses any browser URL containing a comma.** If your overlay URL has settings in
> it, make sure none of them are comma-separated.

---

## What the operator sees

Open <http://localhost:8765/> without the `?overlay=1`.

- **Live** — start and stop, pick the microphone, watch the audio level, see captions as they
  go out, flip the language direction mid-session.
- **Transcript** — everything said so far, with a divider at each direction change.
- **Word rules** — a substitution list applied to every line, for fixing a mishearing the same way
  every time. Different from the glossary: rules are find-and-replace on the output, the
  glossary briefs the translator before it writes.
- **Outputs** — YouTube CC destinations.
- **Appearance** — caption size, position, how many lines, colours, timing, and caption profiles.
- **Preferences** — keys, services and every engine setting; in the app, also startup and updates.

**Three states, not two.** The operator page distinguishes *idle* (nothing running) from
*disconnected* (something broke). A stopped tool never looks like a broken one, and a browser
tab opened during an outage shows the fault rather than an innocent blank screen.

---

## Settings

In the app, all of these are in **Preferences**, with an explanation of each, and saved for you.
From the command line, `live-captions config set KEY VALUE`. A source checkout still reads
`.env`, and any real environment variable overrides what is saved (Preferences shows it locked).

| Setting | Default | What it does |
|---|---|---|
| `SARVAM_API_KEY` | — | Required unless `CAPTION_SPEECH=gemini`. Does the listening, and is what Mayura runs on. |
| `CAPTION_SPEECH` | `sarvam` | Who listens: `sarvam` or `gemini` (experimental, [untested live](#experimental-gemini-only-no-sarvam-key)). Anything else logs an ERROR and uses `sarvam`. |
| `GEMINI_LIVE_MODE` | `transcribe` | Only with `CAPTION_SPEECH=gemini`. `transcribe` (Gujarati, then the translator) or `translate` (English in one step). |
| `GEMINI_LIVE_MODEL` | `gemini-3.5-live-translate-preview` | Only with `CAPTION_SPEECH=gemini`. The Gemini Live model that listens. |
| `CAPTION_TRANSLATOR` | `gemini` | `gemini` or `sarvam` (= Mayura). See the warning above. |
| `GEMINI_API_KEY` | — | Required if you chose `gemini`, or `CAPTION_SPEECH=gemini`. |
| `GEMINI_MODEL` | `gemini-3.1-flash-lite` | `gemini-2.5-flash` no longer exists and returns 404. |
| `GEMINI_TIMEOUT_SEC` | `5.0` | Past this, Mayura answers instead. 2.5s was tried and cut healthy calls short. |
| `GEMINI_CONTEXT_LINES` | `3` | How many previous lines the translator sees, for pronouns and topic. |
| `CAPTION_GLOSSARY` | `glossary.json` | Where the glossary lives. |
| `CAPTION_INTERRUPT_PRESSES` | `3` | Ctrl+C presses within 2s needed to exit. `0` refuses every interrupt. |
| `DEFAULT_SOURCE_LANG` | `gu-IN` | So a fresh machine never starts on a guessed language. |
| `DEFAULT_TARGET_LANG` | `en-IN` | |
| `APP_NAME` / `ACCENT_COLOR` | — | Branding on the operator page. |
| `YOUTUBE_STREAM_KEY` | — | Only for the YouTube CC path. |
| `PP_HOST` / `PP_PORT` | `127.0.0.1:49566` | ProPresenter, only with `--propresenter`. |

> **Never commit your `.env`.** It is already in `.gitignore`. The same goes for any log file
> — a caption log is a complete transcript of what was said.

---

## Running the tests

```bash
uv run --extra dev pytest -q          # the Python suite, about 40 seconds
cd web && npx vitest run  # the operator page's tests, a few seconds
```

No network, no API key and no microphone are needed. A five-minute silence in the tests costs
about a second of real time, because the clock is faked.

If you change anything, run these. They exist because this tool ran in front of a congregation
and several of the faults they now catch were found the hard way.

---

## Known problems

Listed honestly. These are open at the time of writing and are **not** fixed.

- **Closing the server's console window still kills the captions**, and always will — the
  operating system does not let a program refuse that. This is what actually took the captions
  down during the live event, so run headless where you can.
- **On Windows, refusing Ctrl+C is not yet proven to save the captions.** The server itself now
  refuses it, and that is tested with real signals on macOS and Linux. But a Windows console
  control event goes to *every* process attached to the console, and if you start the tool
  through `start-captions.bat` there is a chain — batch file, then PowerShell, then Python.
  Python holding its ground does not stop `cmd.exe` asking "Terminate batch job (Y/N)?". Treat
  that console window as untouchable while captions are live, whatever the setting says.
- **vMix restores its stored overlay URL when it restarts**, silently reverting any settings
  you put in that URL — and re-saving from vMix overwrites your change. If your caption
  settings keep reverting after a vMix restart, this is why.
- **The two logon tasks have never been run on a Windows PC.** `register-startup-task.ps1`, the
  restart on failure, and the overlay gate's recovery of a blank overlay are tested on a Mac
  against fakes only. See the dry run in `docs/windows.md`.
- **A saved vMix preset is the only thing that keeps the overlay look across a vMix restart.**
  The overlay gate navigates an input that has not loaded at all, but it does not rewrite a
  URL that loads: set the URL in the input and save the preset once.
- **Nothing alerts anyone** when the captions go silent on air (a muted mixer send looks like
  a quiet speaker) or the hall screen is blank. The gate puts a blank overlay back, and logs
  it; a person still has to look.
- **Nobody who reads Gujarati has reviewed the glossary.** See the glossary section. This is
  the largest open risk in the whole project and it is not a software problem.

---

## Things that were tried and do not work

Recorded so nobody spends the days again.

- **Azure AI Speech for continuous Indic discourse** — 10–25 second delay before a final
  result. Unusable live.
- **Google `latest_long` for live streaming** — the same latency problem.
- **`websockets` version 14 or newer** — the first transcribe call hangs and the queue
  overflows. The pinned version is pinned for a reason.
- **Running the audio capture in Docker Desktop for Mac** — Docker cannot reach the host's
  audio devices.
- **Replacing the whole screen with each new caption** — readable in testing, unreadable in a
  hall. People need the previous line to still be there.
- **Trimming the front of the queue when it gets long** — puts a sentence on screen with its
  beginning missing, which reads as nonsense rather than as a delay.
- **Checking the overlay from a hidden browser tab** — a background tab reports sizes that are
  not what the visible one is doing. Verify on the actual screen.
- **`SetBrowserURL` to repoint a vMix browser input** — not a function in vMix 26.
- **Trusting `Register-ScheduledTask` because it printed no error** — see the Windows warning.
- **A console window as proof the server is up** — it is a thing that looks alive while
  nothing is happening.

---

## How it works, briefly

```
microphone (16 kHz mono)
        │
        ▼
live_captions.py ──► Sarvam streaming WebSocket ──► Gujarati text
        │
        ├─ gu → en with Gemini : Sarvam transcribes, Gemini translates (two hops)
        ├─ gu → en with Mayura : Sarvam transcribes and translates in one hop
        └─ other pairs         : Sarvam transcribes, Mayura translates
        │
        ▼
a small web server on port 8765
        ├── /              → the operator page
        ├── /?overlay=1    → the transparent overlay
        ├── /api/*         → devices, start, stop, direction, rules, outputs
        └── /ws            → captions and status pushed to every open page
```

Choosing Gemini changes the shape of the pipeline, not just which call is made: an outside
translator needs the Gujarati text to work from, so the tool stops using Sarvam's
translate-as-you-transcribe shortcut and records the source as well.

`live_captions.py` is one large file. It holds the web server, the Sarvam client, the
translator ladder, the sentence assembly and the output fan-out. Splitting it up would be a
good idea and has deliberately not been done here, so that what you receive is the code that
ran a real event rather than a rewrite of it.

---

## Changing it

[`docs/how-it-works.md`](docs/how-it-works.md) is the deep end: the architecture, the decisions
that are load-bearing, how a caption is assembled and put on screen, and the faults that have
already been paid for once. Read it before changing anything in `live_captions.py` or
`web/src/`.

[`AGENTS.md`](AGENTS.md) is the short version of all of it, written for a coding agent working
in this repository — and it is a decent orientation for a person too.

[`CONTEXT.md`](CONTEXT.md) is the vocabulary — what a *caption*, a *line*, a *final*, the
*overlay* and *on air* each mean here. The words are used precisely and it is worth five
minutes.

`docs/adr/` holds two decisions written down at the time, including why devotional vocabulary
is transliterated rather than translated.

---

## Licence

Apache 2.0. See [LICENSE](LICENSE).
