"""The engine's settings: what each one is, where its value comes from, and
where it is kept.

A pure module: no event loop, no aiohttp, no network. `live_captions.py` calls
`apply_to_environ()` before it reads any of its module constants, and that is
the whole mechanism (docs/desktop-architecture.md, "Configuration"). The ~50
constants in live_captions.py still read `os.environ` exactly as they always
have; this module only decides what is in it.

Precedence, highest first:
  1. the process environment (a developer's `.env` counts, since `load_dotenv`
     has already put it there) -- shown as *locked by environment*;
  2. the config store: `config.json` in the data dir, secrets in the OS
     keychain via `keyring`, or `secrets.json` (0600) where no keychain works;
  3. the engine's own default.

Only store values are written into `os.environ`. Defaults are left to the
engine's own fallbacks, so a default written here can never change what the
engine does -- `tests/test_app_config.py` checks the two agree anyway.

An EMPTY environment variable counts as unset. `.env.template` ships
`SARVAM_API_KEY=` uncommented, so a copied template would otherwise lock every
key to blank and silently shadow the one the operator saved in the app. The
engine already reads an empty value as "use the default" for nearly every key.
"""

from __future__ import annotations

import copy
import json
import logging
import math
import os
import re
import secrets as _secrets
import shutil
import sys
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

log = logging.getLogger("captions.config")

APP_DIR_NAME     = "Live Captions"
KEYRING_SERVICE  = "live-captions"
DATA_DIR_ENV     = "LIVE_CAPTIONS_DATA_DIR"
CONFIG_FILENAME  = "config.json"
SECRETS_FILENAME = "secrets.json"
CONFIG_SCHEMA    = 1

# Settings that existed before 1.0 and are gone. An import names them rather
# than dropping them without a word.
# Every read-modify-write of the store holds this, so two saves arriving at once
# (the operator page and `live-captions config set`) cannot lose one another.
# Reentrant because import_from() saves through update().
_WRITE_LOCK = threading.RLock()

REMOVED_SETTINGS = {
    "GCP_PROJECT": "the Reprocess/VOD tool was removed in 1.0",
    "GCS_BUCKET":  "the Reprocess/VOD tool was removed in 1.0",
}


class SettingsError(Exception):
    """A write was refused. `errors` maps each offending key to a message."""

    def __init__(self, errors: dict[str, str]):
        super().__init__("; ".join(f"{k}: {v}" for k, v in errors.items()))
        self.errors = errors


class StoreError(Exception):
    """The config store could not be read or written."""


# ─────────────────────────────────────────────────────────────────────────────
# Directories
# ─────────────────────────────────────────────────────────────────────────────

_data_dir_override: "Path | None" = None


def is_frozen() -> bool:
    """True inside a PyInstaller build."""
    return bool(getattr(sys, "frozen", False)) and hasattr(sys, "_MEIPASS")


def source_root() -> Path:
    """The checkout this module was loaded from."""
    return Path(__file__).resolve().parent


def resources_dir() -> Path:
    """Read-only files shipped with the engine: web/dist, profiles.builtin.json,
    rules.starter.json, the default glossary.json, overlay-gate.example.json."""
    if is_frozen():
        return Path(getattr(sys, "_MEIPASS"))
    return source_root()


def set_data_dir(path: "str | os.PathLike | None") -> None:
    """`--data-dir`: beats `LIVE_CAPTIONS_DATA_DIR` and the per-OS default."""
    global _data_dir_override
    _data_dir_override = Path(path).expanduser().resolve() if path else None


def data_dir_from_argv(argv: "list[str]") -> "str | None":
    """The `--data-dir` value in a command line, without parsing the rest.

    The store has to be read before live_captions.py's module constants are,
    which is before argparse runs, so the one flag that moves the store is
    picked out early. argparse sees it again later and agrees.
    """
    for i, arg in enumerate(argv):
        if arg == "--data-dir" and i + 1 < len(argv):
            return argv[i + 1]
        if arg.startswith("--data-dir="):
            return arg.split("=", 1)[1]
    return None


def data_dir_overridden() -> bool:
    return _data_dir_override is not None or bool(os.environ.get(DATA_DIR_ENV, "").strip())


def data_dir() -> Path:
    """Writable state: config.json, rules.json, outputs.json, profiles, results.

    From a source checkout with no override it is the checkout itself, which is
    where an existing install already keeps rules.json and outputs.json.
    """
    if _data_dir_override is not None:
        return _data_dir_override
    env = os.environ.get(DATA_DIR_ENV, "").strip()
    if env:
        return Path(env).expanduser()
    if is_frozen():
        import platformdirs
        return Path(platformdirs.user_data_dir(APP_DIR_NAME, appauthor=False))
    return source_root()


def log_dir() -> Path:
    """Where live-captions.log goes unless --log-dir or LIVE_CAPTIONS_LOG_DIR
    says otherwise. An overridden data dir takes its logs with it, so a scratch
    run never writes into a real install's log."""
    if data_dir_overridden():
        return data_dir() / "logs"
    if is_frozen():
        import platformdirs
        return Path(platformdirs.user_log_dir(APP_DIR_NAME, appauthor=False))
    return source_root() / "logs"


def profiles_dir() -> Path:
    """Saved caption profiles. A source checkout keeps them where it always
    has, `data/profiles/`; everywhere else they are `profiles/` in the data dir."""
    d = data_dir()
    if not is_frozen() and d == source_root():
        return d / "data" / "profiles"
    return d / "profiles"


def backgrounds_dir() -> Path:
    """The background picture library, beside the saved profiles that use it:
    `data/backgrounds/` in a source checkout, `backgrounds/` in the data dir
    everywhere else."""
    return profiles_dir().parent / "backgrounds"


def config_path() -> Path:
    return data_dir() / CONFIG_FILENAME


def secrets_path() -> Path:
    return data_dir() / SECRETS_FILENAME


def resolve_data_path(value: "str | os.PathLike") -> Path:
    """A path setting: absolute as given, relative against the data dir (never
    the current directory, which a logon task or a desktop launch does not set)."""
    p = Path(value).expanduser()
    return p if p.is_absolute() else data_dir() / p


