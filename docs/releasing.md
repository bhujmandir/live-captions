# Releasing Live Captions

A release is a tag. The tag builds every platform in GitHub Actions and leaves a **draft**
GitHub Release. Nothing reaches a hall PC until a person publishes that draft, so the dangerous
step is the last one, and it is a button you press on purpose.

The contract this implements is [`desktop-architecture.md`](desktop-architecture.md) (*Release*).

---

## Building

**To build: install Node 20+, run `node scripts/dist.mjs`.** From the repo root, on Windows,
macOS or Linux. Nothing else needs installing first:

- pnpm comes through corepack, which ships with Node (or `npx` where a newer Node dropped corepack).
- uv, if it is not installed, is fetched into the repo-local, gitignored `.tools/`: the official
  standalone release for this OS and architecture, checked against SHA-256 sums pinned in
  `scripts/lib/tools.mjs`. It asks first; `--yes` skips the question.
- uv fetches its own Python (pinned to 3.12) into `.tools/python` and builds in its own
  environment (`.tools/build-venv-<os>-<arch>`). The system Python is never used, and your
  `.venv` is left exactly as it was.

It checks all of that first and lists everything missing, with how to get it, before building
anything. Then: web bundle, engine (PyInstaller), the engine's smoke test, the desktop app
(electron-builder), the packaged app's `--selftest`, the CLI archive. Everything lands in
`release/<version>/` with a `SHA256SUMS`, and it prints the absolute path and SHA-256 of each
installer. The last lines list what the build did **not** do (unsigned, a self-test it could not run).

```sh
node scripts/dist.mjs                    # this machine's OS and arch
node scripts/dist.mjs --yes              # same, fetch uv without asking
node scripts/dist.mjs --linux-docker     # Linux AppImage + deb + CLI tarball, from any machine with Docker
node scripts/dist.mjs --linux-docker --arch x64   # the other Linux arch (emulated: slow)
```

On Linux, building natively also needs `libportaudio2` (which brings `libasound2-data`) and
`binutils`; `--linux-docker` has them. They are bundled *into* the engine, so users don't need them.

### Why each OS builds its own installers

**PyInstaller cannot cross-compile.** The engine is a frozen Python interpreter plus compiled
libraries for one OS and one CPU, so a Windows installer can only be built on Windows, a Mac one
only on a Mac (each architecture on its own, or under Rosetta for x64), a Linux one on Linux. Docker
covers Linux from anywhere. Nothing covers Windows or macOS from another OS.

**Building everything from anywhere** is therefore GitHub Actions: the Release workflow
(`.github/workflows/release.yml`) runs `node scripts/dist.mjs --yes` on a Windows, an Apple-silicon
Mac, an Intel Mac and a Linux runner at once.

- Push a tag `vX.Y.Z`: all four build, and a **draft** release is created with every file.
- Or run it by hand (Actions → Release → Run workflow) on any branch: all four build, and the
  outputs are attached to the run as artifacts (`dist-windows-x64`, `dist-mac-arm64`,
  `dist-mac-x64`, `dist-linux-x64`), with no tag and no release. Give it a tag to also create the draft.

### What users install: nothing else

The installers and CLI archives are self-contained: PyInstaller puts the Python interpreter and
every library inside, and PortAudio (audio capture) is bundled on all three OSes. Nobody installs
Python, PortAudio or anything custom.

That is checked, not assumed. `scripts/build-engine.mjs` runs the frozen engine with **no inherited
environment** (so no `PYTHONHOME`, `PYTHONPATH`, `VIRTUAL_ENV` or keys), a `PATH` that is an empty
folder (no Python, no uv; plus `System32` on Windows), and a throwaway `HOME`, and requires
`version`, `devices`, `serve --supervised`, the HTTP checks and a clean shutdown to work there. CI
runs it on Linux, Windows and macOS on every push. On Linux it also reads the running engine's
memory map and fails if PortAudio came from the system rather than the bundle.
`scripts/check-bare-linux.mjs` then takes the Linux builds to a bare `ubuntu:22.04` (no Python,
no PortAudio, no ALSA config): it unpacks the CLI tarball under a folder with a space in its name,
installs the `.deb` with apt (`--linux-docker` and the release workflow; CI on every push checks
the tarball only, as it builds no deb), and runs `version`, `devices` and `serve --supervised` from both. It is the only check
that has caught real faults: the bundled `libasound` aborts the process when `/usr/share/alsa` is
missing (a build machine always has it, a minimal system does not), and again when the install
path has a space, as `/opt/Live Captions/` does, because alsa-lib splits its config path on spaces.

One exception, on macOS only: `HOME` stays real in the smoke test. The Keychain is found through
it, and with a fake one keyring blocks (and macOS may show a "Keychain Not Found" dialog); no
user's machine has a fake `HOME`.

