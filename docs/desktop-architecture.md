# Desktop application: architecture and contracts

From 1.0.0 Live Captions ships as an installable desktop application for Windows, macOS and
Linux, with tagged releases. The same build also runs **CLI-only** (headless) on a machine with
no screen. This file is the contract between the three parts. Change it before you change any
interface it describes.

```
┌──────────────── Desktop shell (desktop/, Electron) ────────────────┐
│  main process: tray, single instance, window, autostart, updater   │
│  supervises ──► engine sidecar        preload ──► window.desktop   │
│  BrowserWindow loads http://127.0.0.1:<port>/  (the operator UI)   │
└────────────────────────────────────────────────────────────────────┘
            │ spawn / attach                       ▲ HTTP + /ws
            ▼                                      │
┌──────── Engine (live_captions.py + app_config.py, PyInstaller) ────┐
│  aiohttp server :8765 — operator UI, overlay (?overlay=1), /api/*   │
│  Sarvam / Gemini Live speech, the ladder, assembly, fan-out         │
│  CLI: serve | config | doctor | devices | migrate | version         │
└─────────────────────────────────────────────────────────────────────┘
            ▲
   vMix browser input (Chromium 51) → http://127.0.0.1:8765/?overlay=1  ← URL frozen, ADR 0002
```

## Why these choices

- **Electron, not Tauri.** Tauri renders in the OS webview: WebView2, WKWebView, WebKitGTK —
  three engines. This project has already paid for "works in one browser, not the other"
  (Chromium 51). Electron is one Chromium everywhere, so the operator UI is tested once.
- **Python engine as a sidecar binary, not rewritten.** `live_captions.py` is what ran for 28
  hours in front of a congregation. It is packaged, not ported.
- **The engine keeps serving HTTP on 8765.** vMix composites the overlay from that URL. The
  desktop window is one more surface onto the same server, never a replacement for it.
- **Closing the window never stops captions.** A console window someone closed was an outage
  (see *Things that have been tried*). Close → hide to tray. Quit while capturing → explicit
  confirmation naming what stops.

## Engine

### Directories

| | Frozen (installed) | From source, no override |
|---|---|---|
| **resources** (read-only: `web/dist`, `profiles.builtin.json`, `rules.starter.json`, default `glossary.json`, `overlay-gate.example.json`) | `sys._MEIPASS` | repo root |
| **data** (writable: `config.json`, `secrets.json` fallback, `rules.json`, `outputs.json`, `profiles/`, `results/`, `uploads/`, `glossary.json`) | `platformdirs.user_data_dir("Live Captions", appauthor=False)` | repo root (back-compat for existing installs and tests) |
| **logs** | `platformdirs.user_log_dir(...)` | `logs/` as today |

Overrides, highest first: `--data-dir`, `LIVE_CAPTIONS_DATA_DIR`. An overridden data dir takes
its logs with it (`<data>/logs`), so a scratch run never writes a real install's log;
`--log-dir` / `LIVE_CAPTIONS_LOG_DIR` still beat all of these. Saved profiles are `profiles/`
in the data dir, except in a source checkout with no override, where they stay at
`data/profiles/` as today. On first run the data dir is seeded from resources, never
overwritten after: `glossary.json` by `app_config.seed_data_dir()`, `rules.json` from
`rules.starter.json` by `RulesRegistry` on its first load (as today). A relative
`CAPTION_GLOSSARY` is read from the data dir, never the current directory.

### Configuration

Every setting `.env.template` documents, plus every other env var the engine reads, is
described once in `app_config.py` (`SETTINGS`: key, group, label, help, type, default,
choices/min/max/unit, `secret`, `advanced`, `applies`).

Precedence, highest first:
1. **process environment**: shown in the UI as *locked by environment*, read-only there.
2. **config store**: `config.json` in the data dir; secrets in the OS keychain via `keyring`
   (service `live-captions`), or `secrets.json` (mode 0600) when no keychain backend works.
3. **default**.