def seed_data_dir() -> "list[str]":
    """First run: make the data dir and give it a glossary. Never overwrites.

    rules.json is seeded by RulesRegistry itself, from rules.starter.json in
    resources, the first time it loads; doing it here too would race it.
    """
    d = data_dir()
    d.mkdir(parents=True, exist_ok=True)
    seeded = []
    src = resources_dir() / "glossary.json"
    dst = d / "glossary.json"
    if src.is_file() and not dst.exists() and src.resolve() != dst.resolve():
        shutil.copyfile(src, dst)
        seeded.append("glossary.json")
        log.info(f"Seeded {dst} from the shipped glossary")
    return seeded


# ─────────────────────────────────────────────────────────────────────────────
# The settings
# ─────────────────────────────────────────────────────────────────────────────

TYPES = ("secret", "string", "bool", "int", "float", "enum", "path", "color")


@dataclass(frozen=True)
class Setting:
    key: str
    group: str
    label: str
    help: str
    type: str
    default: Any = None
    choices: "tuple[tuple[str, str], ...] | None" = None
    min: "float | None" = None
    max: "float | None" = None
    min_exclusive: bool = False
    step: "float | None" = None
    unit: "str | None" = None
    advanced: bool = False
    applies: str = "restart"
    visible_when: "dict | None" = None

    @property
    def secret(self) -> bool:
        return self.type == "secret"


GROUPS: "list[dict]" = [
    {"id": "services", "title": "Services & keys",
     "description": "The API keys for the services that listen and translate. "
                    "Kept in the system keychain, never in a plain file where one is available."},
    {"id": "speech", "title": "Speech",
     "description": "Which service listens to the audio."},
    {"id": "translation", "title": "Translation",
     "description": "Which translator turns the speech into English, and how it is briefed."},
    {"id": "captions", "title": "Caption assembly",
     "description": "How recognised speech is gathered into whole sentences before it is translated."},
    {"id": "connection", "title": "Connection",
     "description": "Keeping the speech link alive through silences and reconnecting when it drops."},
    {"id": "outputs", "title": "Outputs",
     "description": "ProPresenter and YouTube closed captions."},
    {"id": "appearance", "title": "Appearance & defaults",
     "description": "Branding on the operator page, and the language direction a fresh machine starts on."},
    {"id": "advanced", "title": "Advanced",
     "description": "Server behaviour. Leave these alone unless you know why you are changing them."},
]

# Every source language Sarvam Saaras accepts. Mirrors SARVAM_LANGS in
# live_captions.py, which cannot be imported here (it imports this module);
# a test holds the two lists equal.
LANGUAGES: "tuple[tuple[str, str], ...]" = (
    ("en-IN",  "English"),
    ("hi-IN",  "Hindi"),
    ("bn-IN",  "Bengali"),
    ("gu-IN",  "Gujarati"),
    ("kn-IN",  "Kannada"),
    ("ml-IN",  "Malayalam"),
    ("mr-IN",  "Marathi"),
    ("od-IN",  "Odia"),
    ("pa-IN",  "Punjabi"),
    ("ta-IN",  "Tamil"),
    ("te-IN",  "Telugu"),
    ("as-IN",  "Assamese"),
    ("ur-IN",  "Urdu"),
    ("ne-IN",  "Nepali"),
    ("kok-IN", "Konkani"),
    ("ks-IN",  "Kashmiri"),
    ("sd-IN",  "Sindhi"),
    ("sa-IN",  "Sanskrit"),
    ("sat-IN", "Santali"),
    ("mni-IN", "Manipuri"),
    ("brx-IN", "Bodo"),
    ("mai-IN", "Maithili"),
    ("doi-IN", "Dogri"),
)

_GEMINI_SPEECH = {"key": "CAPTION_SPEECH", "equals": "gemini"}
_KEEP_UP = {"key": "TRANSLATE_KEEP_UP", "equals": True}

_LIVE_EXPERIMENTAL = ("Only used when Gemini does the listening, which is experimental "
                      "and untested on live audio.")

