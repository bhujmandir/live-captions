# -*- mode: python ; coding: utf-8 -*-
#
# PyInstaller spec for the caption engine: one onedir build of live_captions.py
# as `live-captions`. Build it with scripts/build-engine.mjs, which also writes
# build_info.json, smoke-tests the result and fails loudly; running PyInstaller
# by hand skips all of that.
#
#   uv run --extra build pyinstaller --noconfirm packaging/live-captions.spec
#
# The same directory is both the desktop app's sidecar (electron-builder copies
# it to <resources>/engine) and the CLI-only download.
#
# A CONSOLE app on purpose, on every OS: `live-captions doctor`, `config` and
# `version` print, and the desktop shell reads the ready line from it. The shell
# spawns it with windowsHide + DETACHED_PROCESS, so no console window appears.

import os
import sys
from pathlib import Path

from PyInstaller.utils.hooks import collect_data_files, collect_dynamic_libs, collect_submodules, copy_metadata

ROOT = Path(SPECPATH).resolve().parent  # noqa: F821  (SPECPATH is defined by PyInstaller)
BUILD_INFO = Path(os.environ.get("LIVE_CAPTIONS_BUILD_INFO", ROOT / "packaging" / "build" / "build_info.json"))

if not (ROOT / "web" / "dist" / "index.html").is_file():
    raise SystemExit("web/dist/index.html is missing: run `cd web && pnpm install --frozen-lockfile && pnpm build` first")
if not BUILD_INFO.is_file():
    raise SystemExit(f"{BUILD_INFO} is missing: build with scripts/build-engine.mjs, which writes it")

# ── Read-only resources (app_config.resources_dir() == sys._MEIPASS) ─────────
datas = [
    (str(ROOT / "web" / "dist"), "web/dist"),
    (str(ROOT / "profiles.builtin.json"), "."),
    (str(ROOT / "rules.starter.json"), "."),
    (str(ROOT / "glossary.json"), "."),
    (str(ROOT / "overlay-gate.example.json"), "."),
    (str(ROOT / "tools" / "vmix"), "tools/vmix"),
    (str(BUILD_INFO), "."),
]
for name in ("profiles.builtin.json", "rules.starter.json", "glossary.json", "overlay-gate.example.json"):
    if not (ROOT / name).is_file():
        raise SystemExit(f"resource {name} is missing from the repo root")

# PortAudio and libsndfile ride inside these data packages on Windows and macOS.
for pkg in ("_sounddevice_data", "_soundfile_data"):
    try:
        datas += collect_data_files(pkg)
    except Exception:
        pass
binaries = []
for pkg in ("_sounddevice_data", "_soundfile_data"):
    try:
        binaries += collect_dynamic_libs(pkg)
    except Exception:
        pass