`app_config.apply_to_environ()` runs **before** the engine's module-level constants are read,
and writes each **saved** value the environment does not override into `os.environ`. That is
the whole mechanism. Defaults are not written: the engine's own fallbacks stay in charge of
them, so a default in `SETTINGS` cannot change behaviour (a test holds the two equal anyway).
An **empty** environment variable counts as unset, so `.env.template`'s bare
`SARVAM_API_KEY=` cannot hide a key saved in the app. The ~50 module
constants stay as they are. A change applies when the engine restarts (`applies: "restart"`),
or for the few the engine reads per session, at the next Start (`applies: "session"`).
`load_dotenv()` still runs for source checkouts and does not override real env vars, so a
developer's `.env` keeps working and shows as *environment* in the UI.

Removed in 1.0: the Reprocess/VOD tool (`GCP_PROJECT`, `GCS_BUCKET`, `/api/vod-jobs*`,
`tools/reprocess_vod.py`, `tools/vod_pipeline.py`, the `vod` extra).

### HTTP API (added)

All JSON. **Writes are refused (403) unless the request comes from loopback** and its `Host`
header names loopback (`127.0.0.1`, `localhost`, `::1`: stops DNS rebinding), or
`ALLOW_REMOTE_ADMIN=on`. This guard covers every route below that writes, and
`/api/shutdown`. A write with a body must be `Content-Type: application/json` (else 415),
which a cross-site form cannot send. Reads never return a secret's value.