SETTINGS: "list[Setting]" = [
    # ── services ────────────────────────────────────────────────────────────
    Setting(
        "SARVAM_API_KEY", "services", "Sarvam API key",
        "Does the listening (Saaras speech-to-text) and runs Mayura, the translator "
        "underneath Gemini on the ladder. Get one at https://dashboard.sarvam.ai/. "
        "Needed unless Gemini does the listening. Without it there is no Mayura: a "
        "line Gemini cannot translate goes up as the source text. Read at each Start, "
        "so a new key applies to the next capture without a restart.",
        "secret", applies="session"),
    Setting(
        "GEMINI_API_KEY", "services", "Gemini API key",
        "The briefed translator, the best rung of the ladder. With the glossary it "
        "scored 24 out of 24 on terminology; Mayura scored 13. Without it every line "
        "comes from Mayura. Also needed if Gemini does the listening. Use a paid (Tier 1) "
        "key: the free tier's limit is about one caption every four seconds, which a "
        "speaker exceeds, and on the free tier Google may use what is sent, which is "
        "everything said in the hall. Get one at https://aistudio.google.com/apikey.",
        "secret"),

    # ── speech ──────────────────────────────────────────────────────────────
    Setting(
        "CAPTION_SPEECH", "speech", "Speech service",
        "Who listens. Sarvam is what this tool was built and proven on. Gemini lets it "
        "run with only a Gemini key, but it is EXPERIMENTAL and untested on live audio: "
        "replay a real recording through it before it goes near a hall.",
        "enum", default="sarvam",
        choices=(("sarvam", "Sarvam (proven)"),
                 ("gemini", "Gemini Live (experimental, untested live)"))),
    Setting(
        "GEMINI_LIVE_MODE", "speech", "Gemini Live mode",
        "Transcribe: Gemini Live writes down the Gujarati and the briefed translator "
        "makes the English, the path that scored 24 out of 24. Translate: English in "
        "one step, with the glossary in its instructions; fewer moving parts, but not "
        "the path that was scored. " + _LIVE_EXPERIMENTAL,
        "enum", default="transcribe",
        choices=(("transcribe", "Transcribe, then translate (scored path)"),
                 ("translate", "Translate in one step")),
        visible_when=_GEMINI_SPEECH),
    Setting(
        "GEMINI_LIVE_MODEL", "speech", "Gemini Live model",
        "The Gemini Live model that listens. Blank uses the default. " + _LIVE_EXPERIMENTAL,
        "string", default="gemini-3.5-live-translate-preview", visible_when=_GEMINI_SPEECH),
    Setting(
        "SARVAM_RECORD_SOURCE", "speech", "Record the source language",
        "Record what was actually said (the Gujarati) beside the English. Costs an "
        "extra call per line and some latency, because it forces the two-step path. "
        "It is the only way to tell a mishearing from a mistranslation afterwards.",
        "bool", default=False),
    Setting("GEMINI_LIVE_IDLE_CUT_SEC", "speech", "Gemini Live: idle cut",
            "A final is cut once no new transcript has arrived for this long. " + _LIVE_EXPERIMENTAL,
            "float", default=1.0, min=0.0, min_exclusive=True, unit="s", step=0.1,
            advanced=True, visible_when=_GEMINI_SPEECH),
    Setting("GEMINI_LIVE_ROTATE_SEC", "speech", "Gemini Live: rotate connection after",
            "Open a fresh connection at this age, ahead of the roughly ten-minute lifetime "
            "the service gives one, so a missed goAway cannot end the session. 0 turns "
            "rotation off. " + _LIVE_EXPERIMENTAL,
            "float", default=480.0, min=0.0, unit="s", step=10,
            advanced=True, visible_when=_GEMINI_SPEECH),
    Setting("GEMINI_LIVE_ROTATE_GRACE_SEC", "speech", "Gemini Live: rotation grace",
            "How long a planned rotation waits for a quiet moment before switching "
            "mid-sentence anyway. " + _LIVE_EXPERIMENTAL,
            "float", default=60.0, min=0.0, unit="s", step=1,
            advanced=True, visible_when=_GEMINI_SPEECH),
    Setting("GEMINI_LIVE_GOAWAY_MARGIN_SEC", "speech", "Gemini Live: goAway margin",
            "Switch this long before a goAway deadline, so the old connection still has "
            "time to drain. " + _LIVE_EXPERIMENTAL,
            "float", default=3.0, min=0.0, unit="s", step=0.5,
            advanced=True, visible_when=_GEMINI_SPEECH),
    Setting("GEMINI_LIVE_DRAIN_SEC", "speech", "Gemini Live: drain after switch",
            "After a switch, the old connection keeps receiving trailing transcripts this "
            "long. " + _LIVE_EXPERIMENTAL,
            "float", default=3.0, min=0.0, unit="s", step=0.5,
            advanced=True, visible_when=_GEMINI_SPEECH),
    Setting("GEMINI_LIVE_SETUP_TIMEOUT_SEC", "speech", "Gemini Live: setup timeout",
            "Connecting and setting up must finish inside this. " + _LIVE_EXPERIMENTAL,
            "float", default=10.0, min=0.0, min_exclusive=True, unit="s", step=1,
            advanced=True, visible_when=_GEMINI_SPEECH),
    Setting("GEMINI_LIVE_FLUSH_MIN_SEC", "speech", "Gemini Live: minimum flush wait",
            "At the end of the audio, wait at least this long for the last sentence, "
            "because the answer to the last audio can take longer than the idle cut to "
            "start arriving. " + _LIVE_EXPERIMENTAL,
            "float", default=3.0, min=0.0, unit="s", step=0.5,
            advanced=True, visible_when=_GEMINI_SPEECH),
    Setting("GEMINI_LIVE_FLUSH_MAX_SEC", "speech", "Gemini Live: maximum flush wait",
            "At the end of the audio, stop waiting for trailing transcripts after this "
            "long in any case. " + _LIVE_EXPERIMENTAL,
            "float", default=6.0, min=0.0, unit="s", step=0.5,
            advanced=True, visible_when=_GEMINI_SPEECH),
    Setting("GEMINI_LIVE_HEARTBEAT_SEC", "speech", "Gemini Live: heartbeat",
            "WebSocket protocol ping interval on the Gemini Live connection. " + _LIVE_EXPERIMENTAL,
            "float", default=30.0, min=0.0, min_exclusive=True, unit="s", step=1,
            advanced=True, visible_when=_GEMINI_SPEECH),
    Setting("GEMINI_LIVE_ROTATE_RETRY_SEC", "speech", "Gemini Live: retry after failed rotation",
            "After a replacement connection fails to open, wait this long before trying "
            "another. " + _LIVE_EXPERIMENTAL,
            "float", default=15.0, min=0.0, unit="s", step=1,
            advanced=True, visible_when=_GEMINI_SPEECH),
    Setting("GEMINI_LIVE_COMPRESSION", "speech", "Gemini Live: context compression",
            "Ask the service to compress its context window, a backstop for long "
            "sessions. " + _LIVE_EXPERIMENTAL,
            "bool", default=True, advanced=True, visible_when=_GEMINI_SPEECH),
    Setting("GEMINI_LIVE_ECHO_TARGET", "speech", "Gemini Live: caption speech already in English",
            "A swami who drops into English for a sentence is still captioned, rather "
            "than the link staying silent for it. " + _LIVE_EXPERIMENTAL,
            "bool", default=True, advanced=True, visible_when=_GEMINI_SPEECH),

    # ── translation ─────────────────────────────────────────────────────────
    Setting(
        "CAPTION_TRANSLATOR", "translation", "Translator",
        "Gemini, briefed with the glossary, is the default because it is what makes the "
        "captions right: 24 out of 24 on terminology against Mayura's 13. Mayura (Sarvam) "
        "stays underneath it either way, and the source text underneath that, so a "
        "caption is never blank. Sarvam does the listening either way; this setting does "
        "not change that.",
        "enum", default="gemini",
        choices=(("gemini", "Gemini (briefed)"), ("sarvam", "Mayura (Sarvam)"))),
    Setting(
        "GEMINI_MODEL", "translation", "Gemini model",
        "The text translation model. gemini-2.5-flash has been withdrawn and returns 404.",
        "string", default="gemini-3.1-flash-lite"),
    Setting(
        "GEMINI_TIMEOUT_SEC", "translation", "Gemini timeout",
        "Past this, Mayura answers the line instead. 2.5 s was tried and cut healthy "
        "calls short: the measured median is about 1.8 s.",
        "float", default=5.0, min=0.0, min_exclusive=True, unit="s", step=0.5),
    Setting(
        "GEMINI_CONTEXT_LINES", "translation", "Context lines",
        "How many previous lines the translator sees, to keep pronouns and topic "
        "consistent. More costs latency.",
        "int", default=3, min=0, step=1, unit="lines"),
    Setting(
        "TRANSLATE_KEEP_UP", "translation", "Keep up when the translator is slow",
        "When Gemini is slow or overloaded, captions fall further behind the speaker, "
        "because each line waits for the one before it. On, lines are translated side by "
        "side (still shown in the order spoken), Mayura is asked as well when Gemini is "
        "slow, and Gemini is skipped for a while after repeated failures. Captions stay "
        "close to the speaker, but some lines get Mayura, without the glossary, and a "
        "line may not see the one before it as context. Off, every line waits for Gemini.",
        "bool", default=False),
    Setting(
        "GEMINI_HEDGE_SEC", "translation", "Ask Mayura alongside after",
        "When Gemini has not answered by then, Mayura is asked as well, so a line Gemini "
        "cannot answer is not also kept waiting for Mayura. Gemini's answer is still used "
        "whenever it arrives within its timeout. 0 turns this off.",
        "float", default=2.5, min=0.0, unit="s", step=0.5, advanced=True, visible_when=_KEEP_UP),
    Setting(
        "GEMINI_BACKOFF_AFTER", "translation", "Skip Gemini after failures",
        "After this many lines in a row with no answer from Gemini (overloaded, or past its "
        "timeout), lines go straight to Mayura for a while instead of each waiting out the "
        "timeout. 0 never skips.",
        "int", default=3, min=0, step=1, unit="lines", advanced=True, visible_when=_KEEP_UP),
    Setting(
        "GEMINI_BACKOFF_SEC", "translation", "Skip Gemini for",
        "How long lines go straight to Mayura once Gemini is skipped. Then one line tries "
        "Gemini again. Lines in this time are not briefed with the glossary.",
        "float", default=30.0, min=0.0, min_exclusive=True, unit="s", step=5.0,
        advanced=True, visible_when=_KEEP_UP),
    Setting(
        "CAPTION_GLOSSARY", "translation", "Glossary file",
        "The brief and the term renderings given to the translator on every line. It is "
        "the whole quality margin: Gemini asked cold makes the cheap translator's "
        "mistakes. A relative path is read from the data folder. Read at each Start, "
        "but a new path needs a restart.",
        "path", default="glossary.json"),
    Setting(
        "GEMINI_MAX_OUTPUT_TOKENS", "translation", "Gemini output limit",
        "Only stops a runaway answer holding the caption bar. Not a quality setting.",
        "int", default=256, min=1, step=16, unit="tokens", advanced=True),

    # ── captions ────────────────────────────────────────────────────────────
    Setting(
        "CAPTION_SENTENCE_MODE", "captions", "Sentence assembly",
        "A caption is a sentence, not a pause in speech. Off restores the old "
        "one-caption-per-pause behaviour exactly, the revert path on the day.",
        "bool", default=True),
    Setting(
        "CAPTION_SENTENCE_QUIET_SEC", "captions", "Quiet time",
        "Silence after which the speaker has stopped and the sentence is released. "
        "1.2 s released mid-sentence almost every time on a real reading.",
        "float", default=2.5, min=0.0, min_exclusive=True, unit="s", step=0.1),
    Setting(
        "CAPTION_SENTENCE_MAX_WAIT_SEC", "captions", "Maximum wait",
        "The most a caption may be held, however fluently the speaker runs on.",
        "float", default=8.0, min=0.0, min_exclusive=True, unit="s", step=0.5),
    Setting(
        "CAPTION_SENTENCE_MAX_CHARS", "captions", "Maximum caption length",
        "A readability ceiling, not storage: about four displayed lines. It bounds how "
        "long one caption holds the screen and how much speech a single dropped caption "
        "can cost. Raising it re-opens a live fault.",
        "int", default=180, min=1, step=10, unit="characters"),
    Setting(
        "CAPTION_SENTENCE_MIN_WORDS", "captions", "Minimum words",
        "Below this many words a full stop is treated as an artefact of the speech "
        "service, not the end of a sentence.",
        "int", default=5, min=0, step=1, unit="words"),
    Setting(
        "CAPTION_SENTENCE_DRAIN_SEC", "captions", "Drain on stop",
        "How long a closing session keeps publishing the captions still queued.",
        "float", default=10.0, min=0.0, unit="s", step=1, advanced=True),
    Setting(
        "CAPTION_SOCKET_DRAIN_SEC", "captions", "Socket quiet window",
        "After the audio ends, how long the speech link may stay silent before it is "
        "closed. Re-arms on every message, so a service still sending is never cut off.",
        "float", default=5.0, min=0.0, unit="s", step=0.5, advanced=True),
    Setting(
        "CAPTION_SOCKET_DRAIN_MAX_SEC", "captions", "Socket drain ceiling",
        "Absolute limit on the wait above. A replay once sat on a silent socket for "
        "2 h 26 min.",
        "float", default=60.0, min=0.0, unit="s", step=5, advanced=True),

    # ── connection ──────────────────────────────────────────────────────────
    Setting(
        "SARVAM_KEEPALIVE", "connection", "Keep-alive through silence",
        "Send a frame of digital silence during long pauses so the Sarvam connection is "
        "not idled out. Proven harmless: silence returns no captions. Leave on unless a "
        "session is dropping during silences.",
        "bool", default=True),
    Setting(
        "SARVAM_KEEPALIVE_SEC", "connection", "Keep-alive interval",
        "Must be more than 0 and no more than 30 seconds, half the 60-second window the "
        "tool sizes itself against. That 60 s is a deliberately pessimistic assumption, "
        "not a published Sarvam figure.",
        "float", default=20.0, min=0.0, min_exclusive=True, max=30.0, unit="s", step=1),
    Setting(
        "SARVAM_WS_PING_INTERVAL_SEC", "connection", "WebSocket ping interval",
        "How often the Sarvam connection is pinged at the protocol level.",
        "float", default=20.0, min=0.0, min_exclusive=True, unit="s", step=1, advanced=True),
    Setting(
        "SARVAM_WS_PING_TIMEOUT_SEC", "connection", "WebSocket ping timeout",
        "How long Sarvam has to answer a ping before the connection is torn down. "
        "Raised from the library's 20 s because the service does not answer while idle.",
        "float", default=60.0, min=0.0, min_exclusive=True, unit="s", step=5, advanced=True),
    Setting(
        "RECONNECT_MIN_INTERVAL_SEC", "connection", "Minimum reconnect interval",
        "The floor between two connection attempts, so a fault cannot spin against the "
        "service's rate limiter. The engine never goes below 0.5 s.",
        "float", default=1.0, min=0.5, unit="s", step=0.5, advanced=True),
    Setting(
        "HEALTHY_SESSION_SEC", "connection", "Healthy session length",
        "A session that lasts this long counts as having worked, which resets the "
        "reconnect backoff.",
        "float", default=30.0, min=0.0, unit="s", step=5, advanced=True),

    # ── outputs ─────────────────────────────────────────────────────────────
    Setting(
        "PP_HOST", "outputs", "ProPresenter host",
        "The ProPresenter network API. Only used when the engine is started with "
        "--propresenter. Captions go to a Message named \"Live Caption\".",
        "string", default="127.0.0.1"),
    Setting(
        "PP_PORT", "outputs", "ProPresenter port",
        "Only used with --propresenter.",
        "int", default=49566, min=1, max=65535, step=1),
    Setting(
        "YOUTUBE_STREAM_KEY", "outputs", "YouTube stream key (first run only)",
        "Seeds the first YouTube closed-caption feed, once, when there is no outputs "
        "file yet. After that, manage feeds on the Outputs tab.",
        "secret"),

    # ── appearance ──────────────────────────────────────────────────────────
    Setting(
        "APP_NAME", "appearance", "Name",
        "Shown in the browser title and the operator header.",
        "string", default="Live Captions"),
    Setting(
        "ACCENT_COLOR", "appearance", "Accent colour",
        "Highlight colour for buttons, focus rings and status chips, as a hex colour.",
        "color", default="#FF8C00"),
    Setting(
        "DEFAULT_SOURCE_LANG", "appearance", "Default spoken language",
        "The language a fresh browser starts on, so a new machine never lands on a "
        "guessed direction.",
        "enum", default="gu-IN", choices=LANGUAGES),
    Setting(
        "DEFAULT_TARGET_LANG", "appearance", "Default caption language",
        "The caption language a fresh browser starts on.",
        "enum", default="en-IN", choices=LANGUAGES),

    # ── advanced ────────────────────────────────────────────────────────────
    Setting(
        "CAPTION_INTERRUPT_PRESSES", "advanced", "Ctrl+C presses to exit",
        "A stray Ctrl+C in the server's console twice ended the captions during a live "
        "katha, so one press is refused. This many presses inside two seconds exits. 0: "
        "nothing at the keyboard can stop the captions.",
        "int", default=3, min=0, step=1, unit="presses", advanced=True),
    Setting(
        "ALLOW_REMOTE_ADMIN", "advanced", "Allow settings changes from the network",
        "Off: settings, imports and shutting the server down are only accepted from this "
        "machine. On: from anyone who can reach the server on the network, with no "
        "password. Leave off.",
        "bool", default=False, advanced=True),
]