# Linux: sounddevice ships no PortAudio there and asks ctypes for the system's.
# Bundle the build machine's libportaudio.so.2 (PyInstaller follows its own
# dependencies, ALSA and JACK) and point sounddevice at it with a runtime hook,
# so the AppImage and the CLI tarball need no system package. The build machine
# needs libportaudio2 installed; the Docker build (packaging/linux.Dockerfile) has it.
runtime_hooks = []
if sys.platform.startswith("linux"):
    import ctypes.util

    def _find_portaudio():
        for cand in (
            "/usr/lib/x86_64-linux-gnu/libportaudio.so.2",
            "/usr/lib/aarch64-linux-gnu/libportaudio.so.2",
            "/usr/lib64/libportaudio.so.2",
            "/usr/lib/libportaudio.so.2",
        ):
            if os.path.exists(cand):
                return cand
        name = ctypes.util.find_library("portaudio")
        if name:
            for d in ("/usr/lib", "/usr/lib64", "/lib", "/usr/local/lib"):
                for root, _dirs, files in os.walk(d):
                    if name in files:
                        return os.path.join(root, name)
        return None

    pa = _find_portaudio()
    if not pa:
        raise SystemExit(
            "libportaudio.so.2 not found on this build machine. Install it (Debian/Ubuntu: "
            "sudo apt install libportaudio2), or build with `node scripts/dist.mjs --linux-docker`."
        )
    binaries.append((os.path.realpath(pa), "."))
    runtime_hooks.append(str(ROOT / "packaging" / "rthook_portaudio_linux.py"))

    # PortAudio pulls in libasound (bundled with it), and libasound ABORTS the
    # process when its config (/usr/share/alsa, Debian's libasound2-data) is
    # missing, as on a minimal system. Bundle the config; the runtime hook
    # points ALSA at it only when the machine has none of its own, so a normal
    # desktop keeps its own ALSA setup (PipeWire / PulseAudio routing).
    alsa_dir = "/usr/share/alsa"
    if not os.path.exists(os.path.join(alsa_dir, "alsa.conf")):
        raise SystemExit(
            f"{alsa_dir}/alsa.conf not found on this build machine. Install it (Debian/Ubuntu: "
            "sudo apt install libasound2-data), or build with `node scripts/dist.mjs --linux-docker`."
        )
    for root, dirs, files in os.walk(alsa_dir):
        # UCM and topology files are for configuring sound cards (megabytes);
        # opening a capture device needs only alsa.conf, cards/ and pcm/.
        dirs[:] = [d for d in dirs if d not in ("ucm", "ucm2", "topology", "init")]
        rel = os.path.relpath(root, alsa_dir)
        for f in files:
            datas.append((os.path.join(root, f), os.path.normpath(os.path.join("alsa", rel))))

# keyring finds its backends through entry points, so it needs its metadata.
datas += copy_metadata("keyring")

hiddenimports = [
    # The engine's own modules that are imported lazily.
    "app_config",
    "version",
    "tools",
    "tools.vmix",
    "tools.vmix.overlay_gate",
    # Secrets in the OS credential store. All backends are listed: the build
    # runs on one OS but keyring picks by priority at run time.
    *collect_submodules("keyring.backends"),
    "keyring.backends.macOS",
    "keyring.backends.Windows",
    "keyring.backends.SecretService",
    "keyring.backends.kwallet",
    "keyring.backends.chainer",
    "keyring.backends.fail",
    "keyring.backends.null",
    # Audio
    "sounddevice",
    "_sounddevice",
    "soundfile",
    "_soundfile",
    "scipy.signal",
    "scipy.signal._upfirdn",
    "scipy.signal._upfirdn_apply",
    # mDNS advert (Cython modules import each other at run time)
    *collect_submodules("zeroconf"),
    # Speech
    *collect_submodules("sarvamai"),
    *collect_submodules("websockets"),
    "aiohttp",
    "platformdirs",
    "dotenv",
]
if sys.platform == "win32":
    hiddenimports += ["win32ctypes", "win32ctypes.core", "win32ctypes.pywin32", "win32ctypes.pywin32.win32cred"]
elif sys.platform.startswith("linux"):
    hiddenimports += ["secretstorage", "jeepney"]

excludes = [
    # Removed in 1.0 (Reprocess/VOD); must not be pulled in by a stray import.
    "google",
    "google.cloud",
    "google.api_core",
    "grpc",
    # Never used by the engine, and each is large.
    "tkinter",
    "matplotlib",
    "IPython",
    "jupyter",
    "notebook",
    "pytest",
    "PyInstaller",
    "pandas",
]

a = Analysis(  # noqa: F821
    [str(ROOT / "live_captions.py")],
    pathex=[str(ROOT)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=runtime_hooks,
    excludes=excludes,
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)  # noqa: F821

icon = None
if sys.platform == "win32":
    icon = str(ROOT / "desktop" / "build" / "icon.ico")

exe = EXE(  # noqa: F821
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="live-captions",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=icon,
)

coll = COLLECT(  # noqa: F821
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="live-captions",
)