Testing a build next to a running hall engine: `LIVE_CAPTIONS_PORT=8793` moves the shell (and the
engine it spawns) off 8765; `LIVE_CAPTIONS_DATA_DIR` / `LIVE_CAPTIONS_LOG_DIR` keep the test away
from real settings; `LIVE_CAPTIONS_NO_UPDATES=1` keeps it off GitHub.

Icons are generated from `desktop/build/icon.svg` by `pnpm icons` (in `desktop/`); the outputs are
committed, so a release never depends on that script.

---

## Cutting a release

1. **Start green.** On the commit you mean to release (or just `node scripts/dist.mjs`, which
   builds and smoke-tests everything for your OS):

   ```sh
   uv run --extra dev pytest -q
   cd web && npx vitest run && pnpm build && cd ..
   cd desktop && pnpm install --frozen-lockfile && pnpm typecheck && pnpm lint && cd ..
   ```

   CI runs the same on every push (`.github/workflows/ci.yml`). Do not tag a red commit.

2. **Prove it on the replay** if anything in the caption path changed (AGENTS.md):
   `tools/replay_audio.py` against a real recording. A tag is not the place to find out.

3. **Set the version** in all four places at once:

   ```sh
   node scripts/bump-version.mjs 1.1.0        # or 1.1.0-beta.1 for the beta channel
   ```

   It rewrites `pyproject.toml`, `version.py`, `desktop/package.json` and `web/package.json`,
   re-locks `uv.lock`, reads every file back, refuses anything that is not semver, and prints
   the next three commands. It does not commit, tag or push.

4. **Commit, tag, push:**

   ```sh
   git add pyproject.toml uv.lock version.py desktop/package.json web/package.json
   git commit -m "Release 1.1.0"
   git tag v1.1.0
   git push origin HEAD v1.1.0
   ```

5. **Watch the Release workflow** (`.github/workflows/release.yml`). In order:
   - `check`: `scripts/check-version.mjs` fails the run if the tag is not the version in the code.
   - `build`, four runners (windows-latest, macos-15 arm64, macos-15-intel x64, ubuntu-22.04),
     each running `node scripts/dist.mjs --yes`: the web bundle, the engine with PyInstaller
     **and its smoke test** in a sanitized environment (`version`, `overlay-gate --help`,
     `devices`, the ready line, `/api/app`, `/`, `/?overlay=1`, `/api/settings`, a clean
     `/api/shutdown`; on macOS and Windows it also fails if keyring fell back to the file
     store), the desktop app with electron-builder, the packaged app's `--selftest`, and the
     engine inside the package.
   - `release`: merges the two `latest-mac.yml` files (one per mac architecture) into one,
     writes `SHA256SUMS`, and creates the **draft** release with every file.

   Read the run's summary for `::warning::` lines. Each unsigned or un-notarized platform
   says so there.

6. **Test the draft before publishing.** On a machine that is not the hall PC:
   - Download the installer for that OS from the draft, check it against `SHA256SUMS`.
   - Install, launch, confirm the window comes up and the tray icon shows *Idle*.
   - `curl http://127.0.0.1:8765/api/app`: the version is the new one.
   - Open the overlay URL in a browser, press *Test* in the UI, see a caption.
   - If an older version was installed: confirm the update was offered, and that it was
     **refused while captions were on** and installed after they were stopped.

7. **Publish** the draft on GitHub (Edit → Publish release). From that moment installed copies
   find it at their next check (at launch, then every 6 hours).

If anything is wrong: delete the draft and the tag (`git push --delete origin v1.1.0`), fix,
and cut a new patch version. Never move a published tag: installed copies have already seen it.

---

## How an update reaches the hall PC, safely

- The desktop app checks GitHub Releases at launch and every 6 hours (pref
  `autoCheckUpdates`). It sees **published** releases only; drafts are invisible to it.
- **Nothing is downloaded while captions are on.** The hall PC is usually also pushing the
  YouTube stream; a 150 MB download in the middle of the katha competes for the uplink. The
  download starts once captions stop.
- **Nothing is installed while captions are on, or when the app cannot tell.** An update
  installs only when the operator chooses *Restart to update* (tray) or the UI's install button
  with captions off, or at a deliberate *Quit* (which has already asked, if captions were on).
  The shell stops the engine cleanly (`POST /api/shutdown`) before the installer runs, because
  the engine runs out of the install folder.
- After an install the app relaunches and starts the new engine. vMix's browser input reconnects
  to the same URL by itself (`http://127.0.0.1:8765/?overlay=1`, frozen by ADR 0002); the overlay
  gate, if enabled, re-navigates a blank input.