SETTING: "dict[str, Setting]" = {s.key: s for s in SETTINGS}

# How each bool is read by the engine. Default-on settings are on unless the
# value is one of these; default-off settings are off unless it is in _TRUE.
_TRUE  = {"1", "on", "true", "yes"}
_FALSE = {"0", "off", "false", "no"}

_HEX = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")


# ─────────────────────────────────────────────────────────────────────────────
# Values
# ─────────────────────────────────────────────────────────────────────────────

def _fmt_num(x: float) -> str:
    return f"{x:g}"


def coerce(s: Setting, raw: Any) -> "tuple[Any, str | None]":
    """(value, None) for an acceptable value, else (None, message)."""
    t = s.type
    if t == "bool":
        if isinstance(raw, bool):
            return raw, None
        if isinstance(raw, str):
            v = raw.strip().lower()
            if v in _TRUE:
                return True, None
            if v in _FALSE:
                return False, None
        return None, "must be on or off"

    if t in ("int", "float"):
        if isinstance(raw, bool):
            return None, "must be a number"
        try:
            if isinstance(raw, str):
                num = float(raw.strip())
            elif isinstance(raw, (int, float)):
                num = float(raw)
            else:
                return None, "must be a number"
        except ValueError:
            return None, "must be a number"
        if not math.isfinite(num):
            return None, "must be a number"
        if t == "int":
            if not num.is_integer():
                return None, "must be a whole number"
            value: Any = int(num)
        else:
            value = num
        if s.min is not None:
            if s.min_exclusive and num <= s.min:
                return None, f"must be more than {_fmt_num(s.min)}"
            if not s.min_exclusive and num < s.min:
                return None, f"must be at least {_fmt_num(s.min)}"
        if s.max is not None and num > s.max:
            return None, f"must be no more than {_fmt_num(s.max)}"
        return value, None

    if not isinstance(raw, str):
        return None, "must be text"
    v = raw.strip()

    if t == "enum":
        allowed = [c for c, _ in (s.choices or ())]
        if v in allowed:
            return v, None
        for c in allowed:
            if c.lower() == v.lower():
                return c, None
        return None, "must be one of: " + ", ".join(allowed)

    if t == "color":
        if _HEX.match(v):
            return v, None
        return None, "must be a hex colour like #FF8C00"

    if not v:
        return None, "cannot be empty (reset it to use the default)"
    if any(ch in v for ch in "\r\n\0"):
        return None, "cannot contain line breaks"
    if t == "secret" and any(ch.isspace() for ch in v):
        return None, "contains spaces; paste the key on its own"
    return v, None


