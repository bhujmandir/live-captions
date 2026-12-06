"""Shared fixtures.

Everything here exists to make `sarvam_loop` runnable on a laptop with no
network, no `SARVAM_API_KEY` and no audio device.
"""

from __future__ import annotations

import atexit
import os
import shutil
import tempfile
import time as real_time

# Before live_captions is imported, because importing it reads the config
# store (app_config.apply_to_environ). Set in os.environ, not monkeypatch, so
# the tests that import the module in a child process inherit it too.
#
# A data dir of its own: from a checkout the default is the checkout itself,
# where a developer may have saved settings with `live-captions config set`,
# and those must not change what this suite describes, nor may the suite
# write over them. And the "fail" keychain, so nothing here can read or write
# the developer's real OS keychain or raise a keychain prompt. The tests that
# are about the keychain install a fake one of their own.
_TEST_DATA_DIR = tempfile.mkdtemp(prefix="live-captions-test-data-")
os.environ["LIVE_CAPTIONS_DATA_DIR"] = _TEST_DATA_DIR
os.environ["PYTHON_KEYRING_BACKEND"] = "keyring.backends.fail.Keyring"
atexit.register(shutil.rmtree, _TEST_DATA_DIR, True)

import pytest  # noqa: E402

import live_captions  # noqa: E402

from .fakes import FakeBroadcaster, VirtualClock


class _TimeShim:
    """`time` with a clock the test controls.

    `live_captions` uses `time.time()` for every timing decision in the audio
    path — the silence gate, the level-meter cadence, the throughput log. The
    shim swaps just that one function for the virtual clock and passes
    everything else (`strftime`, `monotonic`, …) through to the real module.

    It does *not* reach the reconnect backoff, which waits on the event loop's
    own clock. See the note in docs/how-it-works.md's Tests section.
    """

    def __init__(self, clock: VirtualClock):
        self._clock = clock

    def time(self) -> float:
        return self._clock.now

    def __getattr__(self, name):
        return getattr(real_time, name)


@pytest.fixture
def clock(monkeypatch) -> VirtualClock:
    """A virtual clock, installed over the module's `time`."""
    c = VirtualClock()
    monkeypatch.setattr(live_captions, "time", _TimeShim(c))
    return c


@pytest.fixture
def broadcaster() -> FakeBroadcaster:
    return FakeBroadcaster()


@pytest.fixture(autouse=True)
def no_api_key(monkeypatch):
    """Prove the suite needs no credentials by removing any that exist.

    A real key in the developer's environment (or in `.env`, which the module
    loads on import) must not be what makes these tests pass.
    """
    monkeypatch.delenv("SARVAM_API_KEY", raising=False)


@pytest.fixture(autouse=True)
def documented_defaults(monkeypatch):
    """Pin every knob the module reads from the environment at import.

    `live_captions` loads `.env` on import, so a machine that has tuned a
    knob runs a different program than the one these tests describe. That is
    not hypothetical: the mandir PC keeps `SARVAM_RECORD_SOURCE=on` in `.env`
    to record the source Gujarati, which flips the pipeline to two-hop and
    turned `test_speech_is_captioned_and_silence_is_gated` red on the one
    machine where the feature is actually switched on — and red at the worst
    possible moment, since anyone running the suite at the mandir before
    katha then has to judge under time pressure whether the failure is real.

    `test_connection_state.py` already guards one instance of this with its
    `floor` fixture. This is the same guard applied to all of them, so the
    next env-derived constant is covered the day it is added rather than the
    day it breaks someone.

    A test that is *about* one of these knobs overrides it explicitly.
    """
    for name, value in [
        ("RECORD_SOURCE_TEXT",    False),
        ("HEALTHY_SESSION_SEC",   30.0),
        ("RECONNECT_MIN_INTERVAL_SEC", 1.0),
        ("SENTENCE_MODE",         True),
        ("SENTENCE_MAX_WAIT_SEC", 8.0),
        ("SENTENCE_QUIET_SEC",    2.5),
        ("SENTENCE_MAX_CHARS",    180),
        ("SENTENCE_MIN_WORDS",    5),
        # NOT the shipped default, which is "gemini". Pinned here because the
        # suite must never reach a network, and an unset key would make the
        # behaviour depend on the developer's .env. The shipped default's
        # own shape is asserted directly in test_translator.py
        # (`test_choosing_an_external_translator_puts_it_in_the_path`), and
        # every rung of the fallback ladder is covered there too — so what
        # this pin costs is covered elsewhere rather than left untested.
        ("TRANSLATOR",            "sarvam"),
        ("GEMINI_API_KEY",        ""),
        # Sarvam listens unless a test is about Gemini-only mode. A developer
        # .env with CAPTION_SPEECH=gemini must not change what this suite
        # describes — derive_pipeline and the supervisor both read it.
        ("SPEECH_SERVICE",        "sarvam"),
        ("GEMINI_LIVE_MODE",      "transcribe"),
        ("GEMINI_LIVE_MODEL",     "gemini-3.5-live-translate-preview"),
    ]:
        assert hasattr(live_captions, name), f"{name} no longer exists — update this fixture"
        monkeypatch.setattr(live_captions, name, value)


@pytest.fixture
def state() -> dict:
    """The session state dict `sarvam_loop` reads its direction from.

    An Indic source into English is the one-call path: the speech service
    translates as it transcribes, so no separate text-translation step — and
    therefore no HTTP — is involved.
    """
    return {"source": "gu-IN", "target": "en-IN"}


# ── The config store (app_config) ────────────────────────────────────────────

@pytest.fixture
def config_home(tmp_path, monkeypatch):
    """A fresh, empty config store in `tmp_path`, with no setting in the
    environment and none of app_config's per-process memory left over.

    Whatever the code under test writes into os.environ (apply_to_environ does
    exactly that) is put back afterwards, so one test's saved key cannot leak
    into the next.
    """
    import app_config

    saved_env = dict(os.environ)
    monkeypatch.setenv(app_config.DATA_DIR_ENV, str(tmp_path))
    monkeypatch.setattr(app_config, "_data_dir_override", None)
    for s in app_config.SETTINGS:
        monkeypatch.delenv(s.key, raising=False)
    for name, value in [("_APPLIED", {}), ("_BOOT", {}), ("_SECRETS_CHANGED", set()),
                        ("_FILES_IMPORTED", False), ("_UNREADABLE", set()),
                        ("_keyring_cache", None)]:
        monkeypatch.setattr(app_config, name, value)
    yield tmp_path
    os.environ.clear()
    os.environ.update(saved_env)


class MemoryKeyring:
    """A keychain that keeps everything in a dict. Built lazily so importing
    conftest does not import keyring."""

    @staticmethod
    def make():
        import keyring.backend
        import keyring.errors

        class _Memory(keyring.backend.KeyringBackend):
            priority = 1

            def __init__(self):
                super().__init__()
                self.items: dict = {}

            def get_password(self, service, username):
                return self.items.get((service, username))

            def set_password(self, service, username, password):
                self.items[(service, username)] = password

            def delete_password(self, service, username):
                if (service, username) not in self.items:
                    raise keyring.errors.PasswordDeleteError(username)
                del self.items[(service, username)]

        return _Memory()


@pytest.fixture
def memory_keyring(monkeypatch):
    """A working keychain, in memory, for the tests that are about one."""
    import keyring

    import app_config

    kr = MemoryKeyring.make()
    old = keyring.get_keyring()
    keyring.set_keyring(kr)
    monkeypatch.setattr(app_config, "_keyring_cache", None)
    yield kr
    keyring.set_keyring(old)