- **Beta channel:** a version with a prerelease suffix (`1.1.0-beta.1`) is published as a GitHub
  pre-release, which only machines with `updateChannel: "beta"` take. A machine is never stepped
  backwards (`allowDowngrade` is off): moving one from beta to stable means it waits for the next
  stable release above its beta.
- **Turning updates off on the hall PC** before an important event: set `autoCheckUpdates` off in
  Preferences. Checking by hand from the tray still works.

Practical rule for the mandir: publish a release **after** an event, not the day before. The app
will not install during captions, but the first launch of a new version deserves someone at the
desk who can read the log if it goes wrong.

---

## Signing

All of it is optional. Without secrets the workflow still produces every file, and says on the
run's summary what is unsigned. Add these as **repository secrets** (Settings → Secrets and
variables → Actions):

| Secret | What | Used for |
|---|---|---|
| `CSC_LINK` | base64 of a *Developer ID Application* `.p12` (`base64 -i cert.p12 \| pbcopy`) | macOS signing |
| `CSC_KEY_PASSWORD` | the `.p12` password | macOS signing |
| `APPLE_ID` | Apple ID email of the developer account | notarization |
| `APPLE_APP_SPECIFIC_PASSWORD` | app-specific password from appleid.apple.com | notarization |
| `APPLE_TEAM_ID` | 10-character team ID | notarization |
| `WIN_CSC_LINK` | base64 of an Authenticode code-signing `.pfx` | Windows signing |
| `WIN_CSC_KEY_PASSWORD` | the `.pfx` password | Windows signing |

How each is applied:

- **macOS, `CSC_LINK` set**: electron-builder signs the app and every nested binary (including the
  PyInstaller engine in `Contents/Resources/engine`) with the hardened runtime and
  `desktop/build/entitlements.mac.plist`, which carries `com.apple.security.device.audio-input`.
  `Info.plist` carries `NSMicrophoneUsageDescription`. With the three `APPLE_*` secrets it is also
  notarized.
- **macOS, no `CSC_LINK`**: ad-hoc signed (`-c.mac.identity=-`), not notarized. A downloaded copy
  opens only via right-click → Open, or System Settings → Privacy & Security → Open Anyway.
  **electron-updater cannot install updates into an unsigned mac app** (Squirrel.Mac checks the
  signature), so unsigned mac installs are updated by hand.
- **Windows, `WIN_CSC_LINK` set**: the installer and executables are Authenticode-signed.
  An OV certificate still builds SmartScreen reputation over time; an EV certificate does not need to.
- **Windows, no `WIN_CSC_LINK`**: unsigned. SmartScreen shows *Windows protected your PC* → More
  info → Run anyway. Updates still install (electron-updater on Windows does not require a signature
  unless one was present before).
- **Linux**: nothing is signed. `SHA256SUMS` is the integrity check.

### What is unsigned today

Until the secrets above exist, **every build is unsigned**: Windows (SmartScreen warning), macOS
(ad-hoc, not notarized, no auto-update), Linux (never signed). CLI archives are never signed;
on macOS the engine binary is ad-hoc signed by PyInstaller so it runs on Apple silicon, and a
downloaded copy needs `xattr -dr com.apple.quarantine live-captions/`.

---

## Platform notes

- **Linux**: PortAudio, `libasound` and ALSA's config files are bundled in the engine, so neither
  the AppImage, the deb nor the CLI archive needs a system package for audio (the deb lists only
  Electron's own libraries). The bundled ALSA config is used only when the machine has no
  `/usr/share/alsa/alsa.conf`; a normal desktop keeps its own, so PipeWire/PulseAudio routing of
  the `default` device still applies. The engine is built on Ubuntu 22.04 (glibc 2.35), the oldest
  glibc it runs on. Running an AppImage on Ubuntu 22.04+ needs FUSE 2 (`libfuse2`), an AppImage
  matter, not ours; `--appimage-extract-and-run` works without it. Launch at login writes `~/.config/autostart/live-captions.desktop`.
- **Windows** installs per user (`%LOCALAPPDATA%\Programs\Live Captions`), no admin rights. The
  engine's data (keys, rules, profiles) is in `%LOCALAPPDATA%\Live Captions` and survives
  uninstall/reinstall. Launch at login and start hidden are on by default on Windows.
- **The legacy Windows scripts** (`deploy.ps1`, `register-startup-task.ps1`) stay until the
  mandir PC has moved to the installer. While the old logon task's engine holds 8765, the desktop
  app starts on 8766 and its banner says an older Live Captions is using 8765 (Details offers to
  stop it, then the app moves back to 8765 by itself). vMix keeps showing the OLD engine's
  overlay meanwhile. Remove the old task when moving over, or it may start the old engine again
  at the next sign-in.