def to_env(s: Setting, value: Any) -> str:
    """How a store value is written into os.environ for the engine to read."""
    if s.type == "bool":
        return "on" if value else "off"
    if s.type == "int":
        return str(int(value))
    if s.type == "float":
        return repr(float(value))
    return str(value)


def _parse_env(s: Setting, raw: str) -> Any:
    """The value the engine makes of an environment string, near enough to show."""
    if s.type == "bool":
        v = raw.strip().lower()
        return (v not in _FALSE) if s.default else (v in _TRUE)
    value, err = coerce(s, raw)
    return raw.strip() if err else value


# ─────────────────────────────────────────────────────────────────────────────
# The store
# ─────────────────────────────────────────────────────────────────────────────

def _empty_store() -> dict:
    return {"schema": CONFIG_SCHEMA, "values": {}, "secrets": {}, "onboarding_complete": False}


def load_store(strict: bool = False) -> dict:
    """config.json, or an empty store when there is none.

    A file that will not parse is never treated as empty by a write: `strict`
    raises instead, so saving one setting cannot wipe the rest. Reads (the
    engine booting) carry on without it, loudly.
    """
    path = config_path()
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return _empty_store()
    except OSError as e:
        if strict:
            raise StoreError(f"cannot read {path}: {e}") from e
        log.error(f"cannot read {path}: {e} -- using defaults")
        return _empty_store()
    try:
        data = json.loads(text)
        if not isinstance(data, dict):
            raise ValueError("not a JSON object")
    except ValueError as e:
        if strict:
            raise StoreError(f"{path} is not valid JSON ({e}); fix or remove it "
                             f"before saving settings") from e
        log.error(f"{path} is not valid JSON ({e}) -- ignoring it, using defaults")
        return _empty_store()
    store = _empty_store()
    if isinstance(data.get("values"), dict):
        store["values"] = dict(data["values"])
    if isinstance(data.get("secrets"), dict):
        store["secrets"] = {k: v for k, v in data["secrets"].items() if v in ("keyring", "file")}
    store["onboarding_complete"] = bool(data.get("onboarding_complete", False))
    return store