`GET /api/app`
```json
{ "version": "1.0.0", "commit": "abc1234", "mode": "desktop" | "cli",
  "data_dir": "...", "log_path": "...", "config_path": "...",
  "first_run": true, "capturing": false, "restart_pending": false,
  "keyring_backend": "macOS Keychain" | "file", "port": 8765,
  "name": "live-captions", "pid": 1234,
  "glossary": { "path": "...", "loaded": true, "terms": 142, "has_brief": true, "error": null } }
```
`name` lets the shell tell one of our engines from something else holding the port.
`glossary` is what the translator will be briefed with at the next Start: `loaded: false` with a
plain-English `error` when the file is missing, unreadable or not JSON; `loaded: true` with an
`error` when it parses but has no usable terms.
`first_run` is true until onboarding completes, **except** on an install that already has a
Sarvam or Gemini key from any source (the mandir PC's `.env`), which never sees onboarding.
`keyring_backend` is `"Windows Credential Manager"`, `"macOS Keychain"`, `"Secret Service"`, …
or `"file"`; a backend counts only if a write-read-delete probe succeeds.

`GET /api/settings`
```json
{ "groups": [{ "id": "services", "title": "Services & keys", "description": "..." }],
  "settings": [{
    "key": "GEMINI_API_KEY", "group": "services", "label": "Gemini API key",
    "help": "Plain-English, from .env.template.", "type": "secret",
    "value": null, "is_set": true, "default": null,
    "source": "default" | "config" | "environment",
    "advanced": false, "applies": "restart" | "session",
    "choices": [{ "value": "gemini", "label": "Gemini (briefed)" }],
    "min": null, "max": null, "step": null, "unit": null,
    "min_exclusive": false, "secret": true,
    "visible_when": { "key": "CAPTION_SPEECH", "equals": "gemini" } }],
  "restart_pending": false }
```
`type` ∈ `secret | string | bool | int | float | enum | path | color`. `min_exclusive: true`
means the value must be strictly greater than `min` (e.g. the keep-alive interval, `0 < x <= 30`).
`visible_when` is null when the setting always applies, otherwise always exactly
`{ "key": ..., "equals": <scalar> }`. No other shape is emitted.

`PUT /api/settings` with body `{ "values": { "KEY": <value> | null } }` (null = reset to default).
All values are validated first; if any fail, **nothing is written** →
`400 { "errors": { "KEY": "message" } }`. On success it returns the `GET` body, with
`restart_pending` true when a changed key has `applies: "restart"`. A non-null value for a key
whose `source` is `environment` is refused with an error (saving it would have no effect).
A value the engine would ignore or fall back from is refused, not saved. A message never repeats
the value it refused.

`POST /api/settings/test` with body `{ "service": "sarvam" | "gemini", "key": "<optional, else stored>" }`
→ `{ "ok": bool, "message": "plain English", "latency_ms": 123 }`. One cheap authenticated
request, 8 s timeout, key in a header, scrubbed from any message. Never logs the key.
Gemini: `GET /v1beta/models?pageSize=1`. Sarvam: `GET /text-to-speech/pronunciation-dictionary`
(lists the account's dictionaries; authenticated, bills nothing, needs no id).

`POST /api/settings/import` with body `{ "path": "<folder of an existing install, or a .env file>" }`
→ `{ "imported": ["SARVAM_API_KEY", ...], "copied": ["rules.json", "profiles/hall.json"],
"skipped": ["GCS_BUCKET (the Reprocess/VOD tool was removed in 1.0)", ...], "restart_pending": true }`.
`skipped` entries are `"NAME (reason)"` strings, never containing a value. Settings come from
the folder's `.env` (and a `config.json`, for another data folder); one already saved here or
set by the environment is skipped. Copies `rules.json`, `outputs.json`, `glossary.json`,
`overlay-gate.json`, `data/profiles/*` and `profiles/*` only when absent in the data dir **or
still exactly as this install's first run seeded it** (glossary identical to the shipped one,
rules identical to the starter, outputs with no stream key), because the app seeds those
before anyone imports. Errors: `400 { "error": "..." }`.

`POST /api/app/onboarding-complete` → `{ "ok": true }` (clears `first_run`).

`POST /api/shutdown` already exists: the desktop shell's *Quit and stop captions*. Header
`X-Captions-Control: shutdown` unchanged. On the way out every open `/ws` (the operator page,
vMix's overlay) is closed with 1001 Going Away, waiting at most 1 s per socket, and aiohttp's
cleanup is capped at 3 s, so a stop with surfaces connected exits in well under a second
(measured 0.44 s with two sockets open) instead of waiting up to 60 s.

### CLI

One binary, `live-captions` (`live-captions.exe`). From source: `uv run live_captions.py ...`.

```
live-captions                       same as `serve` (old flags --port/--propresenter/--log-dir still work)
live-captions serve [--port N|auto] [--data-dir D] [--log-dir L] [--propresenter] [--supervised]
live-captions config list | get KEY | set KEY VALUE | unset KEY | path
live-captions config set GEMINI_API_KEY -      reads the secret from stdin (never on the command line)
live-captions migrate --from <folder|.env>
live-captions doctor [--port N] [--online]   checks keys, devices, port (naming its holder), glossary, data dir, UI build; exit 1 on any failure
live-captions devices
live-captions overlay-gate [--captions-port N] [args]   the vMix overlay gate (tools/vmix/overlay_gate.py)
live-captions version
```

Every subcommand but `overlay-gate` and `version` takes `--data-dir`. `config set` refuses a
secret given on the command line (exit 2): only `-` (stdin, or a no-echo prompt at a terminal).
`doctor` checks key **presence** unless `--online`, and says so on the line; a missing key the
speech service needs is a failure, a missing Gemini key only a warning (the ladder still
captions). `overlay-gate` passes `--settings <data>/overlay-gate.json --log-dir <logs>` unless
given; from a checkout those are the paths it always used.

**`overlay-gate --captions-port N`** tells the gate which port the engine actually listens on,
so it follows the engine when the engine is not on 8765. Without it, the gate talks to whatever
holds 8765 and could navigate the vMix input to a page that is not the captions.
- **What moves.** `captions_server` and `overlay_url` move to N only when they are the default
  server: `http://127.0.0.1:8765` or `http://localhost:8765`, with the port written out. Only
  the port changes. The host is kept as written, and the path and query are kept byte for byte,
  so a comma stays a comma until the navigate encodes it as `%2C`, and an existing `%2C` is kept.
- **What stays.** A hall's own host or port (a LAN address, another port, `https`) is left alone,
  and the log carries a WARNING naming it. When N is not 8765, the move itself is also logged as
  a WARNING, with both URLs before and after.
- **Every start logs the target.** At start the gate logs which URL it will navigate vMix to. It
  also logs that `BrowserNavigate` changes only the live page, not the saved vMix preset. After a
  vMix restart, the input loads the preset's 8765 URL again (ADR 0002).
- **Changing ports.** The shell restarts the gate with the new `--captions-port` whenever the
  engine's port changes, including back to 8765, or passes 8765 or nothing.
  - The restarted gate keeps no state. It sees that no overlay surface reports to the engine it
    now talks to, and navigates vMix after the 15 s navigate grace, but only while overlay 2 is ON.
  - So a port change made while the button is OFF shows up to 15 s of blank overlay at the
    next press.

**Exit codes.** `0` clean stop, `1` a failure (doctor: any FAIL line), `2` bad usage,
**`3` port in use**: the shell tells that case apart without parsing text.

**Port in use.** `serve` checks before binding and never dies with a raw `OSError`. It prints
to stderr, and logs, a plain message: who holds the port, then the exact command to use instead,
with the first free port above it, then what that costs. For example:

```
Port 8765 is already in use, so the captions server cannot start.
Port 8765 is held by pid 81803, python3 -m http.server 8765, started Sun Dec 6 07:58:57 2026.
To start on another port instead:  live-captions serve --port 8766
Note: vMix's overlay input points at http://127.0.0.1:8765/?overlay=1. On port 8766 the hall
screen shows nothing until that URL is changed to match.
```

The holder is identified in this order:
1. **One of ours.** `GET /api/app` answers with `name: "live-captions"`, and the message says
   "Live Captions is already running" with its version and pid.
2. **An older Live Captions.** There is no `/api/app`, but `GET /api/config` returns JSON with
   `appName` and `sarvamLangs`, and the message names it as an older install.
3. **The OS tools**, each with a 3 s timeout and `LC_ALL=C`:
   - macOS and Linux: `lsof -nP -iTCP:<port> -sTCP:LISTEN`, then `ps` for the command line and
     start time. On Linux, `ss -ltnp` is the fallback.
   - Windows: PowerShell `Get-NetTCPConnection` + `Win32_Process`, falling back to
     `netstat -ano` + `tasklist`.
4. If none of these can tell, it says "could not tell which program", rather than guessing.

The command shown is `live-captions` in a packaged build and `uv run live_captions.py` from source.
A port counts as free only if it binds on both `0.0.0.0` and `127.0.0.1`. macOS allows a
wildcard bind over a process that holds only `127.0.0.1:<port>`. Without the second check, a
second server would start, and vMix's `127.0.0.1` overlay URL would still reach the old one.
TIME_WAIT leftovers do not count as taken.

**`--port auto`** tries 8765, then the next free port up to 100 above it. If it had to move,
it prints and logs a `!`-bordered block. The block says which port it chose, the operator and
overlay URLs on that port, and that the hall screen shows nothing until the URL in vMix's
browser input is changed. If no port is free, it exits 3.

`--supervised` (used by the desktop shell): once listening, print exactly one line to stdout,
`{"event":"ready","port":8765,"pid":1234,"version":"1.0.0"}`, and sets `mode` to `"desktop"`.
It ignores `SIGHUP` on POSIX. The engine does **not** exit
when its parent dies. Captions outlive a crashed window.

## Desktop shell (`desktop/`)

- **Single instance.** A second launch focuses the first window.
- **Attach before spawn.** Probe `GET http://127.0.0.1:<preferred>/api/app` (the `port` pref,
  8765 unless changed). If one of our 1.0+ engines answers (`name: "live-captions"`, or the first
  1.0 shape with `version` and `mode`), attach. Next, if the engine last ran on a fallback port
  (remembered in the prefs store) and one of ours still answers there, attach to that one rather
  than start a second. If the preferred port is free, spawn the sidecar with
  `serve --port <preferred> --supervised` and wait for the ready line (30 s timeout, then show the
  last 50 log lines). A pre-1.0 engine is not attached to: its UI and API are not the ones this
  shell drives.
- **A port conflict never blocks the app.** If the preferred port is held by anything that is
  not one of our engines, the engine is spawned on the first free port above it (up to 100 above,
  never 8765 itself as somebody else's fallback) and the app opens as usual: setup, Live, the lot.
  Free means it binds on 127.0.0.1 **and** 0.0.0.0: macOS lets a wildcard bind sit over a process
  holding only `127.0.0.1:<port>`, and vMix's 127.0.0.1 URL would then keep reaching the old
  holder. If the engine exits `3` (port in use) while starting, the port was taken between the
  check and its bind, and the next is tried (5 attempts). The ready line's `port` is trusted as
  where it listens; the window loads from it. (The shell chooses the port itself rather than
  passing `--port auto`, because `--port auto` starts from 8765 and the preferred port can be
  another.) Only "no free port in 100" is a failure screen.
- **Telling the operator, without blocking.** When the engine runs off the preferred port:
  one system notification per fallback ("Port 8765 was busy, so Live Captions is running on 8766.
  Update the vMix overlay URL or move back to 8765."), the tray line "⚠ Running on port 8766
  (not 8765)" with the tooltip saying the same, and the UI's banner fed by `getPortStatus` /
  `onPortStatus` (below). Launched hidden at login, the same: the window stays hidden and the
  notification and tray say it.
- **Watching the preferred port.** Every 5 s while running elsewhere. When it frees and
  captions are known to be off, the shell moves back by itself (restarts the engine, which starts
  from the preferred port again; the window reloads at the new origin and the vMix overlay
  reconnects by itself) and notifies. While capturing, or when it cannot tell, it never moves:
  the status says the port is free and the UI offers "Move back" with a confirm. At most one
  automatic move per 30 s, so a port that flaps cannot bounce the engine.
- **Who holds the preferred port** is detail behind the banner's "Details", not a gate. Found in
  the main process, never throwing (3 s per command): macOS/Linux
  `lsof -nP -iTCP:<port> -sTCP:LISTEN -Fpcn`, then `ps -o uid=,lstart=,command= -p <pid>` (Linux
  falls back to `ss -ltnpH` and `/proc/<pid>/cmdline`); Windows one PowerShell run
  (`Get-NetTCPConnection -State Listen` → `Win32_Process` name, command line, creation date,
  owner), falling back to `netstat -ano` + `tasklist /FO CSV`. Looked up again every 5 s on
  macOS/Linux and every 30 s on Windows (PowerShell is slow), and at once on any change.
  Classified: an **older Live Captions** (no `/api/app`, but `GET /api/config` has `appName` and
  `sarvamLangs`: the from-source setup, deploy.ps1 and its logon task) sets `legacy`; anything
  else is named ("Python (http.server)"). Unidentified → `reason`, said honestly ("on Windows
  this can need administrator rights"). Parsers and wording are unit-tested (`desktop/test/`).
- **"Stop it and use 8765"** (`stopPortHolder`): only for an identified holder running as this
  user and not this app (`canStop`). The UI confirms first, naming the program and PID; the shell
  re-identifies the holder and stops exactly that PID (it refuses if the program on the port
  changed), SIGTERM (Windows `taskkill /PID`), 3 s, then forced (SIGKILL / `taskkill /F`), and
  says so in the log. Failures come back as plain reasons (access denied).
- **Engine supervision.** An unexpected exit restarts the engine with backoff (1, 2, 5, 10, 30 s)
  and tells the operator. `restartEngine()` refuses while capturing unless `force`.
- **Window close hides to tray.** Tray menu: status line (Capturing · Idle · Engine down),
  Open, Copy overlay URL, Start/Stop captions, Preferences…, Check for updates, Quit.
  Quit while capturing → confirm dialog: "Captions are on. Quitting stops them in the hall."
- **Launch at login** and **start hidden** (desktop prefs), on by default on Windows, the hall OS.
- **Updates.** electron-updater against GitHub Releases. Checked at launch and every 6 h.
  **Never installed while capturing**: offered, then installed on next quit or idle restart.
- **Desktop prefs** live in the shell (`electron-store`), not the engine:
  `launchAtLogin, startHidden, runOverlayGate, updateChannel ("stable"|"beta"), autoCheckUpdates, port`.

### Desktop shell: decisions made while building it

These refine the list above; where they differ from it, this is what the code does.

- **The shell's own folder is not the engine's.** Electron's default `userData` for
  "Live Captions" on macOS is `~/Library/Application Support/Live Captions`, the engine's data
  dir, and electron-store's default file name is `config.json`, the engine's settings file.
  The shell moves `userData` to `<appData>/Live Captions Desktop` and names its store
  `desktop-prefs.json`. The single-instance lock lives there too.
- **Only the installed app uses that folder.** Installed means `/Applications` or
  `~/Applications` (macOS), `%LOCALAPPDATA%\Programs` or Program Files (Windows), an AppImage,
  `/opt` or `/usr` (Linux). Any other copy (a build in `desktop/release/`, a download folder,
  `electron .`) uses `<appData>/Live Captions Desktop (other copy)`, so trying a build never
  rewrites the hall machine's prefs or shares its lock. Such a copy also never stops, at Quit, an
  engine it did not start (most likely the installed app's): it leaves it running. The engine's
  own data and log folders are still shared unless `LIVE_CAPTIONS_DATA_DIR` /
  `LIVE_CAPTIONS_LOG_DIR` are set.
- **Engine output goes to a file, not a pipe.** The sidecar is spawned detached (on Windows that
  also means `DETACHED_PROCESS`: no console exists to flash or to be closed) with stdout/stderr
  on `<log dir>/engine-console.log`. A pipe would break when the shell dies, and the engine's
  next print would raise `BrokenPipeError`. The ready line is read from that file; a GET
  `/api/app` (or `/api/config`, for an engine older than `/api/app`) is accepted as ready too.
- **Quit stops the engine whether the shell spawned it or attached to it** (via
  `POST /api/shutdown` with `X-Captions-Control: shutdown`, then a kill after 10 s if it was ours).
  The window is moved off the UI first so its `/ws` is not one more thing the engine waits on.
  A shell crash, or an OS logoff/shutdown, leaves the engine alone.
- **Capturing unknown counts as capturing** for every guard: Quit asks, `restartEngine()` and
  `installUpdate()` refuse.
- **Updates are not even downloaded while capturing** (the hall PC is usually pushing the stream
  too); the download starts when captions stop. `autoInstallOnAppQuit` is off: the engine runs
  out of the install folder and must be stopped before an installer runs, which only the shell's
  quit path does. An update installs at a deliberate Quit, or from "Restart to update" (tray) /
  `installUpdate()`, never by itself.
- **Tray "Start captions…" opens the window**: the device and profile are chosen there.
  "Stop captions…" confirms, then `POST /api/stop`. "Preferences…" loads `/?view=settings`
  (pending the UI's route).
- **The preload marks `<html data-desktop="darwin|win32|linux">`** before the page's scripts
  run, so the UI can lay out around the traffic lights / window controls (40 px strip) in CSS.
- **Overlay gate** (only while the `runOverlayGate` pref is on): supervised with the same
  backoff; its pid is written to `<userData>/overlay-gate.pid` so a shell that crashed stops the
  orphan before starting another (two gates would both follow the desk's button). It is started
  at the engine's first ready, always with `--captions-port <the port the engine listens on>`
  (the ready line's; 8765 is a no-op), and on every engine port change (fallback, move back,
  `setPort`, `reclaimPreferredPort`, `stopPortHolder`) it is stopped and started again with the
  new port, the new one only after the old one has exited. It keeps no state across a restart
  (see "CLI"). The logic is `desktop/src/main/overlaygate.ts`, unit-tested with a fake spawner.
- **Dev and test switches** (not for the hall): `LIVE_CAPTIONS_USER_DATA` names the shell's
  prefs and single-instance-lock folder outright; with it set, `LIVE_CAPTIONS_TEST_CONFIRM=accept|reject`
  answers every native confirmation (Quit while capturing, Stop captions, tray Move back) without
  showing it and logs its wording (ignored without `LIVE_CAPTIONS_USER_DATA`, so an installed app
  never skips one). `LIVE_CAPTIONS_PORT` overrides the port pref,
  `LIVE_CAPTIONS_ENGINE` runs a given engine binary instead of `uv run`, `LIVE_CAPTIONS_NO_UPDATES`
  turns the updater off, `--selftest` loads everything, prints one JSON line and exits
  (release CI runs it on every packaged app).

### `window.desktop` (preload bridge, contextIsolation on)

Absent in a plain browser. The UI must work without it (CLI mode, LAN browser).
```ts
interface DesktopBridge {
  isDesktop: true;
  platform: "win32" | "darwin" | "linux";
  version: string;
  getPrefs(): Promise<DesktopPrefs>;
  setPrefs(p: Partial<DesktopPrefs>): Promise<DesktopPrefs>;
  restartEngine(opts?: { force?: boolean }): Promise<{ ok: boolean; reason?: string }>;
  openPath(which: "data" | "logs" | "config"): Promise<void>;
  revealLogs(): Promise<void>;
  copyText(text: string): Promise<void>;
  checkForUpdates(): Promise<UpdateStatus>;
  installUpdate(): Promise<{ ok: boolean; reason?: string }>;
  onUpdateStatus(cb: (s: UpdateStatus) => void): () => void;
  onEngineStatus(cb: (s: EngineStatus) => void): () => void;
  setTitleBarTheme(theme: "dark" | "light" | "system"): Promise<void>;
  getPortStatus(): Promise<PortStatus>;
  onPortStatus(cb: (s: PortStatus) => void): () => void;
  setPort(port: number): Promise<{ ok: boolean; reason?: string }>;
  reclaimPreferredPort(): Promise<{ ok: boolean; reason?: string }>;
  stopPortHolder(): Promise<{ ok: boolean; reason?: string }>;
  uiState: Record<string, string>;                       // snapshot taken when the page loaded
  setUiState(key: string, value: string | null): void;   // fire-and-forget; null deletes
}
type PortStatus = {
  preferred: number;          // the port pref, 8765 unless changed: where vMix looks
  actual: number;             // where the engine runs now
  preferredBusy: boolean;     // preferred is held by something else right now
  holder: { pid: number; name: string; process?: string; commandLine?: string;
            startedAt?: string /* ISO */; ownedByUser?: boolean } | null;
  legacy?: boolean;           // the holder is an older (from-source) Live Captions
  canStop?: boolean;          // holder identified, runs as this user, not this app
  reason?: string;            // plain words when busy and unidentified
};
type UpdateStatus = { state: "idle"|"checking"|"available"|"downloading"|"ready"|"none"|"error";
                      version?: string; progress?: number; message?: string };
type EngineStatus = { state: "starting"|"running"|"restarting"|"down"|"attached"; message?: string };
```

**The port calls** (added with the port fallback; "Attach before spawn" above):
- `getPortStatus()` answers once the preferred port has been looked at (never a guess).
  `onPortStatus(cb)` pushes on every change: fallback, preferred freed, preferred taken again,
  holder changed, moved back. The status is also re-sent when the page finishes loading.
- `reclaimPreferredPort()` restarts the engine on the preferred port; refused, with a reason
  naming the holder, while it is still held. The UI confirms first when capturing; the shell
  goes ahead when called.
- `stopPortHolder()`: only when `canStop`; the UI has already confirmed, naming the program and
  PID. See "Stop it and use 8765" above.
- `setPort(port)` saves the port pref and restarts the engine there; refused (nothing saved)
  when that port is held by something other than one of our engines. Setting it to the port the
  engine already runs on just saves it.
- After any move the window goes to the splash, then reloads at the new origin when the engine is
  ready. Every call resolves as soon as the move has started.

**`uiState` / `setUiState`** (added with the port fallback): localStorage belongs to an origin,
and the origin is the port, so after a fallback to 8766 the page would start without the
operator's input device, language pair and layout, and Start would capture from the system
default microphone. The shell keeps these instead, in `<userData>/ui-state.json`. The preload
reads the file synchronously (`ipcRenderer.sendSync`, engine page only) when the page loads, because
the page's stores read at module load; `uiState` is that snapshot. `setUiState` is a one-way
IPC; the shell writes the whole file atomically (temp file, then rename), `null` deletes the
key, values are opaque strings and never logged, and a write that would take the file over
256 KB is refused with a log line (nothing written). A damaged file is renamed `.bad` and the
store starts empty. The page prefers `uiState` on read and copies across, on first read, a value
only its own origin has, so an existing install's choices carry over the first time
(web/src/env.ts). vMix's browser has no `window.desktop` and is unaffected.

**`setTitleBarTheme`** (added while building the shell): the UI calls it with its theme choice at
load and whenever the operator changes it; `"system"` follows the OS. The shell sets
`nativeTheme.themeSource` to it and re-colours the window from `nativeTheme`: the background
(#141418 dark, #f7f6f8 light, the UI's `--bg`) and, on Windows and Linux, the title-bar overlay's
symbols (light on dark, dark on light; the overlay itself stays transparent over the UI's header).
The choice is remembered, so the next launch's splash and chrome start in it. One side effect,
intended: `prefers-color-scheme` in the page then reports the chosen theme too. Without the call
the shell follows the OS theme, which matches the UI's default.

## Release

- One version, in `pyproject.toml`, `version.py`, `desktop/package.json` and `web/package.json`
  (and the project entry in `uv.lock`), kept in step by `scripts/bump-version.mjs <x.y.z>`.
  `scripts/check-version.mjs` fails CI when they disagree, and the release when the tag `vX.Y.Z`
  does not equal them.
- `.github/workflows/ci.yml`: both suites + web build + desktop typecheck/lint/bundle + a Linux
  engine build and smoke test, on every push/PR.
- `.github/workflows/release.yml` on tag `v*`: matrix windows-latest, macos-15 (arm64),
  macos-15-intel (x64; macos-13 was retired in December 2025), ubuntu-22.04 → PyInstaller engine
  (smoke-tested) → electron-builder (packaged app self-tested) →
  GitHub Release (draft) with: NSIS `.exe` (Windows), `.dmg` + `.zip` (macOS), `.AppImage` + `.deb`
  (Linux), and CLI-only archives `live-captions-cli-<ver>-<os>-<arch>.(zip|tar.gz)`, the
  updater metadata (`latest.yml`, a `latest-mac.yml` merged from both mac builds,
  `latest-linux.yml`) and `SHA256SUMS`. Runbook: `docs/releasing.md`.
- **One build command**, `node scripts/dist.mjs`, builds everything for the machine it runs on
  (web → engine → sanitized smoke test → electron-builder → self-test → CLI archive) into
  `release/<version>/`; `--linux-docker` builds the Linux packages from any machine with Docker.
  Only Node 20+ is a prerequisite (pnpm via corepack; uv fetched into `.tools/`, checksum-verified;
  uv-managed Python 3.12). PyInstaller cannot cross-compile: the release workflow (tag, or
  manual `workflow_dispatch` that uploads artifacts without a tag) is how every OS is built at once.
- **Self-contained for users**: no Python, PortAudio or other install, on any OS. PortAudio is
  bundled on Linux too, with `libasound` and ALSA's config (runtime hook
  `packaging/rthook_portaudio_linux.py`; the config is used only where the system has none), so the
  deb depends on nothing for the engine. The smoke test runs the engine with no inherited
  environment and no Python or uv on `PATH`; `--linux-docker` also runs it on a bare `ubuntu:22.04`.
- Code signing and notarization are wired to secrets and **skipped with a warning when absent**.
  An unsigned Windows build triggers SmartScreen; an unsigned mac build needs right-click → Open.

## Not changed

- The overlay, its URL vocabulary (ADR 0002), its Chromium 51 build target.
- The ladder: no rung returns nothing.
- The glossary reaching the model on every line.
- The legacy Windows scripts (`deploy.ps1`, `register-startup-task.ps1`, `*.bat`) stay where
  they are until the mandir PC has moved to the installer: its logon task points at them.
