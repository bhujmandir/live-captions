# PyInstaller runtime hook (Linux only; see live-captions.spec).
#
# sounddevice finds PortAudio with ctypes.util.find_library("portaudio"), which
# on Linux only ever finds a SYSTEM library. The engine bundles its own, so
# answer that one question with the bundled file. This runs before the
# engine's code, so sounddevice's `from ctypes.util import find_library` gets
# this version. Every other library lookup is left alone.
#
# It also gives the bundled libasound a config when the machine has none:
# without /usr/share/alsa/alsa.conf libasound aborts the whole process the
# first time PortAudio opens it. A machine that has its own config keeps it.
# scripts/check-bare-linux.mjs proves both, from a path with a space in it.
import os
import sys

if sys.platform.startswith("linux") and getattr(sys, "frozen", False):
    import ctypes.util

    _meipass = getattr(sys, "_MEIPASS", "")
    _bundled = None
    for _name in sorted(os.listdir(_meipass)) if _meipass else []:
        if _name.startswith("libportaudio.so"):
            _bundled = os.path.join(_meipass, _name)
            break

    if _bundled:
        _original_find_library = ctypes.util.find_library

        def _find_library(name, _orig=_original_find_library, _path=_bundled):
            if name == "portaudio":
                return _path
            return _orig(name)

        ctypes.util.find_library = _find_library

    _alsa = os.path.join(_meipass, "alsa") if _meipass else ""
    if (
        _alsa
        and os.path.exists(os.path.join(_alsa, "alsa.conf"))
        and not os.path.exists("/usr/share/alsa/alsa.conf")
        and "ALSA_CONFIG_DIR" not in os.environ
        and "ALSA_CONFIG_PATH" not in os.environ
    ):
        # alsa-lib reads its config file list by splitting on ':' AND ' ', so
        # a bundle under "/opt/Live Captions/" would abort it all the same.
        # Give it a path without either: a symlink in a private temp folder.
        if any(c in _alsa for c in " :"):
            import atexit
            import shutil
            import tempfile

            _tmp = None
            for _base in (tempfile.gettempdir(), "/tmp", "/dev/shm"):
                if not any(c in _base for c in " :"):
                    try:
                        _tmp = tempfile.mkdtemp(prefix="live-captions-alsa-", dir=_base)
                        break
                    except OSError:
                        continue
            if _tmp:
                _link = os.path.join(_tmp, "alsa")
                try:
                    os.symlink(_alsa, _link)
                except OSError:
                    shutil.copytree(_alsa, _link)
                atexit.register(shutil.rmtree, _tmp, True)
                _alsa = _link
        if not any(c in _alsa for c in " :"):
            # alsa.conf is found as <ALSA_CONFIG_DIR>/alsa.conf, its includes likewise.
            os.environ["ALSA_CONFIG_DIR"] = _alsa