def _atomic_write(path: Path, text: str) -> None:
    """Write `text` to `path` so a reader sees the old file or the new one,
    never half of either. The temp file is created 0600 and keeps that mode."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def save_store(store: dict) -> None:
    _atomic_write(config_path(), json.dumps(store, indent=2, sort_keys=True) + "\n")


# ─────────────────────────────────────────────────────────────────────────────
# Secrets
# ─────────────────────────────────────────────────────────────────────────────

_keyring_cache: "tuple[bool, str] | None" = None


def _backend_label(kr: Any) -> str:
    mod = type(kr).__module__
    if "macOS" in mod:
        return "macOS Keychain"
    if "Windows" in mod:
        return "Windows Credential Manager"
    if "SecretService" in mod or "libsecret" in mod:
        return "Secret Service"
    if "kwallet" in mod.lower():
        return "KWallet"
    return str(getattr(kr, "name", type(kr).__name__))


def keyring_status(refresh: bool = False) -> "tuple[bool, str]":
    """(works, label). Proven by writing, reading back and deleting a probe
    item, because a backend that is present but locked or a no-op would
    otherwise accept a key and lose it."""
    global _keyring_cache
    if _keyring_cache is not None and not refresh:
        return _keyring_cache
    try:
        import keyring
        kr = keyring.get_keyring()
        label = _backend_label(kr)
        probe_user = "__live_captions_probe__"
        probe = _secrets.token_hex(8)
        kr.set_password(KEYRING_SERVICE, probe_user, probe)
        try:
            ok = kr.get_password(KEYRING_SERVICE, probe_user) == probe
        finally:
            try:
                kr.delete_password(KEYRING_SERVICE, probe_user)
            except Exception:
                pass
        _keyring_cache = (ok, label if ok else "file")
    except Exception as e:
        log.info(f"No working system keychain ({type(e).__name__}); secrets go to "
                 f"{SECRETS_FILENAME} (mode 0600) in the data folder")
        _keyring_cache = (False, "file")
    return _keyring_cache


def secrets_backend_label() -> str:
    """What /api/app reports: the keychain's name, or "file"."""
    return keyring_status()[1]


def _read_secrets_file() -> dict:
    try:
        data = json.loads(secrets_path().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as e:
        log.error(f"cannot read {secrets_path()}: {type(e).__name__}")
        return {}


def _write_secrets_file(data: dict) -> None:
    path = secrets_path()
    _atomic_write(path, json.dumps(data, indent=2, sort_keys=True) + "\n")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def _secret_get(key: str, where: str) -> "str | None":
    try:
        if where == "keyring":
            import keyring
            return keyring.get_password(KEYRING_SERVICE, key)
        value = _read_secrets_file().get(key)
        return value if isinstance(value, str) else None
    except Exception as e:
        log.error(f"could not read {key} from the {where}: {type(e).__name__}")
        return None


def _secret_put(key: str, value: str) -> str:
    """Store a secret; returns where it went. Raises if nowhere would take it."""
    works, _ = keyring_status()
    if works:
        import keyring
        keyring.set_password(KEYRING_SERVICE, key, value)
        if keyring.get_password(KEYRING_SERVICE, key) != value:
            raise StoreError(f"the keychain did not keep {key}")
        data = _read_secrets_file()
        if key in data:
            data.pop(key)
            _write_secrets_file(data)
        return "keyring"
    data = _read_secrets_file()
    data[key] = value
    _write_secrets_file(data)
    return "file"


def _secret_delete(key: str) -> None:
    try:
        import keyring
        keyring.delete_password(KEYRING_SERVICE, key)
    except Exception:
        pass
    data = _read_secrets_file()
    if key in data:
        data.pop(key)
        _write_secrets_file(data)


# ─────────────────────────────────────────────────────────────────────────────
# Resolution
# ─────────────────────────────────────────────────────────────────────────────

# What apply_to_environ() wrote, so a later resolve() does not mistake our own
# values for the operator's environment.
_APPLIED: "dict[str, str]" = {}
# Non-secret values as the engine read them at boot, for restart_pending.
_BOOT: "dict[str, Any]" = {}
# Restart-applied secrets changed since boot, and files imported since boot.
_SECRETS_CHANGED: "set[str]" = set()
_FILES_IMPORTED = False
# Secrets the store lists but that could not be read back at boot.
_UNREADABLE: "set[str]" = set()


def env_value(key: str) -> "str | None":
    """The operator's own environment value for `key`, or None. Empty counts
    as unset, and so does a value this module put there itself."""
    v = os.environ.get(key)
    if v is None or not v.strip():
        return None
    if _APPLIED.get(key) == v:
        return None
    return v


def env_locked(key: str) -> bool:
    return env_value(key) is not None


def resolve(include_secrets: bool = False, store: "dict | None" = None) -> "dict[str, dict]":
    """Every setting's effective value and where it came from.

    `{KEY: {"value": ..., "source": "environment"|"config"|"default", "is_set": bool}}`.
    A secret's value is None unless `include_secrets`; only apply_to_environ asks.
    """
    store = load_store() if store is None else store
    out: dict[str, dict] = {}
    for s in SETTINGS:
        env = env_value(s.key)
        if env is not None:
            value = env.strip() if s.secret else _parse_env(s, env)
            out[s.key] = {"value": value, "source": "environment", "is_set": True}
            continue
        if s.secret:
            where = store["secrets"].get(s.key)
            if where:
                value = _secret_get(s.key, where) if include_secrets else None
                out[s.key] = {"value": value, "source": "config",
                              "is_set": s.key not in _UNREADABLE}
            else:
                out[s.key] = {"value": None, "source": "default", "is_set": False}
            continue
        if s.key in store["values"]:
            value, err = coerce(s, store["values"][s.key])
            if err is None:
                out[s.key] = {"value": value, "source": "config", "is_set": True}
                continue
            log.error(f"{config_path().name}: {s.key}={store['values'][s.key]!r} {err} "
                      f"-- ignoring it, using the default")
        out[s.key] = {"value": s.default, "source": "default", "is_set": False}
    return out


def apply_to_environ() -> "dict[str, str]":
    """Write every store value the environment does not override into
    os.environ. Returns what was written (secret values included, so never
    log the result). Safe to call again: values it wrote before are replaced."""
    global _BOOT
    for key, v in list(_APPLIED.items()):
        if os.environ.get(key) == v:
            del os.environ[key]
    _APPLIED.clear()
    _UNREADABLE.clear()

    resolved = resolve(include_secrets=True)
    written: dict[str, str] = {}
    for key, r in resolved.items():
        if r["source"] != "config":
            continue
        s = SETTING[key]
        if r["value"] is None:
            _UNREADABLE.add(key)
            log.error(f"{key} is saved but could not be read back from the "
                      f"keychain or {SECRETS_FILENAME}; it is NOT in use. Save it again.")
            continue
        env = to_env(s, r["value"])
        os.environ[key] = env
        _APPLIED[key] = env
        written[key] = env
    _BOOT = {k: r["value"] for k, r in resolve().items() if not SETTING[k].secret}
    _SECRETS_CHANGED.clear()
    return written


def restart_pending() -> bool:
    """True when a saved change will not be in effect until the engine restarts."""
    if _FILES_IMPORTED:
        return True
    if any(SETTING[k].applies == "restart" for k in _SECRETS_CHANGED):
        return True
    now = resolve()
    for key, before in _BOOT.items():
        if SETTING[key].applies == "restart" and now[key]["value"] != before:
            return True
    return False


def validate(values: "dict[str, Any]") -> "tuple[dict[str, Any], dict[str, str]]":
    """(clean values, errors). None means "reset to default" and is always
    accepted. A key the environment sets is refused: saving it would have no
    effect, and a setting confirmed on screen but not in use is the fault this
    project has already paid for."""
    clean: dict[str, Any] = {}
    errors: dict[str, str] = {}
    if not isinstance(values, dict):
        return {}, {"values": "must be an object of setting: value"}
    for key, raw in values.items():
        s = SETTING.get(key)
        if s is None:
            errors[key] = ("was removed in 1.0" if key in REMOVED_SETTINGS
                           else "is not a setting")
            continue
        if raw is None:
            clean[key] = None
            continue
        if env_locked(key):
            errors[key] = ("is set in the environment, which takes precedence; "
                           "change or remove it there")
            continue
        value, err = coerce(s, raw)
        if err:
            errors[key] = err
        else:
            clean[key] = value
    return clean, errors


def update(values: "dict[str, Any]") -> "dict[str, Any]":
    """Save settings, all or nothing. Raises SettingsError (nothing written)
    or StoreError. Returns {"changed": [...], "restart_required": bool}."""
    with _WRITE_LOCK:
        return _update_locked(values)


def _update_locked(values: "dict[str, Any]") -> "dict[str, Any]":
    clean, errors = validate(values)
    if errors:
        raise SettingsError(errors)
    store = load_store(strict=True)
    new = copy.deepcopy(store)
    before = resolve(store=store)

    # Secrets first, remembering how to put each back if a later step fails.
    undo: list[tuple[str, "str | None", "str | None"]] = []
    changed: list[str] = []
    try:
        for key, value in clean.items():
            s = SETTING[key]
            if not s.secret:
                continue
            old_where = store["secrets"].get(key)
            old_value = _secret_get(key, old_where) if old_where else None
            if value is None:
                if old_where:
                    _secret_delete(key)
                    new["secrets"].pop(key, None)
                    undo.append((key, old_where, old_value))
                    changed.append(key)
                continue
            if old_value == value:
                continue
            new["secrets"][key] = _secret_put(key, value)
            undo.append((key, old_where, old_value))
            changed.append(key)
        for key, value in clean.items():
            if SETTING[key].secret:
                continue
            if value is None:
                new["values"].pop(key, None)
            else:
                new["values"][key] = value
        save_store(new)
    except Exception as e:
        for key, old_where, old_value in reversed(undo):
            try:
                if old_value is None:
                    _secret_delete(key)
                else:
                    _secret_put(key, old_value)
            except Exception:
                log.error(f"could not restore {key} after a failed save")
        if isinstance(e, (SettingsError, StoreError)):
            raise
        raise StoreError(f"could not save settings: {e}") from e

    after = resolve(store=new)
    for key in clean:
        if not SETTING[key].secret and after[key]["value"] != before[key]["value"]:
            changed.append(key)

    # Session settings reach the engine at its next Start through os.environ.
    for key in clean:
        s = SETTING[key]
        if s.applies != "session" or env_locked(key):
            continue
        if clean[key] is None:
            if key in _APPLIED and os.environ.get(key) == _APPLIED[key]:
                del os.environ[key]
            _APPLIED.pop(key, None)
        else:
            env = to_env(s, clean[key])
            os.environ[key] = env
            _APPLIED[key] = env
        _UNREADABLE.discard(key)

    for key in changed:
        if SETTING[key].secret and SETTING[key].applies == "restart":
            _SECRETS_CHANGED.add(key)
    return {"changed": sorted(set(changed)),
            "restart_required": any(SETTING[k].applies == "restart" for k in changed)}


def onboarding_complete() -> bool:
    return load_store()["onboarding_complete"]


def mark_onboarding_complete() -> None:
    with _WRITE_LOCK:
        store = load_store(strict=True)
        store["onboarding_complete"] = True
        save_store(store)


def first_run(resolved: "dict | None" = None) -> bool:
    """Show onboarding? Not once it has been completed, and not on an install
    that already has a service key from anywhere -- the mandir PC's .env."""
    if onboarding_complete():
        return False
    resolved = resolve() if resolved is None else resolved
    return not (resolved["SARVAM_API_KEY"]["is_set"] or resolved["GEMINI_API_KEY"]["is_set"])


def public_view() -> dict:
    """GET /api/settings. Never contains a secret's value."""
    resolved = resolve()
    items = []
    for s in SETTINGS:
        r = resolved[s.key]
        items.append({
            "key": s.key, "group": s.group, "label": s.label, "help": s.help,
            "type": s.type,
            "value": None if s.secret else r["value"],
            "is_set": bool(r["is_set"]),
            "default": None if s.secret else s.default,
            "source": r["source"],
            "secret": s.secret,
            "advanced": s.advanced,
            "applies": s.applies,
            "choices": ([{"value": v, "label": label} for v, label in s.choices]
                        if s.choices else None),
            "min": s.min, "max": s.max, "min_exclusive": s.min_exclusive,
            "step": s.step, "unit": s.unit,
            "visible_when": s.visible_when,
        })
    return {"groups": GROUPS, "settings": items, "restart_pending": restart_pending()}


def secret_value(key: str) -> "str | None":
    """The value in use for one secret, for a key test. Never log it."""
    s = SETTING[key]
    assert s.secret
    env = env_value(key)
    if env is not None:
        return env.strip()
    if key in _APPLIED:
        return _APPLIED[key]
    where = load_store()["secrets"].get(key)
    return _secret_get(key, where) if where else None


# ─────────────────────────────────────────────────────────────────────────────
# Import from an existing install
# ─────────────────────────────────────────────────────────────────────────────

_IMPORT_FILES = ("rules.json", "outputs.json", "glossary.json", "overlay-gate.json")


def _rule_set(path: Path) -> "set[tuple] | None":
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        return {(r.get("pattern"), r.get("replacement"), bool(r.get("regex", False)),
                 bool(r.get("enabled", True))) for r in data.get("rules", [])}
    except Exception:
        return None


def _untouched_seed(name: str, dst: Path) -> bool:
    """True when `dst` is still what this install made on its own first run, so
    importing over it loses nothing a person typed."""
    try:
        if name == "glossary.json":
            src = resources_dir() / "glossary.json"
            return src.is_file() and src.read_bytes() == dst.read_bytes()
        if name == "rules.json":
            starter = _rule_set(resources_dir() / "rules.starter.json")
            return starter is not None and _rule_set(dst) == starter
        if name == "outputs.json":
            feeds = json.loads(dst.read_text(encoding="utf-8")).get("feeds", [])
            return all(not str(f.get("stream_key") or "").strip() for f in feeds)
    except Exception:
        return False
    return False


def import_from(path: "str | os.PathLike") -> dict:
    """Bring settings and state files over from an existing install.

    `path` is a folder (a source checkout or another data folder) or a `.env`
    file. Settings already saved here, or set by the environment, are left
    alone; files are copied only when absent here or still exactly as this
    install's first run made them. Returns {"imported", "copied", "skipped"}.
    """
    with _WRITE_LOCK:
        return _import_locked(path)


def _import_locked(path: "str | os.PathLike") -> dict:
    global _FILES_IMPORTED
    src = Path(path).expanduser()
    if not src.exists():
        raise StoreError(f"{src} does not exist")
    src = src.resolve()
    if src.is_dir() and src == data_dir().resolve():
        raise StoreError("that is this install's own data folder")

    raw: dict[str, str] = {}
    env_file = src if src.is_file() else src / ".env"
    if env_file.is_file():
        from dotenv import dotenv_values
        raw.update({k: v for k, v in dotenv_values(env_file).items() if v is not None})
    elif src.is_file():
        raise StoreError(f"{src} is not a .env file")
    other_config = src / CONFIG_FILENAME if src.is_dir() else None
    if other_config is not None and other_config.is_file():
        try:
            other = json.loads(other_config.read_text(encoding="utf-8"))
            for k, v in (other.get("values") or {}).items():
                raw.setdefault(k, v)
        except (OSError, ValueError):
            pass

    imported: list[str] = []
    copied: list[str] = []
    skipped: list[str] = []
    current = resolve()
    to_store: dict[str, Any] = {}
    for key, value in raw.items():
        if isinstance(value, str) and not value.strip():
            continue
        if key not in SETTING:
            if key in REMOVED_SETTINGS:
                skipped.append(f"{key} ({REMOVED_SETTINGS[key]})")
            continue
        if env_locked(key):
            skipped.append(f"{key} (set by the environment here)")
            continue
        if current[key]["source"] == "config":
            skipped.append(f"{key} (already set here)")
            continue
        clean, err = coerce(SETTING[key], value)
        if err:
            skipped.append(f"{key} ({err})")
            continue
        to_store[key] = clean
    if to_store:
        update(to_store)
        imported = sorted(to_store)

    if src.is_dir():
        dest_root = data_dir()
        for name in _IMPORT_FILES:
            s_file = src / name
            if not s_file.is_file():
                continue
            d_file = dest_root / name
            if d_file.exists() and not _untouched_seed(name, d_file):
                skipped.append(f"{name} (already present here)")
                continue
            dest_root.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(s_file, d_file)
            copied.append(name)
        dest_profiles = profiles_dir()
        for sub in (src / "data" / "profiles", src / "profiles"):
            if not sub.is_dir() or sub.resolve() == dest_profiles.resolve():
                continue
            for f in sorted(sub.glob("*.json")):
                d_file = dest_profiles / f.name
                label = f"profiles/{f.name}"
                if d_file.exists():
                    skipped.append(f"{label} (already present here)")
                    continue
                dest_profiles.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(f, d_file)
                copied.append(label)
        if copied:
            _FILES_IMPORTED = True

    return {"imported": imported, "copied": copied, "skipped": skipped}
