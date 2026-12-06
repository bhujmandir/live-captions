#!/usr/bin/env python3
"""
Live captions server — Sarvam-backed streaming STT + translation.

Open http://localhost:8765 in a browser on the host Mac.
Select the audio source (mic / input device / test file), pick a language
direction (gu→en or en→gu), and click Start. Captions appear in real time,
styled for display in ProPresenter, OBS, or any browser overlay.

Usage:
    uv run python live_captions.py              # starts server, open browser
    uv run python live_captions.py --port 9000  # different port
    uv run python live_captions.py --propresenter  # also push to PP messages overlay
    uv run python live_captions.py config list  # settings, and where each comes from
    uv run python live_captions.py --help       # every subcommand

Installed, the same program is `live-captions` (docs/desktop-architecture.md).
"""

import argparse
import asyncio
import base64
import collections
import contextlib
import hashlib
import inspect
import json
import logging
import logging.handlers
import os
import re
import signal
import sys
import tempfile
import time
from pathlib import Path

import aiohttp
from aiohttp import web
from dotenv import load_dotenv

import app_config
from version import VERSION, commit as build_commit

# A source checkout's `.env` still works, and never overrides a real
# environment variable. An installed build has no checkout to find one in;
# it is configured through the app or `live-captions config`.
if not app_config.is_frozen():
    load_dotenv()

LOG_FORMAT      = "%(asctime)s %(levelname)s %(message)s"
LOG_FILENAME    = "live-captions.log"
LOG_RETAIN_DAYS = 14
LOG_DIR_ENV     = "LIVE_CAPTIONS_LOG_DIR"

logging.basicConfig(level=logging.INFO, format=LOG_FORMAT)
log = logging.getLogger("captions")

# Saved settings go into os.environ HERE, before any module constant below is
# read; that is the whole mechanism (app_config.py). `--data-dir` moves the
# store, so it has to be known now, before argparse runs. Only when this file
# is the program: a test or a tool importing it must not have its argv read.
if __name__ == "__main__":
    app_config.set_data_dir(app_config.data_dir_from_argv(sys.argv[1:]))
app_config.apply_to_environ()

# The file handler, once `configure_logging` has placed one. Module-level so a
# second call replaces it instead of stacking a duplicate — every line landing
# twice is how a log stops being read.
_file_handler: "logging.Handler | None" = None


def _log_dir_candidates(log_dir: "str | None") -> "list[Path]":
    """Where to try putting the log, best first.

    An explicit directory (or the environment) is a decision someone made,
    so it gets one attempt and no second-guessing: silently writing
    somewhere else would be worse than no file. Otherwise we walk a chain,
    because the mandir PC is the machine that will one day be locked down
    with the install directory read-only, and a lost log is exactly what
    made the 3 September outage so hard to explain.
    """
    if log_dir:
        return [Path(log_dir)]

    env = os.environ.get(LOG_DIR_ENV)
    if env:
        return [Path(env)]

    # From a checkout, `logs/` next to the code, because whoever is
    # diagnosing already has it open (gitignored). Installed, the per-OS log
    # folder. An overridden data dir keeps its logs inside it.
    out = [app_config.log_dir()]
    local = os.environ.get("LOCALAPPDATA")
    if local:
        out.append(Path(local) / "live-captions" / "logs")
    out.append(Path(tempfile.gettempdir()) / "live-captions-logs")
    return out


def configure_logging(log_dir: "str | None" = None) -> "Path | None":
    """Put the log somewhere that survives the window that started it.

    On 3 September the server ran for 98 minutes doing nothing
    and left NO log, because `basicConfig` alone writes to stderr and
    stderr was a console window nobody kept. The cause had to be
    reconstructed from `explorer.exe` start times. Two later outages the
    same night were diagnosed in seconds — from a redirect someone had
    typed by hand, which lived exactly as long as that one launch.

    Returns the path now being written to, or None if nothing was
    writable. Never raises: a katha with captions and no log beats no
    katha, so a logging fault degrades to console-only and says so.
    """
    global _file_handler

    root = logging.getLogger()
    root.setLevel(logging.INFO)
    fmt = logging.Formatter(LOG_FORMAT)

    # basicConfig() at import normally supplies this. Re-adding it when it is
    # missing matters for the embedded cases (a test, a REPL) where the file
    # is the only handler and a silent console is confusing.
    if not any(isinstance(h, logging.StreamHandler) and not isinstance(h, logging.FileHandler)
               for h in root.handlers):
        console = logging.StreamHandler()
        console.setFormatter(fmt)
        root.addHandler(console)

    if _file_handler is not None:
        root.removeHandler(_file_handler)
        _file_handler.close()
        _file_handler = None

    for d in _log_dir_candidates(log_dir):
        try:
            d.mkdir(parents=True, exist_ok=True)
            path = d / LOG_FILENAME
            # Rotate at midnight rather than by size: "what happened on the
            # 3rd" is the question that gets asked, and a katha PC is never
            # tidied by hand, so an unbounded file is a disk-full outage
            # waiting a year to happen.
            handler = logging.handlers.TimedRotatingFileHandler(
                path, when="midnight", backupCount=LOG_RETAIN_DAYS,
                encoding="utf-8",
            )
            handler.setFormatter(fmt)
            root.addHandler(handler)
            _file_handler = handler
            return path
        except OSError:
            continue

    return None

# ── Ring buffer for the in-browser debug panel ───────────────────────────────
# A logging.Handler appends pipeline-relevant records into a bounded deque
# AND fans them out over the WS bus so the React debug panel renders in
# real time. New WS clients get the current ring as a one-shot snapshot
# on connect (see handle_ws), then receive live `log` events. Only signal
# goes in — HTTP access logs and other framework noise are excluded so
# the panel stays focused on the audio/STT pipeline.
_recent_logs: collections.deque = collections.deque(maxlen=400)

# Populated from main() once the event loop and Broadcaster exist. The
# logging handler is a sync callable invoked from any thread; these two
# refs let it schedule a broadcast back onto the server's loop without
# blocking the caller.
_log_loop:        "asyncio.AbstractEventLoop | None" = None
_log_broadcaster: "Broadcaster | None" = None

_BLOCKED_LOGGERS = {
    "aiohttp.access",
    "aiohttp.server",
    "aiohttp.web",
    "aiohttp.websocket",
    "asyncio",
    "websockets.client",
    "websockets.server",
    "websockets.protocol",
    "urllib3",
}

class _RingHandler(logging.Handler):
    def emit(self, record: logging.LogRecord) -> None:
        if record.name in _BLOCKED_LOGGERS:
            return
        try:
            entry = {
                "t":      record.created,
                "level":  record.levelname,
                "logger": record.name,
                "msg":    record.getMessage(),
            }
            _recent_logs.append(entry)
        except Exception:
            return
        loop, caster = _log_loop, _log_broadcaster
        if loop is None or caster is None:
            return
        # Schedule the broadcast on the loop's thread. We can't await here
        # — emit() is sync, may be called from sounddevice's callback
        # thread or any logger caller. ensure_future inside the
        # threadsafe callback is the standard sync→async bridge.
        try:
            loop.call_soon_threadsafe(_spawn_log_send, caster, entry, loop)
        except RuntimeError:
            pass  # loop already closed during shutdown


# The event loop keeps only weak references to tasks: one nobody holds can be
# collected before it finishes. The sends are held here until they are done.
_log_send_tasks: set = set()


def _spawn_log_send(caster, entry, loop) -> None:
    task = asyncio.ensure_future(caster.send({"type": "log", "record": entry}), loop=loop)
    _log_send_tasks.add(task)
    task.add_done_callback(_log_send_tasks.discard)

_ring = _RingHandler()
_ring.setLevel(logging.INFO)
logging.getLogger().addHandler(_ring)

PP_HOST = os.environ.get("PP_HOST", "127.0.0.1")
PP_PORT = int(os.environ.get("PP_PORT", "49566"))
PP_MESSAGE_NAME = "Live Caption"

# Per-deployment branding. Set in .env; defaults are intentionally neutral so
# out-of-the-box there's no event-specific branding. APP_NAME shows in the
# browser title and operator header; ACCENT_COLOR drives the highlight used
# for buttons and status pills.
APP_NAME     = os.environ.get("APP_NAME",     "Live Captions").strip() or "Live Captions"
ACCENT_COLOR = os.environ.get("ACCENT_COLOR", "#FF8C00").strip() or "#FF8C00"


def _hex_to_hsl_channels(color: str) -> str:
    """Convert `#RRGGBB` (or `RRGGBB`) to space-separated HSL channels
    suitable for a Tailwind theme variable — e.g. `#FF8C00` → `33 100% 50%`.
    Tailwind opacity modifiers like `bg-accent/30` require the channel form
    inside `hsl(var(--accent) / <alpha>)`, so a raw hex won't compose."""
    c = color.lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    try:
        r, g, b = (int(c[i:i+2], 16) / 255 for i in (0, 2, 4))
    except ValueError:
        r, g, b = 1.0, 0.55, 0.0   # orange fallback matches default ACCENT_COLOR
    mx, mn = max(r, g, b), min(r, g, b)
    l = (mx + mn) / 2
    if mx == mn:
        h = s = 0.0
    else:
        d = mx - mn
        s = d / (2 - mx - mn) if l > 0.5 else d / (mx + mn)
        if   mx == r: h = ((g - b) / d + (6 if g < b else 0)) / 6
        elif mx == g: h = ((b - r) / d + 2) / 6
        else:         h = ((r - g) / d + 4) / 6
    return f"{round(h * 360)} {round(s * 100)}% {round(l * 100)}%"


ACCENT_HSL = _hex_to_hsl_channels(ACCENT_COLOR)

# ── Language matrix ──────────────────────────────────────────────────────────
# Every source language Sarvam Saaras v3 accepts (per its SDK Literal), plus
# the native-script name shown to the operator. Used by the JS dropdowns and
# the server-side mode/model derivation. Codes are exactly what Sarvam expects
# (e.g. od-IN for Odia, not or-IN). Mayura/sarvam-translate uses the same
# codes for target_language_code.
SARVAM_LANGS: list[tuple[str, str]] = [
    ("en-IN",  "English"),
    ("hi-IN",  "Hindi  हिन्दी"),
    ("bn-IN",  "Bengali  বাংলা"),
    ("gu-IN",  "Gujarati  ગુજરાતી"),
    ("kn-IN",  "Kannada  ಕನ್ನಡ"),
    ("ml-IN",  "Malayalam  മലയാളം"),
    ("mr-IN",  "Marathi  मराठी"),
    ("od-IN",  "Odia  ଓଡ଼ିଆ"),
    ("pa-IN",  "Punjabi  ਪੰਜਾਬੀ"),
    ("ta-IN",  "Tamil  தமிழ்"),
    ("te-IN",  "Telugu  తెలుగు"),
    ("as-IN",  "Assamese  অসমীয়া"),
    ("ur-IN",  "Urdu  اردو"),
    ("ne-IN",  "Nepali  नेपाली"),
    ("kok-IN", "Konkani  कोंकणी"),
    ("ks-IN",  "Kashmiri  कॉशुर"),
    ("sd-IN",  "Sindhi  सिन्धी"),
    ("sa-IN",  "Sanskrit  संस्कृतम्"),
    ("sat-IN", "Santali  ᱥᱟᱱᱛᱟᱲᱤ"),
    ("mni-IN", "Manipuri  মৈতৈ"),
    ("brx-IN", "Bodo  बर'"),
    ("mai-IN", "Maithili  मैथिली"),
    ("doi-IN", "Dogri  डोगरी"),
]
SARVAM_LANG_CODES: set[str] = {code for code, _ in SARVAM_LANGS}
_SARVAM_LANG_NAME: dict[str, str] = {code: name for code, name in SARVAM_LANGS}

def langname(code: str) -> str:
    """Display name for a Sarvam lang code — falls back to the code itself
    if it's unknown so labels never crash. Used for seeding default feeds
    and any future log-friendly rendering on the server side."""
    raw = _SARVAM_LANG_NAME.get(code, code)
    # Drop the native-script tail for clean log lines: "Gujarati  ગુજરાતી" → "Gujarati"
    return raw.split("  ")[0] if "  " in raw else raw

# ── Sarvam Saaras model list ─────────────────────────────────────────────────
# Every Saaras STT model the settings UI may offer. Defined once, here —
# /api/config hands this same list to the React settings dropdown, and the
# session-start path validates against it, so the server and the UI cannot
# drift apart the way a hardcoded <option> list and a hardcoded server
# default previously could.
#
# Verified against Sarvam's live docs and the installed sarvamai SDK
# (2026-08-31; SpeechToTextStreamingModel = Literal["saaras:v3", "saaras:v4"]
# on the exact `speech_to_text_streaming.connect()` call this app makes):
#   saaras:v4   — the default; current generation, adds Global English on
#                 top of the same 22-Indic-language coverage as v3
#   saaras:v3   — the fallback, still supported
#
# v4 is the default because it was measured on the same katha recording as v3
# (`tools/replay_audio.py --model`). Sarvam's model page says WebSocket live
# captions "still run on Saaras v3"; that is stale — v4 connects on this path
# and is really served, because its transcripts differ from v3's in ways v3
# does not produce. It ends every final with a full stop where v3 ended 70 of
# 99, so more captions release on the assembler's punctuation rule instead of
# waiting out the quiet timer: median hold 0.91s → 0.00s.
#
# The ORDER below is a default too: the operator UI swaps a stored model it no
# longer knows for the first entry.
#
# Two models are deliberately absent, both for the same reason — selecting
# either one fails the connection, and a katha is a live event where an
# operator picking the wrong entry from a dropdown means no captions in
# front of a full hall:
#   saaras:v2   — withdrawn by the vendor.
#   saaras:v2.5 — not withdrawn, but not reachable from here. It exists only
#                 on Sarvam's separate `speech_to_text_translate_streaming`
#                 client, which this app never calls. Offering it labelled
#                 as broken was considered and rejected: a label does not
#                 stop a tired operator at 6am, and there is no case where
#                 choosing it is the right answer.
SARVAM_MODELS: list[dict[str, str]] = [
    {"id": "saaras:v4", "label": "saaras:v4 (default — latest, faster)"},
    {"id": "saaras:v3", "label": "saaras:v3 (previous — fallback)"},
]
SARVAM_MODEL_IDS: set[str] = {m["id"] for m in SARVAM_MODELS}
DEFAULT_SARVAM_MODEL = "saaras:v4"

# Per-deployment direction defaults — set in .env so a fresh deploy lands on
# the org's most-common direction without operator setup. This fork's own
# default is pinned to the katha's actual, fixed direction (Gujarati spoken
# → English captions) rather than the generic en-IN/en-IN fallback, so a
# first-ever boot (no .env override, no browser localStorage yet) never
# lands on a guessed/wrong direction.
DEFAULT_SOURCE_LANG = os.environ.get("DEFAULT_SOURCE_LANG", "gu-IN").strip() or "gu-IN"
DEFAULT_TARGET_LANG = os.environ.get("DEFAULT_TARGET_LANG", "en-IN").strip() or "en-IN"
if DEFAULT_SOURCE_LANG not in SARVAM_LANG_CODES:
    DEFAULT_SOURCE_LANG = "en-IN"
if DEFAULT_TARGET_LANG not in SARVAM_LANG_CODES:
    DEFAULT_TARGET_LANG = "en-IN"

SARVAM_TRANSLATE_URL = "https://api.sarvam.ai/translate"

# ── Keep-alive through gated silence ─────────────────────────────────────
# Sarvam closes a connection that has received nothing for 60 s. The client
# silence gate (see sarvam_loop) stops sending 1.5 s after the last loud
# audio, so any pause longer than about a minute — a musical item, a reading,
# a break — used to end the session outright. The reconnect that followed was
# the expensive part: its backoff can reach 8 s, so the connection came back
# during the opening words of the next passage, and repeated teardowns across
# one long silence risk the rate limiter refusing to let us back in at all.
#
# A frame of digital silence every SARVAM_KEEPALIVE_SEC stops the teardown
# happening. Digital silence rather than the room noise the gate just
# rejected, so there is still nothing to transcribe and the gate's purpose —
# not paying for an empty room — is untouched.
#
# MEASURED 2026-08-31 against the live endpoint, and it does not match the
# assumption above. Five idle sessions were opened, spoken to briefly, then
# sent nothing: four survived three minutes; one died at 50s with
# "1011 internal error — keepalive ping timeout". There is no reliable 60s
# idle timeout. The one real failure was the WebSocket protocol ping: this
# client pings every 20s (the library default — the vendor SDK passes no ping
# settings), the service does not answer while idle, and OUR side hangs up.
#
# The keep-alive is kept, and defaults ON, for three reasons that survive that
# correction: it is proven harmless (30s of pure digital silence returned zero
# captions, three trials, so it cannot put invented text on a temple screen);
# it costs 14 frames per five-minute pause against a ~600-frame alternative;
# and across 28 hours of live event a rare fault is a certainty. It is
# insurance, NOT a fix for the cause above — honest reconnection is what
# actually covers that. Set SARVAM_KEEPALIVE=off to disable it entirely.
# Named "assumed", not "the" idle timeout, deliberately: the measurement above
# found no reliable timeout at all. This is the pessimistic figure the
# keep-alive interval is sized against, so that the interval stays small
# whatever the true threshold turns out to be. Do not restate it as a vendor
# fact — in a comment, in .env.template, or to an operator.
ASSUMED_IDLE_TIMEOUT_SEC = 60.0
KEEPALIVE_ENABLED = os.environ.get("SARVAM_KEEPALIVE", "on").strip().lower() \
    not in {"0", "off", "false", "no"}


# Half the idle window is the widest interval that still defends it. A
# keep-alive can only leave on an audio frame that has arrived, so the gap
# Sarvam actually sees is the interval plus up to one frame, plus whatever
# the network adds; and an interval of half the window survives losing a beat
# entirely. Anything wider is margin we would only discover we needed live.
MAX_KEEPALIVE_SEC = ASSUMED_IDLE_TIMEOUT_SEC / 2


def _resolve_keepalive_sec(value, fallback: float) -> float:
    """The configured interval if it defends the idle window, else `fallback`.

    A value past `MAX_KEEPALIVE_SEC` leaves too little margin to be worth
    trusting, and a non-positive one would send a frame for every frame of
    silence. Neither is accepted silently — a deployment that mistyped this
    would otherwise look configured while still dropping the session during a
    long pause.
    """
    try:
        secs = float(value)
    except (TypeError, ValueError):
        secs = 0.0
    if 0 < secs <= MAX_KEEPALIVE_SEC:
        return secs
    log.warning(f"Keep-alive interval {value!r} ignored — must be > 0 and <= "
                f"{MAX_KEEPALIVE_SEC:.0f}s; using {fallback:.0f}s")
    return fallback


def _resolve_force_flush_sec(value, name: str = "force_flush_sec") -> float:
    """`sarvam.force_flush_sec` (or another opt-in seconds knob named `name`)
    from a start payload: seconds, or 0 for off.

    Anything that is not a positive number is off, with a warning. A negative
    value once read as "on" in one place and "off" in another, and flushed on
    every frame of speech; a typo must not stop the start either.
    """
    if value in (None, "", 0):
        return 0.0
    try:
        sec = float(value)
    except (TypeError, ValueError):
        log.warning(f"{name}={value!r} is not a number; it is off")
        return 0.0
    if sec <= 0:
        log.warning(f"{name}={value!r} is not positive; it is off")
        return 0.0
    return sec


KEEPALIVE_SEC = _resolve_keepalive_sec(
    os.environ.get("SARVAM_KEEPALIVE_SEC", 20.0), 20.0)


# Indic → English normally takes Saaras's one-call translate mode: the audio
# goes in and English comes out. It is the fastest path and it is what runs by
# default — but it NEVER returns what was actually said. Measured at the mandir
# on 2026-08-31: 24 finals recorded, zero characters of Gujarati in any of them.
#
# That matters beyond bookkeeping. Without the source text you cannot tell a
# mishearing from a mistranslation, cannot build a correction rule for a name
# that came out wrong, and cannot compare one translator against another —
# because you have nothing to feed the second one.
#
# Setting this forces the two-hop path that already exists for other language
# pairs: Saaras transcribes in Gujarati, then Mayura translates that text. Both
# halves are then recorded. It costs one extra API call per line and some
# latency, which is why it is not the default.
RECORD_SOURCE_TEXT = os.environ.get("SARVAM_RECORD_SOURCE", "").strip().lower() \
    in {"1", "on", "true", "yes"}


# ── Sentence-mode configuration ──────────────────────────────────────────
# Defaults chosen for a katha: the screen is read, not conversed with, so a
# whole sentence a little late beats half a sentence promptly. Every value is
# an env var so the mandir can be re-tuned on the day without a code change;
# CAPTION_SENTENCE_MODE=off restores the old per-utterance behaviour exactly.

def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, "").strip() or default)
    except (TypeError, ValueError):
        log.warning(f"{name}: not a number, using {default}")
        return default


SENTENCE_MODE = (os.environ.get("CAPTION_SENTENCE_MODE", "on").strip().lower()
                 not in {"0", "off", "false", "no"})
# Hard ceiling on how stale a caption may be. A speaker in full flow yields
# neither punctuation nor a pause, and the hall still needs words.
SENTENCE_MAX_WAIT_SEC = _env_float("CAPTION_SENTENCE_MAX_WAIT_SEC", 8.0)
# The speaker has stopped; waiting longer buys nothing. 2.5s, not the 1.2s
# first guessed: on a real reading the median gap BETWEEN segments of one
# continuous sentence was 1.5s, so a 1.2s threshold released mid-sentence
# almost every time. Pauses between actual sentences ran 4.5s and up.
SENTENCE_QUIET_SEC    = _env_float("CAPTION_SENTENCE_QUIET_SEC", 2.5)
# Never let one caption become a wall of text on the screen.
#
# 180, not the 220 first guessed. 220 characters is roughly 35-40 words, which
# needs about 13 seconds to read and is given about 4 — captions arrive every
# ~4.0s on this speaker. The old ceiling permitted captions that were
# mathematically unreadable before being replaced, and no display timer can
# fix that; only a shorter caption can.
#
# 180 is about FOUR DISPLAYED LINES, not two.
#
# 🔴 The "about 90 characters fit one line" figure this was first justified by
# is wrong for the shipped layout. Measured in Chrome against the default
# 1280px area at 56px: 51 characters per line, so two lines hold about 102.
# The 90 came from the mandir PC's own layout and was applied to a different
# one without checking.
#
# The overlay now SPLITS a caption that does not fit into successive LINES
# rather than truncating it, so this is no longer a clipping ceiling. What it
# still bounds is how long one caption can occupy the screen: at 51 characters
# a line, 180 is about four lines, and with two on screen at a time that is
# two full screens — roughly 8 seconds at the ~1.9s line cadence. A caption
# much longer than that would still be scrolling through when the next several
# have been spoken.
#
# It also bounds what one drop costs. The queue drops a caption WHOLE rather
# than beheading it (see docs/how-it-works.md), so this ceiling is also the largest
# amount of speech a single drop can take from the hall.
#
# ⚠️ Raising this re-opens the fault. It is a READABILITY ceiling, not a
# storage one — the constraint is the sabha's eyes, not the wire.
#
# The default is a NAMED constant, not a literal in the call, so a test can
# assert the shipped value. Reading it back through _env_float() would only
# re-state the default the test itself passed in — a check reporting what was
# asked for rather than what happened, which is the exact disease that has
# already cost this project a mid-katha hour.
SENTENCE_MAX_CHARS_DEFAULT = 180
SENTENCE_MAX_CHARS    = int(_env_float("CAPTION_SENTENCE_MAX_CHARS", SENTENCE_MAX_CHARS_DEFAULT))
# A full stop under this many words is treated as a VAD artefact, not a
# sentence end. See the note in SentenceAssembler.add().
SENTENCE_MIN_WORDS    = int(_env_float("CAPTION_SENTENCE_MIN_WORDS", 5))
# How often the timer checks whether a held sentence has come due. Cheap, and
# it bounds the error on the two time-based releases above.
# How long a closing session waits for queued captions to be published.
SENTENCE_DRAIN_SEC    = _env_float("CAPTION_SENTENCE_DRAIN_SEC", 10.0)
# How long the receive side waits for the socket to go quiet AFTER the audio
# has ended and we have flushed. It is an IDLE window, not a total budget:
# every message that arrives resets it, so a service still sending trailing
# transcripts is never cut off mid-sentence — only a service that has gone
# silent without closing is.
#
# It exists because that is exactly what one did. Replaying five minutes of
# katha, the audio ended at 21:17:37 and the socket sat there sending
# nothing and closing nothing until 23:43:33 — 2h26m — when TCP finally gave
# up with "no close frame received or sent". The keepalive did not save it:
# `_widen_sarvam_ws_ping_timeout` was in force, so either the service answered
# pings for two and a half hours while sending no data, or the ping machinery
# is not doing what we believe. Both are worth knowing, and neither is a
# reason to keep waiting.
#
# Five seconds is generous against what a healthy session needs: the same
# audio on saaras:v4 drained and closed 0.76s after the audio ended. A
# trailing transcript that has not arrived in five seconds is not coming, and
# a caption released by shutdown decides nothing anyway.
SOCKET_DRAIN_SEC     = _env_float("CAPTION_SOCKET_DRAIN_SEC", 5.0)
# And an absolute ceiling on the same wait, because the window above re-arms
# on every message: a socket sending something — anything — every four
# seconds would hold the session open forever while satisfying the idle
# check. Nothing observed does that, which is exactly why it is worth
# bounding; the 2h26m hang was also nothing we had observed. A minute is
# far longer than any real trailing transcript and far shorter than 2h26m.
SOCKET_DRAIN_MAX_SEC = _env_float("CAPTION_SOCKET_DRAIN_MAX_SEC", 60.0)


def derive_pipeline(source: str, target: str) -> dict:
    """Given a (source, target) lang pair, decide the Sarvam pipeline:

    * `source == target`  →  Saaras transcribe (no Mayura)
    * `target == en-IN` and source is Indic  →  Saaras translate-mode (1 call)
    * everything else  →  Saaras transcribe in source + Mayura source→target

    Returns:
      {
        "sarvam_mode":       "translate" | "transcribe",
        "sarvam_lang":       <source>,
        "saaras_output_lang":<lang the Saaras transcript will be in>,
        "needs_translation": bool,   # a separate translate step is required
      }
    """
    if source == target:
        return {"sarvam_mode": "transcribe", "sarvam_lang": source,
                "saaras_output_lang": source, "needs_translation": False}
    # Gemini Live as the speech service. Its mode, not the translator setting,
    # decides the shape: "translate" hands back finals already in the target
    # language (one hop, nothing left to translate — so the source text never
    # exists, whatever SARVAM_RECORD_SOURCE says); "transcribe" hands back the
    # source and the ladder translates it. The keys keep their Sarvam names
    # because every caller reads them; they describe the speech link's output.
    if SPEECH_SERVICE == "gemini":
        if GEMINI_LIVE_MODE == "translate":
            return {"sarvam_mode": "translate", "sarvam_lang": source,
                    "saaras_output_lang": target, "needs_translation": False}
        return {"sarvam_mode": "transcribe", "sarvam_lang": source,
                "saaras_output_lang": source, "needs_translation": True}
    # The one-call shortcut asks Saaras to translate as it transcribes, so
    # the source text never exists. That is fine for Sarvam's own translator
    # and useless for any other: an external translator has nothing to work
    # from. So choosing one puts us on the two-hop path, exactly as asking
    # to record the source does.
    external = TRANSLATOR != "sarvam"
    if target == "en-IN" and source != "en-IN" \
            and not RECORD_SOURCE_TEXT and not external:
        return {"sarvam_mode": "translate", "sarvam_lang": source,
                "saaras_output_lang": "en-IN", "needs_translation": False}
    return {"sarvam_mode": "transcribe", "sarvam_lang": source,
            "saaras_output_lang": source, "needs_translation": True}


# Mayura (default model) covers EN ↔ 10 Indic. sarvam-translate covers the
# full 22 Indic set. Pick the wider model when either side falls outside
# Mayura's set so exotic pairs (e.g. Sanskrit ↔ Manipuri) still translate.
MAYURA_LANGS: frozenset[str] = frozenset({
    "en-IN", "hi-IN", "bn-IN", "gu-IN", "ta-IN", "te-IN",
    "kn-IN", "ml-IN", "mr-IN", "pa-IN", "od-IN",
})

def mayura_model_for(source: str, target: str) -> str | None:
    if source in MAYURA_LANGS and target in MAYURA_LANGS:
        return None  # Sarvam's default = Mayura, best quality for these
    return "sarvam-translate"


# ── Sentence assembly ────────────────────────────────────────────────────
#
# Saaras emits one "final" per VAD segment, not per sentence. A speaker who
# draws breath mid-sentence produces two finals that are each a fragment.
# Translating a fragment is where the English goes wrong, and Gujarati makes
# it worse than most: it is verb-final, so a fragment that stops before the
# verb has no predicate in it at all and the translator has to guess one.
#
# So we hold fragments until they look like a whole sentence, then translate
# once. That trades latency for sense — a deliberate trade for a katha, where
# the screen is read, not conversed with. Four things end the wait:
#
#   1. terminal punctuation      — the sentence closed itself
#   2. a quiet gap               — the speaker stopped; waiting buys nothing
#   3. the total-wait cap        — a speaker in full flow yields neither of
#                                  the above, and the hall still needs words
#   4. the character cap         — never let one caption become a wall
#
# 2 and 3 are what keep it live: staleness is bounded even if the speaker
# never pauses and Saaras never punctuates.

# A closing bracket or quote may follow the stop, so look past those. A bare
# digit before the stop (a decimal, "3.5") is not a sentence end.
_SENTENCE_END_RE = re.compile(r'[.!?।॥][)\]"\'\u201d\u2019]*\s*$')


class SentenceAssembler:
    """Buffers Saaras finals until they form a whole sentence.

    Every method returns either a sentence that is ready to translate, or
    None. It holds no clock of its own — the caller passes `now`, which is
    what lets the tests drive five minutes of katha in a millisecond.

    When `enabled` is False every fragment passes straight through, which is
    exactly the old per-utterance behaviour. That is the revert path: one
    env var, no code change, usable at 6am on the day.
    """

    # Defaults match the module constants, which were measured on a real
    # reading (see CAPTION_SENTENCE_* in docs/how-it-works.md). Constructing one
    # directly must not resurrect the values that measurement disproved.
    def __init__(self, *, max_wait_sec: float = 8.0, quiet_sec: float = 2.5,
                 max_chars: int = 220, min_words: int = 5,
                 enabled: bool = True) -> None:
        self.max_wait_sec = float(max_wait_sec)
        self.quiet_sec    = float(quiet_sec)
        self.max_chars    = int(max_chars)
        self.min_words    = int(min_words)
        self.enabled      = bool(enabled)
        self._parts: list[str] = []
        self._first_at: float  = 0.0
        self._last_at: float   = 0.0
        # When the sentence last released began and ended arriving, as
        # (first fragment, last fragment). Read by the caller straight after
        # a release, for the per-caption timing line: how long the words were
        # held here is one of the four places a caption's lateness comes from.
        self.last_span: tuple[float, float] = (0.0, 0.0)

    @property
    def pending(self) -> bool:
        return bool(self._parts)

    def _take(self) -> str:
        out = " ".join(self._parts)
        self.last_span = (self._first_at, self._last_at)
        self._parts.clear()
        return out

    def add(self, text: str, now: float) -> str | None:
        """Feed one Saaras final in. Returns a sentence when one is ready."""
        frag = " ".join((text or "").split())
        if not frag:
            return None
        if not self.enabled:
            self.last_span = (now, now)
            return frag
        if not self._parts:
            self._first_at = now
        self._parts.append(frag)
        self._last_at = now
        joined = " ".join(self._parts)
        # Punctuation alone is not evidence of a sentence. Saaras punctuates
        # a VAD segment: measured on a real Vachanamrut reading, 90 of 138
        # segments ended in a full stop and 49 of those were two words or
        # fewer. Releasing on the stop alone would leave the fragmentation
        # exactly as it was. Below the word floor the clock decides instead.
        if _SENTENCE_END_RE.search(joined) and len(joined.split()) >= self.min_words:
            return self._take()
        if len(joined) >= self.max_chars:
            return self._take()
        if now - self._first_at >= self.max_wait_sec:
            return self._take()
        return None

    def due(self, now: float) -> str | None:
        """Called on a timer. Releases a held sentence once the speaker has
        gone quiet, or once the total-wait cap is reached. Without this the
        last fragment before a pause would sit unshown until the speaker
        happened to say something else."""
        if not self.enabled or not self._parts:
            return None
        if now - self._first_at >= self.max_wait_sec:
            return self._take()
        if now - self._last_at >= self.quiet_sec:
            return self._take()
        return None

    def flush(self) -> str | None:
        """Release whatever is held, unconditionally — called when the
        session ends, so the last words of the katha are never swallowed."""
        if not self.enabled or not self._parts:
            return None
        return self._take()


def yt_lang_from_sarvam(code: str) -> str:
    """YouTube CC's `lang=` URL param accepts BCP-47; the primary subtag
    (en, gu, hi, …) is most broadly recognised on YouTube. Strip the
    region from "en-IN" → "en"."""
    return (code or "en").split("-")[0] or "en"


# 🔴 NEVER open the input device in exclusive mode.
#
# On Windows this tool shares one physical input with whatever else is using
# it — at the mandir, vMix holds the mixer feed on `Line In` through WASAPI in
# SHARED mode, and shared-mode capture alongside it is proven to work.
# `sd.InputStream(...)` with no `WasapiSettings` is shared, which is why it
# does. Do not add `extra_settings=sd.WasapiSettings(exclusive=True)`, and do
# not accept a "fix" that does.
#
# Demonstrated on the live machine 2026-08-31: an exclusive-mode open SUCCEEDS,
# and in succeeding it takes the device away from vMix. vMix's audio goes
# silent, its input keeps reporting `Running` with no error anywhere, restarting
# the input does not rebind it, and killing the offending process does not
# release it. **It takes a full vMix restart to recover** — which mid-katha
# means the hall and the stream lose all audio, not just captions.
#
# The failure is silent, survives the process that caused it, and vMix's own
# status lies about it. Exclusive mode is a footgun with no upside here.

# ── Device listing ────────────────────────────────────────────────────────────

def list_audio_devices() -> list[dict]:
    """Input devices, each labelled with the host API that reaches it.

    Windows exposes the same physical input several times, once per host API,
    under an IDENTICAL name. The mandir PC lists "Line In (Realtek(R) Audio)"
    four times — and at the 16 kHz this tool captures at, two of those four do
    not work: WASAPI refuses any rate but the endpoint's own 48 kHz mix format,
    and WDM-KS opens without error and then delivers no frames at all, which is
    worse. MME and DirectSound both work.

    So an operator picking by name alone has a one-in-four chance of choosing a
    dead entry and concluding the mixer feed is broken — five minutes before a
    katha, with a full hall. Appending the host API is what makes the four
    distinguishable, and `works_at_16k` says outright which ones to avoid
    rather than leaving it to be discovered live.

    `deviceName` is the name alone, as the driver reports it: what a start by
    name matches (see `resolve_device`). `default` marks the system default
    input, the one entry a page with nothing remembered may preselect.
    """
    import sounddevice as sd
    hostapis = sd.query_hostapis()
    try:
        default_input = int(sd.default.device[0])
    except Exception:
        default_input = -1
    devices = []
    for i, d in enumerate(sd.query_devices()):
        if d["max_input_channels"] <= 0:
            continue
        api = ""
        try:
            api = hostapis[d["hostapi"]]["name"]
        except Exception:
            pass
        # Ask the driver rather than guessing from the API name — this is the
        # same check that fails at capture time, asked early enough to warn.
        works = True
        try:
            sd.check_input_settings(device=i, samplerate=16000,
                                    channels=1, dtype="int16")
        except Exception:
            works = False
        devices.append({
            "id": str(i),
            "name": f"{d['name']} — {api}" if api else d["name"],
            "deviceName": d["name"],
            "default": i == default_input,
            "channels": d["max_input_channels"],
            "hostApi": api,
            "worksAt16k": works,
        })
    return devices


def resolve_device(devices: list[dict], name: str, host_api: str = "",
                   index: str | int | None = None) -> dict | None:
    """The entry of `devices` (as `list_audio_devices` lists them) that a
    start by `name` captures from, or None when today's list has no such name.

    The name matches the driver's exactly, and so does the host API when one
    is given. Where the list has the name more than once, the entry at `index`
    goes first (the operator page sends the number of the one chosen, to tell
    two identical inputs apart), then an entry that works at 16 kHz, then the
    lowest index. An `index` that is not one of these entries counts for
    nothing: a device of another name is never the answer. In katha week a
    start that missed the hall's Line In landed on a silent Stereo Mix.
    """
    matches = [d for d in devices if d.get("deviceName") == name
               and (not host_api or d.get("hostApi") == host_api)]
    # Stable, so equal entries keep the driver's index order.
    matches.sort(key=lambda d: (index is None or d.get("id") != str(index),
                                d.get("worksAt16k") is False))
    return matches[0] if matches else None


def no_device_named(name: str, host_api: str = "") -> str:
    """What a start by a name that `resolve_device` cannot find answers."""
    where = f" under {host_api}" if host_api else ""
    return f"No input device named {name!r}{where}. Nothing started."


# ── Re-reading the device list ────────────────────────────────────────────────
#
# PortAudio reads the system's device list once, when it initialises, which is
# at import. An input plugged in, disabled or re-enabled after the server
# started is listed as it was: a start by its name would be refused for the
# whole katha, or would open an index that is no longer that device, until a
# server restart. Re-initialising PortAudio re-reads the list. It must never
# happen under an open stream or while a capture is starting one (it would
# pull the device out from under it), and the overlay gate asks once a second,
# so it happens at most once every DEVICE_REREAD_MIN_SEC.
#
# `_terminate` / `_initialize` are sounddevice's own (private) calls for
# this; there is no public one.

DEVICE_REREAD_MIN_SEC = 10.0
_open_input_streams = 0


@contextlib.contextmanager
def _input_stream(sd, **kwargs):
    """`sd.InputStream(**kwargs)`, open for the `with`, and counted while it
    is, so `reread_audio_devices` knows not to run."""
    global _open_input_streams
    with sd.InputStream(**kwargs) as stream:
        _open_input_streams += 1
        try:
            yield stream
        finally:
            _open_input_streams -= 1


def reread_audio_devices(state: dict) -> bool:
    """Have PortAudio re-read the system's device list, unless a stream is
    open, a capture is under way, or it did so in the last
    DEVICE_REREAD_MIN_SEC. True if it did.

    `state` is the session state dict; it keeps the time of the last re-read.
    """
    task = state.get("caption_task")
    if _open_input_streams or (task is not None and not task.done()):
        return False
    now = time.time()
    last = state.get("devices_reread_at")
    if last is not None and now - last < DEVICE_REREAD_MIN_SEC:
        return False
    state["devices_reread_at"] = now
    import sounddevice as sd
    try:
        sd._terminate()
    except Exception as e:
        log.warning(f"audio devices: could not re-read the device list: {e!r}")
        return False
    # Terminated, PortAudio lists nothing and opens nothing, so an initialise
    # that fails is tried once more at once rather than in ten seconds.
    for attempt in (1, 2):
        try:
            sd._initialize()
            break
        except Exception as e:
            log.warning(f"audio devices: re-initialising PortAudio failed "
                        f"(attempt {attempt}): {e!r}")
    else:
        state["devices_reread_at"] = None   # the next ask tries again
        return False
    log.info("audio devices: re-read the device list from the system")
    return True


# ── Audio generators ──────────────────────────────────────────────────────────

async def audio_from_file(path: str, max_seconds: float | None, chunk_ms: int = 500):
    import numpy as np
    import soundfile as sf
    from scipy.signal import resample_poly
    from math import gcd

    data, sr = sf.read(path, dtype="int16", always_2d=False)
    if data.ndim > 1:
        data = data.mean(axis=1).astype(np.int16)
    if max_seconds:
        data = data[: int(sr * max_seconds)]
    if sr != 16000:
        g = gcd(sr, 16000)
        data = resample_poly(data.astype("float32"), 16000 // g, sr // g)
        data = data.clip(-32768, 32767).astype(np.int16)
        sr = 16000
    samples = int(sr * chunk_ms / 1000)
    t0 = time.time()
    for i in range(0, len(data), samples):
        yield data[i : i + samples].tobytes(), time.time()
        nxt = t0 + (i + samples) / sr
        await asyncio.sleep(max(0.0, nxt - time.time()))


async def audio_from_device(device_id: str | None, chunk_ms: int = 500,
                            state: dict | None = None):
    """Capture from an input device.

    `state` is the session state dict, and is written to purely so
    `/api/overlay-status` can report the drop count from outside. The
    warning below is the only other place this number surfaces, and a log
    line on an unattended mandir PC is not something anyone reads mid-katha.
    """
    import numpy as np
    import sounddevice as sd

    dev = int(device_id) if device_id and device_id.isdigit() else device_id
    sr, n = 16000, int(16000 * chunk_ms / 1000)
    # maxsize 8 × 500 ms = 4 s buffer. Big enough to ride out brief network
    # hiccups, small enough that recovery doesn't introduce permanent caption
    # lag. On overflow we drop the OLDEST chunk — stale audio is useless for
    # STT, the freshest matters most.
    q: asyncio.Queue = asyncio.Queue(maxsize=8)
    loop = asyncio.get_running_loop()
    drops = {"count": 0, "last_warn": 0.0}
    # Audio-level stats updated from the PortAudio thread, read from the
    # asyncio loop. Lets the operator see at a glance whether the mic is
    # actually producing sound (peak ~0 = silent / wrong device / muted).
    stats = {"peak": 0.0, "rms_sum": 0.0, "n": 0}

    def _enqueue(item):
        try:
            q.put_nowait(item)
        except asyncio.QueueFull:
            try:
                q.get_nowait()
            except asyncio.QueueEmpty:
                pass
            try:
                q.put_nowait(item)
            except asyncio.QueueFull:
                return
            drops["count"] += 1
            if state is not None:
                state["capture_queue_drops"] = drops["count"]
            now = time.time()
            if now - drops["last_warn"] > 5:
                log.warning(
                    f"Audio queue full — dropped {drops['count']} chunks "
                    "(Sarvam/network can't keep up). Captions may stall."
                )
                drops["last_warn"] = now

    def cb(indata, frames, t, status):
        samples = indata[:, 0]
        peak = float(abs(samples).max())
        rms  = float(np.sqrt((samples * samples).mean()))
        if peak > stats["peak"]:
            stats["peak"] = peak
        stats["rms_sum"] += rms
        stats["n"] += 1
        pcm = (samples * 32767).clip(-32768, 32767).astype(np.int16).tobytes()
        loop.call_soon_threadsafe(_enqueue, (pcm, time.time()))

    # Separate task so the level log fires even when the consumer (sender →
    # ws.transcribe) is hung. If the generator's body owned the log, a stuck
    # sender would silence the panel and we'd be blind.
    async def _level_logger():
        try:
            while True:
                await asyncio.sleep(2.0)
                n_blocks = stats["n"]
                if n_blocks == 0:
                    log.warning("audio level: NO callbacks from PortAudio in last 2s "
                                "(mic permission denied? device disconnected?)")
                    continue
                avg_rms  = stats["rms_sum"] / n_blocks
                peak_pct = stats["peak"] * 100
                rms_pct  = avg_rms * 100
                # <1% peak  → effectively silent (wrong device / muted / mic perm)
                # 1-5%      → background hum only
                # 5-70%     → speech in the room
                # >70%      → very loud / clipping risk
                tag = ("SILENT" if peak_pct < 1 else
                       "quiet"  if peak_pct < 5 else
                       "ok"     if peak_pct < 70 else
                       "LOUD")
                log.info(f"audio level: peak={peak_pct:4.1f}% rms={rms_pct:4.1f}% [{tag}] "
                         f"({n_blocks} chunks)")
                stats["peak"] = 0.0
                stats["rms_sum"] = 0.0
                stats["n"] = 0
        except asyncio.CancelledError:
            return

    log.info(f"audio: opening device={dev!r} sr={sr} chunk={chunk_ms}ms")
    level_task = asyncio.create_task(_level_logger())
    try:
        with _input_stream(sd, device=dev, samplerate=sr, channels=1,
                           blocksize=n, dtype="float32", callback=cb):
            log.info("audio: stream open — capturing")
            while True:
                yield await q.get()
    finally:
        level_task.cancel()
        try:
            await level_task
        except Exception:
            pass


# ── Audio level monitor (runs when not transcribing) ─────────────────────────

async def audio_monitor_loop(device_id, broadcaster: "Broadcaster", stop_event: asyncio.Event):
    """Capture from the given input device and broadcast peak level events
    every 250 ms. Lets the operator see if the mic is hot before pressing
    Start. Releases the device the moment stop_event is set (called by
    handle_start before kicking off a real transcription session, since
    CoreAudio gives exclusive access and Sarvam's sender needs the device).
    """
    import sounddevice as sd
    import numpy as np

    dev = int(device_id) if device_id and str(device_id).isdigit() else device_id
    sr = 16000
    blocksize = int(sr * 0.05)   # 50 ms callback cadence

    state = {"peak": 0.0}
    def cb(indata, frames, t, status):
        try:
            samples = indata[:, 0]
            p = float(np.abs(samples).max())
            if p > state["peak"]:
                state["peak"] = p
        except Exception:
            pass

    try:
        log.info(f"monitor: opening device={dev!r} sr={sr}")
        with _input_stream(sd, device=dev, samplerate=sr, channels=1,
                           blocksize=blocksize, dtype="float32", callback=cb):
            log.info("monitor: streaming level events")
            while not stop_event.is_set():
                try:
                    await asyncio.wait_for(stop_event.wait(), timeout=0.25)
                    break
                except asyncio.TimeoutError:
                    pass
                try:
                    await broadcaster.send({"type": "level", "peak": state["peak"]})
                except Exception:
                    pass
                state["peak"] = 0.0
    except asyncio.CancelledError:
        raise
    except Exception as e:
        # Common case: device already open by another process, wrong index,
        # or mic permission denied. Surface to the panel so the operator
        # knows the meter isn't going to update.
        log.warning(f"monitor: failed to open device={dev!r}: {e!r}")
        try:
            await broadcaster.send({"type": "level", "peak": 0.0})
        except Exception:
            pass
    finally:
        log.info("monitor: stopped")


# ── ProPresenter ─────────────────────────────────────────────────────────────

async def get_or_create_pp_message(session: aiohttp.ClientSession) -> str | None:
    base = f"http://{PP_HOST}:{PP_PORT}"
    try:
        async with session.get(f"{base}/v1/messages") as r:
            if r.status == 200:
                for msg in (await r.json()).get("messages", []):
                    if msg.get("name") == PP_MESSAGE_NAME:
                        return msg["id"]
        payload = {"name": PP_MESSAGE_NAME, "tokens": [{"name": "text", "text": {"text": "", "size": 48}}]}
        async with session.post(f"{base}/v1/messages", json=payload) as r:
            if r.status in (200, 201):
                return (await r.json()).get("id")
    except Exception as e:
        log.warning(f"ProPresenter: {e}")
    return None


async def push_to_pp(session: aiohttp.ClientSession, msg_id: str, text: str):
    base = f"http://{PP_HOST}:{PP_PORT}"
    try:
        async with session.put(f"{base}/v1/messages/{msg_id}",
                               json={"tokens": [{"name": "text", "text": {"text": text}}]}) as _: pass
        async with session.put(f"{base}/v1/messages/{msg_id}/trigger") as _: pass
    except Exception as e:
        log.debug(f"PP push: {e}")


# ── Broadcaster ───────────────────────────────────────────────────────────────

class Broadcaster:
    def __init__(self):
        self._clients: set[web.WebSocketResponse] = set()

    def add(self, ws):    self._clients.add(ws)
    def remove(self, ws): self._clients.discard(ws)

    async def send(self, msg: dict):
        payload = json.dumps(msg)
        if not self._clients:
            return
        # Send to all clients concurrently with a per-client timeout. A single
        # slow / throttled browser tab (Chrome aggressively throttles background
        # tabs, which can stall a sequential send loop here and back-pressure
        # everything upstream including the Sarvam receive loop) must not
        # affect the others or the upstream STT pipeline.
        async def _one(ws):
            try:
                await asyncio.wait_for(ws.send_str(payload), timeout=0.5)
                return ws, None
            except Exception as e:
                return ws, e
        results = await asyncio.gather(*(_one(c) for c in list(self._clients)))
        for ws, err in results:
            if err is not None:
                self._clients.discard(ws)

    async def close_all(self, timeout: float = 1.0) -> int:
        """Close every open socket with 1001 Going Away; returns how many.

        Without this a stop waits on every open tab, and vMix's overlay holds
        one all day: aiohttp's cleanup waits up to its shutdown timeout for
        handlers still inside `async for _ in ws`, so Quit, an update install or
        `stop-captions` hung for up to a minute or ended in a kill. A surface
        told "going away" reconnects to the next server by itself.
        """
        clients = list(self._clients)
        self._clients.clear()

        async def _close(ws):
            try:
                await asyncio.wait_for(
                    ws.close(code=aiohttp.WSCloseCode.GOING_AWAY,
                             message=b"server shutting down"),
                    timeout=timeout)
            except Exception:
                pass
        await asyncio.gather(*(_close(ws) for ws in clients))
        return len(clients)


# ── YouTube live captions (POST captions to a URL) ────────────────────────────
#
# YouTube's legacy live-caption ingest endpoint, used by OBS / vMix / StreamText
# and friends. URL pattern, body format and behaviour are documented at:
#   https://support.google.com/youtube/answer/3068031  (operator setup only)
#   https://github.com/theowoo/webcaptioner-youtube/blob/master/stream.py
#   https://stackoverflow.com/questions/66143575  (reverse-engineered details)
#
#   POST http://upload.youtube.com/closedcaption?cid=<STREAM_KEY>&seq=<N>&lang=en
#   Content-Type: text/plain
#   Body: "<ISO 8601 UTC timestamp>\n<caption text>\n"
#
# `seq` monotonically increases per session. `cid` is the persistent stream key
# (NOT a per-broadcast id) — same key used in the marquee ProPresenter / Wowza
# RTMP push. The broadcast must have "Closed captions" enabled in YouTube Studio
# with captioning method "POST captions to URL".
#
# Operator-facing semantics of `delay_sec` (= "Caption advance" in the UI):
#   The POST body's wall-clock timestamp is set to
#       body_ts = captured_at - delay_sec
#   where captured_at = wall-clock time we received the FINAL from Sarvam.
#   YouTube anchors the caption to the video frame whose CAPTURE time matches
#   body_ts. Increasing delay_sec anchors the caption EARLIER in the video
#   timeline, which means it appears EARLIER on viewer screens.
#
#   Default ~1.5 s compensates for Sarvam's typical FINAL latency (audio is
#   buffered + VAD + STT processing), so captions land roughly in sync with the
#   spoken words. Increase if captions still feel late on the viewer, decrease
#   (toward 0) if they appear before the words are spoken.
#
#   IMPORTANT: this is NOT a queue-hold timer — there is no "wait N seconds then
#   send". POSTs go out as soon as Sarvam returns; only the body_ts is offset.
#   YouTube buffers ingested captions internally and applies them when the
#   matching video frame plays, so out-of-order or "future" stream delivery is
#   handled by YouTube, not by us.
#
#   ⚠ Naming asymmetry with the Pi sidecar:
#     - YouTube `delay_sec` (here): positive ⇒ caption appears EARLIER on viewer
#       (subtracted from body_ts, anchor moves into the past).
#     - Pi `CAPTIONS_DELAY_SEC` (streaming/pi/captions-sidecar.py): positive ⇒
#       caption appears LATER on screen (queue hold before file write).
#   The two paths control different surfaces (timeline anchor vs render time),
#   so the directions inevitably differ. TODO(post-event): revisit unifying
#   the naming or surfacing both via a single "timeline offset" abstraction.
import datetime as _dt

YT_CC_URL                = "http://upload.youtube.com/closedcaption"
YT_CC_LANG               = "en"
YT_CC_SILENCE_CLEAR_SEC  = 10.0   # blank the on-screen caption after this much silence
YT_CC_QUEUE_MAX          = 64
YT_CC_HTTP_TIMEOUT_SEC   = 5.0


class YouTubeCaptionPusher:
    """Background worker that POSTs live captions to YouTube's CC ingest URL.

    One instance per process, started in main(). FINALs from sarvam_loop are
    `submit()`-ed; the worker drains the internal queue, waits out the
    operator-tuned delay, and POSTs to YouTube. Disabled by default — operator
    flips it on per session via the UI toggle. Failures are logged but never
    kill the worker — that keeps the LED-wall caption path safe even if YT is
    flaky.
    """

    def __init__(self, stream_key: str, broadcaster: "Broadcaster"):
        self.stream_key  = stream_key
        self.broadcaster = broadcaster
        self.enabled     = False
        # YouTube CC language tag, sent as ?lang=… on every POST. Defaults to
        # English; the direction-flip handler calls set_lang() when the
        # operator picks en_gu (target=gu) and back to "en" for gu_en.
        self.lang        = YT_CC_LANG
        # Default 1.5 s ≈ typical Sarvam FINAL latency. See the operator-
        # semantics block above the class for what this number means.
        self.delay_sec   = 1.5
        self._queue: asyncio.Queue = asyncio.Queue(maxsize=YT_CC_QUEUE_MAX)
        self._seq         = 0
        self._sent        = 0
        self._errors      = 0
        self._last_sent_at         = 0.0
        self._last_error_msg       = ""
        self._last_status_at       = 0.0
        self._session: aiohttp.ClientSession | None = None
        self._stop = asyncio.Event()

    @property
    def configured(self) -> bool:
        return bool(self.stream_key)

    def set_lang(self, lang: str) -> None:
        """Update the YouTube CC `lang=` URL param. Called by the direction
        flip handler so a mid-session swap to en_gu (target=gu) lands
        captions on YouTube's Gujarati track, not English. Empty / invalid
        values are ignored — keep whatever was last set."""
        lang = (lang or "").strip().lower()
        if not lang or lang == self.lang:
            return
        log.info(f"YouTube CC: lang {self.lang!r} → {lang!r}")
        self.lang = lang
        # Force a status broadcast next tick so the operator UI reflects
        # the language change (we don't expose lang in status() yet, but
        # this ensures any future surfacing isn't stale).
        self._last_status_at = 0.0

    def configure(self, *, enabled: bool | None = None, delay_sec: float | None = None,
                  stream_key: str | None = None) -> None:
        # Stream key updates land BEFORE the enable check so an operator can
        # paste a key + tick the box in a single POST.
        if stream_key is not None:
            new_key = (stream_key or "").strip()
            if new_key and new_key != self.stream_key:
                tail = new_key[-4:] if len(new_key) >= 4 else "?"
                log.info(f"YouTube CC: stream key updated (…{tail})")
                # On key change, reset session-scoped counters — `seq` must be
                # monotonic per (key, broadcast), so a new key gets a fresh seq.
                self.stream_key = new_key
                self._seq = 0
                self._sent = 0
                self._errors = 0
                self._last_error_msg = ""
        if enabled is not None:
            was = self.enabled
            self.enabled = bool(enabled) and self.configured
            if not was and self.enabled:
                log.info(f"YouTube CC: ENABLED (advance {self.delay_sec:.1f}s)")
            elif was and not self.enabled:
                log.info("YouTube CC: disabled — draining queue")
                # Drain pending captions so flipping back on doesn't replay stale text.
                drained = 0
                while not self._queue.empty():
                    try:
                        self._queue.get_nowait()
                        drained += 1
                    except asyncio.QueueEmpty:
                        break
                if drained:
                    log.info(f"YouTube CC: dropped {drained} pending captions on disable")
        if delay_sec is not None:
            self.delay_sec = max(0.0, float(delay_sec))

    def submit(self, text: str, captured_at: float | None = None) -> None:
        """Enqueue a FINAL for delayed POST. Silent no-op when disabled."""
        if not self.enabled or not text:
            return
        if captured_at is None:
            captured_at = time.time()
        try:
            self._queue.put_nowait((text, captured_at))
        except asyncio.QueueFull:
            # Backpressure indicator: YT POSTs are slower than the speaker.
            # Drop the OLDEST entry to keep recent captions flowing — stale
            # captions help no one.
            try:
                self._queue.get_nowait()
                self._queue.put_nowait((text, captured_at))
                log.warning("YouTube CC: queue full, dropped oldest")
            except (asyncio.QueueEmpty, asyncio.QueueFull):
                pass

    def status(self) -> dict:
        # Expose only the last 4 chars of the stream key — it's a credential
        # and any tab that opens /ws receives this snapshot.
        tail = self.stream_key[-4:] if len(self.stream_key) >= 4 else ""
        return {
            "configured":      self.configured,
            "enabled":         self.enabled,
            "delay_sec":       self.delay_sec,
            "stream_key_tail": tail,
            "sent":            self._sent,
            "errors":          self._errors,
            "seq":             self._seq,
            "queue_size":      self._queue.qsize(),
            "last_sent_at":    self._last_sent_at,
            "last_error":      self._last_error_msg,
        }

    async def stop(self) -> None:
        self._stop.set()

    async def run(self) -> None:
        # The worker is started unconditionally at process boot so an operator
        # who sets the key via the UI mid-session doesn't need a restart. The
        # configured/enabled gates in submit() and at dequeue time keep us idle
        # until both a key is set AND the toggle is on.
        if self.configured:
            key_tail = self.stream_key[-4:] if len(self.stream_key) >= 4 else "?"
            log.info(f"YouTube CC: worker started (key …{key_tail}, off by default)")
        else:
            log.info("YouTube CC: worker started, no stream key yet "
                     "(set YOUTUBE_STREAM_KEY in .env, or paste a key in the operator UI)")
        async with aiohttp.ClientSession() as sess:
            self._session = sess
            try:
                while not self._stop.is_set():
                    # Block on the queue. The wait_for timeout lets us also
                    # service the "post empty caption after 10 s of silence"
                    # path — viewers shouldn't see stale captions during pauses.
                    try:
                        text, captured_at = await asyncio.wait_for(
                            self._queue.get(), timeout=1.0
                        )
                    except asyncio.TimeoutError:
                        await self._maybe_clear_after_silence()
                        await self._maybe_broadcast_status()
                        continue

                    # Toggled off between submit() and dequeue → drop.
                    if not self.enabled:
                        continue
                    # POST immediately. The body_timestamp is computed from
                    # captured_at - delay_sec inside _post(), so the operator's
                    # delay knob shifts WHERE the caption is anchored in the
                    # video timeline, not WHEN we send it.
                    await self._post(text, captured_at=captured_at)
                    await self._maybe_broadcast_status()
            finally:
                self._session = None
                log.info("YouTube CC: worker stopped")

    async def _post(self, text: str, captured_at: float | None = None) -> None:
        """POST one caption line to YouTube.

        body_timestamp = (captured_at - delay_sec) so YouTube anchors the
        caption to the video frame from when the words were (estimated to be)
        spoken — not when we received the Sarvam FINAL. This is what makes
        captions actually sync to the spoken audio for viewers (see
        operator-semantics block on the class).

        For silence-clear posts (text == ""), captured_at is None and we
        anchor at "now" — there's no specific moment of speech to align with.
        """
        self._seq += 1
        seq = self._seq
        if captured_at is None:
            anchor_t = time.time()
        else:
            anchor_t = captured_at - self.delay_sec
        dt = _dt.datetime.fromtimestamp(anchor_t, tz=_dt.timezone.utc)
        ts = dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{int(dt.microsecond / 1000):03d}"
        body = (ts + "\n" + text + "\n").encode("utf-8")
        params = {"cid": self.stream_key, "seq": str(seq), "lang": self.lang}
        try:
            async with self._session.post(
                YT_CC_URL, params=params, data=body,
                headers={"Content-Type": "text/plain"},
                timeout=aiohttp.ClientTimeout(total=YT_CC_HTTP_TIMEOUT_SEC),
            ) as resp:
                if resp.status == 200:
                    self._sent += 1
                    self._last_sent_at = time.time()
                    if text:
                        log.info(f"YouTube CC: seq={seq} ▶ {text!r}")
                    else:
                        log.info(f"YouTube CC: seq={seq} (cleared)")
                else:
                    self._errors += 1
                    body_resp = (await resp.text())[:200]
                    self._last_error_msg = f"HTTP {resp.status}: {body_resp}"
                    log.warning(f"YouTube CC: seq={seq} HTTP {resp.status}: {body_resp!r}")
        except asyncio.CancelledError:
            raise
        except Exception as e:
            self._errors += 1
            self._last_error_msg = f"{type(e).__name__}: {e}"
            log.warning(f"YouTube CC: seq={seq} POST failed: {e!r}")

    async def _maybe_clear_after_silence(self) -> None:
        """If we've sent at least one caption and 10 s have passed without
        another, POST an empty body so YouTube clears the on-screen line.
        Without this, the last caption lingers on viewer screens during pauses.
        """
        if not self.enabled or not self._last_sent_at:
            return
        if time.time() - self._last_sent_at < YT_CC_SILENCE_CLEAR_SEC:
            return
        await self._post("")
        # Reset so we don't keep posting empties every second.
        self._last_sent_at = 0.0

    async def _maybe_broadcast_status(self) -> None:
        """Push a status snapshot to the operator UI ≤ once per 1.5 s."""
        now = time.time()
        if now - self._last_status_at < 1.5:
            return
        self._last_status_at = now
        try:
            await self.broadcaster.send({"type": "yt_status", **self.status()})
        except Exception:
            pass


# ── Feed registry (per-feed YouTubeCaptionPusher instances) ──────────────────
#
# Each feed is an independent destination: its own stream key, target language,
# enable toggle, advance offset, and pusher worker task. The registry persists
# the configurable bits to `captions/outputs.json` (gitignored) so a server
# restart restores the operator's setup.
#
# Stream keys are written to disk in cleartext — outputs.json must stay
# gitignored. We expose only the last 4 chars (`stream_key_tail`) over the
# WS/REST surface; the full key never leaves the server process.

import uuid as _uuid
from dataclasses import dataclass, field

@dataclass
class FeedEntry:
    id:           str
    label:        str
    stream_key:   str
    target_lang:  str            # full code, e.g. "gu-IN"
    enabled:      bool           = False
    advance_sec:  float          = 1.5
    pusher:       "YouTubeCaptionPusher | None" = field(default=None, repr=False, compare=False)
    worker:       "asyncio.Task | None"         = field(default=None, repr=False, compare=False)

    def status_payload(self) -> dict:
        p = self.pusher
        tail = self.stream_key[-4:] if len(self.stream_key) >= 4 else ""
        base = {
            "id":              self.id,
            "label":            self.label,
            "stream_key_tail":  tail,
            "target_lang":      self.target_lang,
            "enabled":          self.enabled,
            "advance_sec":      self.advance_sec,
        }
        if p is None:
            base.update({"configured": False, "sent": 0, "errors": 0, "last_error": ""})
        else:
            s = p.status()
            base.update({
                "configured":   s["configured"],
                "sent":         s["sent"],
                "errors":       s["errors"],
                "seq":          s["seq"],
                "queue_size":   s["queue_size"],
                "last_sent_at": s["last_sent_at"],
                "last_error":   s["last_error"],
            })
        return base


class FeedRegistry:
    """Owns the list of YouTube CC feeds. Each feed has its own pusher
    instance and worker task. Persistence to outputs.json. Stream keys live
    in-memory and on-disk but only their last-4-char tail crosses the WS.
    """

    def __init__(self, broadcaster: "Broadcaster", path: Path):
        self.broadcaster = broadcaster
        self.path = path
        self.feeds: dict[str, FeedEntry] = {}

    # ── Persistence ───────────────────────────────────────────────────
    def _serialise_to_disk(self) -> dict:
        return {
            "version": 1,
            "feeds": [
                {
                    "id":          f.id,
                    "label":       f.label,
                    "stream_key":  f.stream_key,
                    "target_lang": f.target_lang,
                    "enabled":     f.enabled,
                    "advance_sec": f.advance_sec,
                } for f in self.feeds.values()
            ],
        }

    def save(self) -> None:
        try:
            self.path.write_text(json.dumps(self._serialise_to_disk(), indent=2))
        except Exception as e:
            log.warning(f"FeedRegistry.save: {e!r}")

    async def load(self) -> None:
        """Read outputs.json. If absent, migrate from legacy YOUTUBE_STREAM_KEY
        env var (creates a single feed) so existing deployments don't lose
        their key on first run after the multi-feed refactor."""
        if self.path.exists():
            try:
                data = json.loads(self.path.read_text())
                for entry in data.get("feeds", []):
                    await self._materialise(
                        id          = entry.get("id") or _uuid.uuid4().hex[:8],
                        label       = entry.get("label") or "(unnamed)",
                        stream_key  = entry.get("stream_key") or "",
                        target_lang = entry.get("target_lang") or DEFAULT_TARGET_LANG,
                        enabled     = bool(entry.get("enabled", False)),
                        advance_sec = float(entry.get("advance_sec", 1.5)),
                    )
                log.info(f"FeedRegistry: loaded {len(self.feeds)} feed(s) from {self.path}")
                return
            except Exception as e:
                log.error(f"FeedRegistry.load: {e!r} — starting empty")
        # First-run scaffold: two default feeds, one for each direction's
        # caption target. The natural use case is bilingual captioning of a
        # single YouTube broadcast — viewers get to pick whichever language
        # track works for them. Both feeds get the same stream key (if any
        # legacy YOUTUBE_STREAM_KEY in env). Operator can edit/delete after.
        env_key = os.environ.get("YOUTUBE_STREAM_KEY", "").strip()
        # Don't duplicate when DEFAULT_SOURCE_LANG == DEFAULT_TARGET_LANG.
        seed_targets: list[tuple[str, str]] = []
        seed_targets.append((DEFAULT_TARGET_LANG,
                              langname(DEFAULT_TARGET_LANG) + " captions"))
        if DEFAULT_SOURCE_LANG != DEFAULT_TARGET_LANG:
            seed_targets.append((DEFAULT_SOURCE_LANG,
                                  langname(DEFAULT_SOURCE_LANG) + " captions"))
        for tgt, label in seed_targets:
            await self.create(label=label,
                              stream_key=env_key,
                              target_lang=tgt,
                              enabled=False, advance_sec=1.5)
        if env_key:
            log.info(f"FeedRegistry: migrated YOUTUBE_STREAM_KEY from env "
                     f"→ {len(seed_targets)} default feed(s) "
                     f"({', '.join(t for t,_ in seed_targets)})")
        else:
            log.info(f"FeedRegistry: seeded {len(seed_targets)} default feed(s) "
                     f"({', '.join(t for t,_ in seed_targets)}) — "
                     f"paste a stream key into each via the Outputs sidebar")

    # ── CRUD ──────────────────────────────────────────────────────────
    async def _materialise(self, *, id: str, label: str, stream_key: str,
                            target_lang: str, enabled: bool, advance_sec: float) -> FeedEntry:
        """Build pusher + worker for a feed entry and stash on the registry."""
        pusher = YouTubeCaptionPusher(stream_key, self.broadcaster)
        pusher.set_lang(yt_lang_from_sarvam(target_lang))
        pusher.delay_sec = float(advance_sec)
        pusher.enabled   = bool(enabled and pusher.configured)
        worker = asyncio.create_task(pusher.run(), name=f"yt-{id}")
        entry = FeedEntry(id=id, label=label, stream_key=stream_key,
                           target_lang=target_lang, enabled=pusher.enabled,
                           advance_sec=float(advance_sec),
                           pusher=pusher, worker=worker)
        self.feeds[id] = entry
        return entry

    async def create(self, *, label: str, stream_key: str, target_lang: str,
                     enabled: bool = False, advance_sec: float = 1.5) -> FeedEntry:
        fid = _uuid.uuid4().hex[:8]
        entry = await self._materialise(id=fid, label=label or "(unnamed)",
                                          stream_key=stream_key.strip(),
                                          target_lang=target_lang,
                                          enabled=enabled, advance_sec=advance_sec)
        self.save()
        await self._broadcast()
        return entry

    async def update(self, id: str, *, label: str | None = None,
                     stream_key: str | None = None,
                     target_lang: str | None = None,
                     enabled: bool | None = None,
                     advance_sec: float | None = None) -> FeedEntry | None:
        f = self.feeds.get(id)
        if not f:
            return None
        if label is not None:
            f.label = label
        if stream_key is not None and stream_key.strip() and stream_key.strip() != f.stream_key:
            f.stream_key = stream_key.strip()
            if f.pusher:
                f.pusher.configure(stream_key=f.stream_key)
        if target_lang is not None and target_lang in SARVAM_LANG_CODES:
            f.target_lang = target_lang
            if f.pusher:
                f.pusher.set_lang(yt_lang_from_sarvam(target_lang))
        if advance_sec is not None:
            f.advance_sec = max(0.0, float(advance_sec))
            if f.pusher:
                f.pusher.configure(delay_sec=f.advance_sec)
        if enabled is not None:
            f.enabled = bool(enabled)
            if f.pusher:
                f.pusher.configure(enabled=f.enabled)
        self.save()
        await self._broadcast()
        return f

    async def delete(self, id: str) -> bool:
        f = self.feeds.pop(id, None)
        if not f:
            return False
        if f.pusher:
            await f.pusher.stop()
        if f.worker and not f.worker.done():
            try:
                await asyncio.wait_for(f.worker, timeout=2.0)
            except (asyncio.TimeoutError, Exception):
                f.worker.cancel()
                try: await f.worker
                except Exception: pass
        self.save()
        await self._broadcast()
        return True

    # ── Views ─────────────────────────────────────────────────────────
    def list_for_wire(self) -> list[dict]:
        return [f.status_payload() for f in self.feeds.values()]

    def enabled(self) -> list[FeedEntry]:
        return [f for f in self.feeds.values() if f.enabled]

    async def _broadcast(self) -> None:
        try:
            await self.broadcaster.send({"type": "feeds_list", "feeds": self.list_for_wire()})
        except Exception:
            pass

    async def shutdown(self) -> None:
        for f in list(self.feeds.values()):
            if f.pusher:
                await f.pusher.stop()
            if f.worker and not f.worker.done():
                try:
                    await asyncio.wait_for(f.worker, timeout=2.0)
                except (asyncio.TimeoutError, Exception):
                    f.worker.cancel()
                    try: await f.worker
                    except Exception: pass


# ── Rules registry (post-translation word substitution + exclusions) ─────────
#
# A Rule is a (pattern → replacement) substitution applied to Sarvam's
# translated output BEFORE the text is broadcast / pushed to PP / queued for
# YouTube CC / multicast to Pi sidecars / written to storage. Two flavours:
#
#   - Mapping:    replacement is an arbitrary string (e.g. "stories" → "katha")
#   - Exclusion:  replacement is the ellipsis "…" (e.g. mask an unwanted word)
#
# Matching is whole-word case-insensitive by default; set `regex` to use a
# raw Python regex (still case-insensitive). Multi-word phrases are supported;
# rules are sorted longest-pattern-first so "religious stories → kathas"
# wins against a shorter "stories → katha".
#
# Edits via the operator UI flow through /api/rules and are persisted to
# `rules.json` (gitignored; seeded from the tracked `rules.starter.json` on
# first run). Hot-reload: every FINAL re-reads the
# in-memory rules list, so an edit applies to the next caption with no
# restart.

@dataclass
class Rule:
    id:          str
    pattern:     str
    replacement: str
    regex:       bool = False
    enabled:     bool = True
    _compiled:   "re.Pattern | None" = field(default=None, repr=False, compare=False)
    _error:      str = field(default="",   repr=False, compare=False)

    def compile_(self) -> None:
        """(Re)compile the rule's regex. Called on construction / edit. Stores
        the compiled pattern on `_compiled`; bad regex stays None and the
        rule is silently skipped at apply time (with `_error` set so the UI
        can surface the failure).
        """
        self._compiled = None
        self._error = ""
        if not self.enabled or not self.pattern:
            return
        try:
            if self.regex:
                self._compiled = re.compile(self.pattern, re.IGNORECASE | re.UNICODE)
            else:
                # Whole-word case-insensitive literal match. `\b` is
                # Python's word-boundary anchor and behaves correctly for
                # ASCII English (our caption output language).
                self._compiled = re.compile(
                    r"\b" + re.escape(self.pattern) + r"\b",
                    re.IGNORECASE | re.UNICODE,
                )
        except re.error as e:
            self._error = str(e)
            log.warning(f"Rule {self.id!r}: bad pattern {self.pattern!r}: {e}")

    def to_wire(self) -> dict:
        return {
            "id":          self.id,
            "pattern":     self.pattern,
            "replacement": self.replacement,
            "regex":       self.regex,
            "enabled":     self.enabled,
            "is_exclusion": self.replacement == "…",
            "error":       self._error,
        }

    def to_disk(self) -> dict:
        return {
            "id":          self.id,
            "pattern":     self.pattern,
            "replacement": self.replacement,
            "regex":       self.regex,
            "enabled":     self.enabled,
        }


def apply_rules(text: str, rules: list[Rule]) -> tuple[str, list[str]]:
    """Run every enabled rule against `text` in longest-pattern-first order.
    Returns the post-substitution text and the list of rule IDs that actually
    fired (a rule "fires" only when at least one match was replaced).

    Order matters: longer patterns ("religious stories") win over shorter
    ones ("stories") because the long match is consumed first.

    Failure mode: text empty / no rules / no compiled rules → return as-is.
    """
    if not text or not rules:
        return text, []
    fired: list[str] = []
    # Sort longest pattern first so multi-word phrases beat their substrings.
    # Stable secondary sort by rule id keeps behaviour deterministic.
    ordered = sorted(
        [r for r in rules if r.enabled and r._compiled is not None],
        key=lambda r: (-len(r.pattern), r.id),
    )
    for rule in ordered:
        new_text, n = rule._compiled.subn(rule.replacement, text)
        if n > 0:
            fired.append(rule.id)
            text = new_text
    return text, fired


def apply_rules_safely(text: str, rules: list[Rule]) -> tuple[str, list[str]]:
    """`apply_rules`, except it may never hand back nothing.

    The rule pass runs AFTER `translate_line` has guaranteed a non-empty
    caption, and it can undo that guarantee: an empty `replacement` is accepted
    by the API and by `rules.json`, so a rule like `(".*" -> "")` erases the
    whole line. Downstream that broadcasts `""` and the caption bar in a full
    hall goes blank, with nothing logged on any path.

    Deleting a WORD with an empty replacement is legitimate and still works.
    Only the case that empties the ENTIRE caption is refused, and it degrades
    to the un-corrected text rather than to nothing. Deliberately suppressing
    an utterance is spelled "…" — the exclusion marker — which is not blank and
    passes through untouched.
    """
    corrected, fired = apply_rules(text, rules)
    if text.strip() and not corrected.strip():
        log.warning(
            f"rules {fired} emptied a caption — keeping the un-corrected text. "
            f"A blank caption bar in a full hall is the one outcome with no "
            f"recovery; check the replacement on those rules."
        )
        return text, []
    return corrected, fired


# Masked on every caption, after the operator's rules, so neither an edited
# rules list nor a fresh install can let one through. A viewer saw a swear word
# in a translated katha line (6 Oct). Bare "ass" is left alone on purpose:
# a donkey in a katha story can come out that way.
BAD_WORD_PATTERN = (
    r"\b(?:\w*fuck\w*|shit(?:s|ty|ting|ted|head)?|bullshit|bastards?|bitch\w*"
    r"|arse(?:hole)?s?|assholes?|jackass|cunts?|dick(?:head)?s?|piss(?:ed)?|wank\w*"
    r"|bollocks|twats?|sluts?|whores?|motherf\w*|retard(?:ed|s)?|nigg\w*"
    r"|fag(?:got)?s?|pak(?:i|is)|crap)\b"
)
BAD_WORD_MASK = Rule(id="bad-word mask", pattern=BAD_WORD_PATTERN,
                     replacement="…", regex=True)
BAD_WORD_MASK.compile_()


def apply_caption_rules(text: str, rules: list[Rule]) -> tuple[str, list[str]]:
    """The operator's rules, then the bad-word mask. A separate pass, because
    `apply_rules` orders by pattern length and the mask must see the output of
    a rule that introduces a bad word."""
    text, fired = apply_rules_safely(text, rules)
    text, masked = apply_rules_safely(text, [BAD_WORD_MASK])
    return text, fired + masked


def _read_rules_text(path: Path) -> str:
    """UTF-8, or cp1252 for a file written before 6 Oct by a Windows install,
    where "…" sits on disk as byte 0x85."""
    raw = path.read_bytes()
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("cp1252")


class RulesRegistry:
    """Owns the substitution rules list. Mirrors FeedRegistry: persisted to
    `rules.json`, broadcast over WS on every change, hot-reloaded in-memory
    on every edit.

    On first run, if rules.json is absent and `rules.starter.json` exists
    next to live_captions.py, the starter is copied into rules.json to seed
    the new install. Otherwise the registry starts empty. Only the starter is
    tracked; rules.json is the hall's own and is gitignored, so an update
    never overwrites it.
    """

    def __init__(self, broadcaster: "Broadcaster", path: Path, starter_path: Path):
        self.broadcaster  = broadcaster
        self.path         = path
        self.starter_path = starter_path
        self.rules: dict[str, Rule] = {}

    # ── Persistence ───────────────────────────────────────────────────
    def _serialise_to_disk(self) -> dict:
        return {
            "version": 1,
            "rules":   [r.to_disk() for r in self.rules.values()],
        }

    def save(self) -> None:
        try:
            self.path.write_text(json.dumps(self._serialise_to_disk(), indent=2,
                                            ensure_ascii=False), encoding="utf-8")
        except Exception as e:
            log.warning(f"RulesRegistry.save: {e!r}")

    async def load(self) -> None:
        """Read rules.json. If absent, seed from rules.starter.json (if it
        exists) so a fresh install can ship with a preset dictionary out of
        the box. Otherwise start empty.
        """
        if self.path.exists():
            try:
                data = json.loads(_read_rules_text(self.path))
                for entry in data.get("rules", []):
                    self._add_from_dict(entry)
                log.info(f"RulesRegistry: loaded {len(self.rules)} rule(s) from {self.path}")
                return
            except Exception as e:
                log.error(f"RulesRegistry.load: {e!r} — starting empty")
                self.rules.clear()
        # First-run seed from starter dictionary.
        if self.starter_path.exists():
            try:
                data = json.loads(_read_rules_text(self.starter_path))
                for entry in data.get("rules", []):
                    self._add_from_dict(entry)
                self.save()
                log.info(f"RulesRegistry: seeded {len(self.rules)} rule(s) from "
                         f"{self.starter_path.name} → {self.path.name}")
                return
            except Exception as e:
                log.warning(f"RulesRegistry: failed to seed from starter: {e!r}")
        log.info("RulesRegistry: starting empty (no rules.json, no starter)")

    def _add_from_dict(self, entry: dict) -> Rule:
        rid = entry.get("id") or _uuid.uuid4().hex[:8]
        rule = Rule(
            id          = rid,
            pattern     = (entry.get("pattern") or "").strip(),
            replacement = entry.get("replacement") if entry.get("replacement") is not None else "",
            regex       = bool(entry.get("regex", False)),
            enabled     = bool(entry.get("enabled", True)),
        )
        rule.compile_()
        self.rules[rid] = rule
        return rule

    # ── CRUD ──────────────────────────────────────────────────────────
    async def create(self, *, pattern: str, replacement: str,
                     regex: bool = False, enabled: bool = True) -> Rule:
        rule = self._add_from_dict({
            "pattern": pattern, "replacement": replacement,
            "regex": regex, "enabled": enabled,
        })
        self.save()
        await self._broadcast()
        return rule

    async def update(self, id: str, *, pattern: str | None = None,
                     replacement: str | None = None,
                     regex: bool | None = None,
                     enabled: bool | None = None) -> Rule | None:
        r = self.rules.get(id)
        if not r:
            return None
        if pattern is not None:
            r.pattern = pattern.strip()
        if replacement is not None:
            r.replacement = replacement
        if regex is not None:
            r.regex = bool(regex)
        if enabled is not None:
            r.enabled = bool(enabled)
        r.compile_()
        self.save()
        await self._broadcast()
        return r

    async def delete(self, id: str) -> bool:
        if id not in self.rules:
            return False
        del self.rules[id]
        self.save()
        await self._broadcast()
        return True

    # ── Views ─────────────────────────────────────────────────────────
    def all(self) -> list[Rule]:
        return list(self.rules.values())

    def list_for_wire(self) -> list[dict]:
        return [r.to_wire() for r in self.rules.values()]

    def label_for(self, rid: str) -> str:
        """Short human label for a rule, used in the transcript badge tooltip."""
        r = self.rules.get(rid)
        if not r:
            return rid
        return f"{r.pattern} → {r.replacement}"

    async def _broadcast(self) -> None:
        try:
            await self.broadcaster.send({"type": "rules_list", "rules": self.list_for_wire()})
        except Exception:
            pass


# ── Session recorder (per-session JSONL + post-stop SRT) ─────────────────────
#
# Started on /api/start, stopped on /api/stop. One JSONL file per session at
# `captions/results/<APP_NAME>-<ISO local timestamp>.jsonl`. Records every
# FINAL with raw + corrected text + which rules fired; also captures a
# session header (Sarvam config, audio source, language pair) for forensic
# context. On stop, walks the file and writes a sibling .srt with cues
# anchored to session start so the file is upload-ready in YouTube Studio.

def _slugify_app_name(name: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", (name or "captions").lower()).strip("-")
    return s or "captions"

def _iso_utc_now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).isoformat()

def _srt_timestamp(seconds: float) -> str:
    if seconds < 0: seconds = 0
    total_ms = int(round(seconds * 1000))
    ms = total_ms % 1000
    s  = (total_ms // 1000) % 60
    m  = (total_ms // 60000) % 60
    h  = total_ms // 3600000
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


class SessionRecorder:
    """One JSONL file per Start→Stop session. Buffered writes auto-flush
    after every record so a crash mid-session still leaves a usable file.

    Lifecycle:
        start(header)   → opens results/<slug>-<ts>.jsonl, writes session_start
        write_final(...) → one line per FINAL caption
        write_event(...) → one line per VAD event (START/END_SPEECH) or other
        stop()          → writes session_stop, closes file, emits sibling .srt
    """

    def __init__(self, results_dir: Path, app_name: str):
        self.results_dir = results_dir
        self.app_name    = app_name
        self.path:       Path | None = None
        self.srt_path:   Path | None = None
        self.fh                       = None
        self.start_wall: float | None = None
        self.start_iso:  str | None   = None
        self.final_count: int          = 0
        self.partial_count: int        = 0

    def is_active(self) -> bool:
        return self.fh is not None

    def start(self, header_extra: dict) -> Path | None:
        if self.is_active():
            log.warning("SessionRecorder.start: already active — stopping previous session first")
            self.stop()
        try:
            self.results_dir.mkdir(parents=True, exist_ok=True)
            now_local = _dt.datetime.now()
            slug = _slugify_app_name(self.app_name)
            stamp = now_local.strftime("%Y-%m-%dT%H-%M-%S")
            self.path = self.results_dir / f"{slug}-{stamp}.jsonl"
            self.srt_path = self.path.with_suffix(".srt")
            self.fh = self.path.open("w", encoding="utf-8")
            self.start_wall = time.time()
            self.start_iso  = _iso_utc_now()
            self.final_count = 0
            self.partial_count = 0
            self._write({
                "type":       "session_start",
                "ts":         self.start_iso,
                "app_name":   self.app_name,
                **header_extra,
            })
            log.info(f"SessionRecorder: recording to {self.path}")
            return self.path
        except Exception as e:
            log.error(f"SessionRecorder.start: {e!r}")
            self.fh = None
            self.path = None
            return None

    def write_final(self, *, raw: str, corrected: str, rules_fired: list[str],
                    source_lang: str, target_lang: str,
                    audio_level: float | None = None,
                    source_text: str | None = None,
                    source_text_lang: str | None = None) -> None:
        if not self.fh: return
        self._write({
            "type":         "final",
            "ts":           _iso_utc_now(),
            "elapsed_s":    self._elapsed(),
            "raw":          raw,
            "corrected":    corrected,
            "rules_fired":  rules_fired,
            "source_lang":  source_lang,
            "target_lang":  target_lang,
            "audio_level":  audio_level,
            # What the speech service actually returned, and which language it
            # is in. On the default one-call path this is the English and
            # `source_text_lang` says so — the Gujarati genuinely does not
            # exist. With SARVAM_RECORD_SOURCE on it is the Gujarati, and this
            # is the only place it is ever written down.
            "source_text":      source_text,
            "source_text_lang": source_text_lang,
        })
        self.final_count += 1

    def write_event(self, signal: str, extra: dict | None = None) -> None:
        """VAD START_SPEECH / END_SPEECH or other lifecycle markers."""
        if not self.fh: return
        rec = {"type": "event", "ts": _iso_utc_now(),
                "elapsed_s": self._elapsed(), "signal": signal}
        if extra:
            rec.update(extra)
        self._write(rec)
        self.partial_count += 1

    def _elapsed(self) -> float:
        return (time.time() - self.start_wall) if self.start_wall else 0.0

    def _write(self, record: dict) -> None:
        try:
            self.fh.write(json.dumps(record, ensure_ascii=False) + "\n")
            self.fh.flush()
        except Exception as e:
            log.warning(f"SessionRecorder._write: {e!r}")

    def stop(self) -> tuple[Path | None, Path | None]:
        """Close the JSONL and emit a sibling SRT. Returns (jsonl_path,
        srt_path) — either may be None if the operation failed."""
        if not self.fh:
            return None, None
        try:
            self._write({
                "type":        "session_stop",
                "ts":          _iso_utc_now(),
                "elapsed_s":   self._elapsed(),
                "final_count": self.final_count,
                "event_count": self.partial_count,
            })
            self.fh.close()
        except Exception as e:
            log.warning(f"SessionRecorder.stop write/close: {e!r}")
        jsonl_path = self.path
        srt_path   = None
        try:
            srt_path = self._emit_srt(jsonl_path, self.srt_path)
        except Exception as e:
            log.warning(f"SessionRecorder.stop SRT emit: {e!r}")
        # Reset state
        self.fh = None
        self.path = None
        self.srt_path = None
        self.start_wall = None
        self.start_iso = None
        self.final_count = 0
        self.partial_count = 0
        return jsonl_path, srt_path

    @staticmethod
    def _emit_srt(jsonl_path: Path | None, srt_path: Path | None) -> Path | None:
        if not jsonl_path or not jsonl_path.exists() or not srt_path:
            return None
        # Collect FINALs as (elapsed_s, text) — `corrected` is the
        # post-rules text actually shown to the audience; that's what
        # belongs in the SRT track operators upload to YouTube.
        cues: list[tuple[float, str]] = []
        with jsonl_path.open("r", encoding="utf-8") as f:
            for line in f:
                try:
                    rec = json.loads(line)
                except Exception:
                    continue
                if rec.get("type") != "final":
                    continue
                text = (rec.get("corrected") or "").strip()
                if not text:
                    continue
                cues.append((float(rec.get("elapsed_s") or 0.0), text))
        if not cues:
            return None
        # Each cue's end-time = next cue's start (so the previous caption
        # stays on-screen until replaced), capped at 6.0 s. Final cue uses
        # a read-speed estimate (~15 chars/sec).
        with srt_path.open("w", encoding="utf-8") as f:
            for i, (start, text) in enumerate(cues):
                if i + 1 < len(cues):
                    nxt = cues[i+1][0]
                    dur = max(0.5, min(6.0, nxt - start))
                else:
                    dur = max(1.0, min(6.0, len(text) / 15.0))
                end = start + dur
                f.write(f"{i+1}\n")
                f.write(f"{_srt_timestamp(start)} --> {_srt_timestamp(end)}\n")
                f.write(text + "\n\n")
        log.info(f"SessionRecorder: wrote {len(cues)} SRT cues to {srt_path}")
        return srt_path


# ── Sarvam streaming loop ─────────────────────────────────────────────────────

# The vendor SDK opens its WebSocket with no ping settings, so it silently
# inherits the websockets library defaults: ping_interval=20, ping_timeout=20.
# That means OUR client pings every 20s and hangs up if Sarvam has not ponged
# within 20s.
#
# Measured 2026-08-31 against the live service: five idle sessions were opened,
# spoken to briefly, then sent nothing. Four survived three minutes. One died
# at 50s with `1011 internal error — "keepalive ping timeout"` — our side
# closing the connection, not Sarvam's. That is the only failure actually
# observed, and it is self-inflicted.
#
# The SDK exposes no way to configure this (`client.py` calls the connect
# helper with only a URL and headers), so the helper is wrapped here at import
# time. The timeout is raised rather than disabled: `ping_timeout=None` would
# stop us ever noticing a genuinely dead connection, which trades a rare false
# teardown for a permanent silent one. A dead TCP connection is still caught,
# just after ~80s instead of ~40s.
WS_PING_INTERVAL_SEC = float(os.environ.get("SARVAM_WS_PING_INTERVAL_SEC", "20"))
WS_PING_TIMEOUT_SEC  = float(os.environ.get("SARVAM_WS_PING_TIMEOUT_SEC",  "60"))


def _log_ws_keepalive_state(ws) -> None:
    """Say what the WebSocket keepalive was doing, at the moment it mattered.

    A replay left two explanations for a socket that stayed open and silent
    for 2h26m, and the log could not tell them apart: either the service answered
    our pings the whole time — healthy at the protocol level, dead at the
    application level — or `_widen_sarvam_ws_ping_timeout` is not doing what
    we believe. `latency` is 0 until a pong has actually come back, and
    `pings` holds those sent and still unanswered, so the two look different
    here. Best-effort by design: this reads private state of a third-party
    object to make the next occurrence diagnosable, and must never be the
    reason a session fails to close.
    """
    sock = getattr(ws, "_websocket", ws)
    try:
        latency  = getattr(sock, "latency", None)
        pending  = getattr(sock, "pings", None)
        task     = getattr(sock, "keepalive_ping_task", None)
        log.warning(
            "sarvam keepalive at teardown: "
            f"last pong round-trip {latency if latency is not None else '?'}s, "
            f"{len(pending) if pending is not None else '?'} ping(s) unanswered, "
            f"keepalive task {'running' if task is not None and not task.done() else 'not running'} "
            f"(interval {getattr(sock, 'ping_interval', '?')}s, "
            f"timeout {getattr(sock, 'ping_timeout', '?')}s)")
    except Exception as e:
        log.warning(f"could not read the keepalive state: {e!r}")


async def _close_speech_socket(ws, why: str) -> None:
    """Shut the speech link so a reader parked on it wakes up.

    The only way to end a `recv()` that will never return, and the only way
    to make a live session pick up a new language direction — both callers
    want the same thing, and used to do it two slightly different ways.

    The SDK's session object exposes no `close`: it holds the real
    `websockets` connection as `_websocket`. So this tries the object first —
    which is also how a test double answers, with a `close()` of its own —
    and falls through to the connection underneath. A `close()` that RAISES
    falls through too, because it has very likely left the socket open, which
    is the state we are here to end.

    `why` names the caller, so a log line about a closed link says which one
    closed it.
    """
    for target in (ws, getattr(ws, "_websocket", None)):
        closer = getattr(target, "close", None)
        if closer is None:
            continue
        try:
            result = closer()
            if inspect.isawaitable(result):
                await result
            log.info(f"closed the speech link ({why})")
            return
        except Exception as e:
            log.warning(f"could not close the speech link via "
                        f"{type(target).__name__}.close ({why}): {e!r}")
    log.warning(f"no way to close the speech link ({why}) — nothing left to call")


def _widen_sarvam_ws_ping_timeout() -> bool:
    """Give Sarvam longer to answer a protocol ping before we hang up on it.

    Returns whether the patch was applied, so a vendor SDK that changes shape
    degrades to today's behaviour with a warning rather than an import crash.
    """
    try:
        import functools
        import sarvamai.speech_to_text_streaming.client as _stc
        original = getattr(_stc, "websockets_client_connect", None)
        if original is None or getattr(original, "_ping_widened", False):
            return False
        patched = functools.partial(original,
                                    ping_interval=WS_PING_INTERVAL_SEC,
                                    ping_timeout=WS_PING_TIMEOUT_SEC)
        patched._ping_widened = True
        _stc.websockets_client_connect = patched
        return True
    except Exception as e:
        log.warning(f"Could not widen the Sarvam WebSocket ping timeout ({e!r}); "
                    f"falling back to the library default of 20s. A rare "
                    f"'keepalive ping timeout' disconnect becomes more likely.")
        return False


# Floor on the interval between two connection attempts, measured attempt-start
# to attempt-start rather than from the end of the previous session. A session
# that dies the instant it opens therefore still costs a full interval before
# the next one — otherwise the clean-close path (which resets the backoff by
# design, so a flip reconnects promptly) would spin against Sarvam's rate
# limiter for as long as the fault lasted.
# Clamped, not merely defaulted: the floor holds "regardless of how the
# session ended", and a floor an operator can set to 0 is not a floor. The
# environment can widen it, never remove it.
RECONNECT_MIN_INTERVAL_SEC = max(
    0.5, float(os.environ.get("RECONNECT_MIN_INTERVAL_SEC", "1.0")))
RECONNECT_MAX_INTERVAL_SEC = 8.0

# A session lasting at least this long counts as having worked, which resets
# the reconnect backoff. Comfortably longer than the ~1s a connect-then-die
# fault takes, and far shorter than any real stretch of katha.
HEALTHY_SESSION_SEC = float(os.environ.get("HEALTHY_SESSION_SEC", "30"))

# What a browser tab is told when nothing is capturing. `disconnected` is
# reserved for a session that wanted a connection and hasn't got one — a
# stopped tool is not a fault and must not paint like one.
CONNECTION_IDLE: dict = {"type": "connection", "state": "idle", "attempt": 0,
                         "reason": None, "retry_in_sec": None}


def _next_backoff(current: float) -> float:
    """Spacing after a failed attempt: never under the floor, never over the cap."""
    return min(max(current * 1.7, RECONNECT_MIN_INTERVAL_SEC), RECONNECT_MAX_INTERVAL_SEC)


async def _announce_connection(broadcaster: "Broadcaster", state: dict | None, link_state: str,
                               *, attempt: int = 0, reason: str | None = None,
                               retry_in_sec: float | None = None) -> None:
    """Publish the state of the link to the speech service.

    Kept on `state` as well as broadcast, because a broadcast only reaches the
    tabs that are open at the time. `handle_ws` hands the stored value to each
    tab as it connects, so one opened (or refreshed) mid-outage paints the
    fault rather than an innocent-looking blank screen.
    """
    msg = {"type": "connection", "state": link_state, "attempt": attempt,
           "reason": reason, "retry_in_sec": retry_in_sec}
    if state is not None:
        state["connection"] = dict(msg)
    try:
        await broadcaster.send(msg)
    except Exception:
        pass


async def _wait_before_retry(seconds: float, stop_event: asyncio.Event) -> bool:
    """Hold for `seconds`, or return the moment the operator presses Stop.

    True means Stop fired. This is the one wait in the supervisor that runs on
    the event loop's clock instead of `time.time()`, which is why `sarvam_loop`
    accepts it as a parameter: a test asserting how far apart attempts are
    spaced substitutes a version costing no wall clock. Production passes none.
    """
    try:
        await asyncio.wait_for(stop_event.wait(), timeout=seconds)
        return True
    except asyncio.TimeoutError:
        return False


# ── Gemini Live: the speech link without Sarvam ──────────────────────────────
#
# `GeminiLiveClient` stands in for `AsyncSarvamAI` and presents exactly the
# surface `_sarvam_session` uses — `speech_to_text_streaming.connect(**kw)` as
# an async context manager, a session with `transcribe` / `flush` / `close`,
# and iteration yielding Sarvam-shaped dicts. tests/fakes.py is the double of
# that surface; this is the real thing behind it, over the Gemini Live API.
#
# Protocol, from the Live API docs and reference (Nov 2026):
#   endpoint  wss://generativelanguage.googleapis.com/ws/
#             google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent
#   auth      `x-goog-api-key` header, as the google-genai SDK sends it — the
#             key never goes in the URL, so no URL in a log or an exception
#             can leak it.
#   client    {"setup": {...}} first and only once; then
#             {"realtimeInput": {"audio": {"data", "mimeType"}}} and
#             {"realtimeInput": {"audioStreamEnd": true}}.
#   server    {"setupComplete": {}} once, then {"serverContent": {
#             "inputTranscription": {"text"}, "outputTranscription": {"text"},
#             "modelTurn", "turnComplete", "generationComplete", ...}},
#             {"goAway": {"timeLeft"}}, {"sessionResumptionUpdate"},
#             {"usageMetadata"}. A refused setup arrives as a WebSocket close
#             whose reason is the server's explanation.
#
# Two facts from that shape the code below:
#
# 1. **Transcripts arrive as pieces, not finals.** A piece can split a word,
#    and the next piece carries its own leading space, so pieces are joined
#    RAW. A final is cut on terminal punctuation, on a turn/generation
#    boundary, after a short quiet on the link, or on flush. The pieces are
#    small; `SentenceAssembler` downstream does the joining into sentences,
#    exactly as it does for Saaras's breath-length finals.
#
# 2. **A connection lives about ten minutes**, and the server says so with a
#    `goAway` before it ends it. The supervisor blanks the hall overlay on
#    every session end, so a routine rotation must be invisible to it: the
#    replacement socket is opened and set up while the old one still carries
#    the audio, the switch happens at a quiet moment (or at the deadline),
#    the old socket drains its trailing transcripts for a few seconds, and
#    only then is it closed. Iteration never ends for a rotation. Only when no
#    replacement can be had does the session end, and then the supervisor
#    reconnects in the ordinary way.
#
# No session resumption: each connection is a fresh Live session. Translation
# leans on a sentence or two of context, not on ten minutes of it, and a
# resumed session could not be held open beside its predecessor for the
# make-before-break overlap. Fresh sessions also keep every connection well
# under the 15-minute audio-session limit and the context window, so
# context-window compression is asked for only as a backstop — and dropped,
# once and for the life of the process, if the model refuses it.
#
# Timers run on the event loop's clock, never `time.time()`: there is no
# ticker task. The idle cut, the drain of a retired socket and the rotation
# deadlines are all a timeout on the inbox wait inside `__anext__`, which the
# supervisor is always parked in. A ticker was measured, elsewhere in this
# file, to delay the discovery of a dropped connection.

_GEMINI_LIVE_URL = ("wss://generativelanguage.googleapis.com/ws/"
                    "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent")
# A final is cut once no new transcript piece has arrived for this long.
_GEMINI_LIVE_IDLE_CUT_SEC = _env_float("GEMINI_LIVE_IDLE_CUT_SEC", 1.0)
# Rotate proactively at this connection age, ahead of the ~10 min lifetime the
# docs give, so a missed or late goAway cannot end the session. 0 disables.
_GEMINI_LIVE_ROTATE_SEC = _env_float("GEMINI_LIVE_ROTATE_SEC", 480.0)
# How long a proactive rotation may wait for a quiet moment before switching
# mid-sentence anyway.
_GEMINI_LIVE_ROTATE_GRACE_SEC = _env_float("GEMINI_LIVE_ROTATE_GRACE_SEC", 60.0)
# Switch this long before a goAway's deadline, so the old socket still has time
# to drain.
_GEMINI_LIVE_GOAWAY_MARGIN_SEC = _env_float("GEMINI_LIVE_GOAWAY_MARGIN_SEC", 3.0)
# After a switch, the old socket keeps receiving trailing transcripts this long.
_GEMINI_LIVE_DRAIN_SEC = _env_float("GEMINI_LIVE_DRAIN_SEC", 3.0)
# Connect + setup must complete inside this.
_GEMINI_LIVE_SETUP_TIMEOUT_SEC = _env_float("GEMINI_LIVE_SETUP_TIMEOUT_SEC", 10.0)
# After flush(), iteration ends once the link has been quiet for the idle window
# AND at least FLUSH_MIN has passed, and in any case after FLUSH_MAX. The floor
# exists because the model's answer to the last audio can take longer than the
# idle window to START arriving: ending 1s after audioStreamEnd would swallow
# the last sentence of every replay. Sarvam's equivalent drain allows 5s.
_GEMINI_LIVE_FLUSH_MIN_SEC = _env_float("GEMINI_LIVE_FLUSH_MIN_SEC", 3.0)
_GEMINI_LIVE_FLUSH_MAX_SEC = _env_float("GEMINI_LIVE_FLUSH_MAX_SEC", 6.0)
# WebSocket protocol ping interval. The google-genai SDK runs the websockets
# library's 20s default against this endpoint, so the service answers pings.
_GEMINI_LIVE_HEARTBEAT_SEC = _env_float("GEMINI_LIVE_HEARTBEAT_SEC", 30.0)
# After a replacement fails to open, wait this long before trying another.
_GEMINI_LIVE_ROTATE_RETRY_SEC = _env_float("GEMINI_LIVE_ROTATE_RETRY_SEC", 15.0)
# Audio held while the current socket has died and its replacement is still
# completing setup. Bounded: stale audio is worth less than current audio.
_GEMINI_LIVE_HELD_AUDIO_SEC = 8.0
# The docs recommend 100 ms of audio per realtimeInput message.
_GEMINI_LIVE_CHUNK_MS = 100
# Ask for context-window compression (a backstop; see above).
_GEMINI_LIVE_COMPRESSION = (os.environ.get("GEMINI_LIVE_COMPRESSION", "on").strip().lower()
                            not in {"0", "off", "false", "no"})
# Echo speech that is already in the target language instead of staying
# silent for it. A swami who drops into English for a sentence should still be
# captioned when the English side of the link is what reaches the screen.
_GEMINI_LIVE_ECHO_TARGET = (os.environ.get("GEMINI_LIVE_ECHO_TARGET", "on").strip().lower()
                            not in {"0", "off", "false", "no"})
# Models that refused contextWindowCompression at setup. Same idea as
# `_NO_THINKING_CONFIG`: try once, remember, move on.
_GEMINI_LIVE_NO_COMPRESSION: set[str] = set()
# Terminal punctuation followed by optional closing brackets/quotes, at a word
# boundary. "3.5" is not a sentence end: the stop must be followed by
# whitespace or the end of the buffer.
_GEMINI_LIVE_CUT_RE = re.compile(r'[.!?।॥][)\]"\'”’]*(?=\s|$)')


class GeminiLiveSetupError(ConnectionError):
    """The Live API would not open a session. The message carries the server's reason."""


def _gemini_live_lang(code: str | None, default: str = "") -> str:
    """'gu-IN' → 'gu', 'en-IN' → 'en'. The Live API takes short BCP-47 codes."""
    code = (code or "").strip()
    if not code:
        return default
    return code.split("-")[0].lower()


def _gemini_live_duration(value) -> float | None:
    """A protobuf Duration as JSON: '12.5s', or {'seconds': 12, 'nanos': ...}."""
    try:
        if isinstance(value, (int, float)):
            return float(value)
        if isinstance(value, str):
            v = value.strip()
            return float(v[:-1] if v.endswith("s") else v)
        if isinstance(value, dict):
            return float(value.get("seconds", 0) or 0) + float(value.get("nanos", 0) or 0) / 1e9
    except (TypeError, ValueError):
        pass
    return None


def build_gemini_live_instruction(*, source_lang: str, target_lang: str,
                                  brief: str = "", glossary: dict | None = None) -> str:
    """The systemInstruction for a Live translate session.

    Rendered the way `build_gemini_request` renders the brief and glossary for
    the text translator, so the two paths are briefed alike. The Live model
    accepts instructions that guide translation only — nothing about output
    format, which it may ignore or be degraded by — so the formatting rules
    the text path carries are deliberately not repeated here.
    """
    src = langname(source_lang).split("  ")[0].strip()
    tgt = langname(target_lang).split("  ")[0].strip()
    rules = [
        f"The speaker is speaking {src}. Translate into {tgt}.",
        "Keep proper nouns, deity names and place names as names.",
    ]
    if brief:
        rules.insert(0, f"Context: {brief}")
    if glossary:
        pairs = "; ".join(f"{k} = {v}" for k, v in glossary.items())
        rules.append(f"Use these renderings for these terms: {pairs}.")
    return "\n".join(rules)


class _GeminiLiveConnection:
    """One WebSocket to the Live API, and the transcript it is building."""

    def __init__(self, serial: int):
        self.serial = serial
        self.ws: aiohttp.ClientWebSocketResponse | None = None
        self.reader: asyncio.Task | None = None
        self.opened_at = 0.0
        self.buffer = ""                       # raw transcript pieces, joined as-is
        self.last_piece_at: float | None = None
        self.dead = False
        self.retire_at: float | None = None    # set once audio has moved off it
        self.close_code: int | None = None
        self.close_reason = ""
        self.clean_close = False               # a close frame arrived, not just EOF

    def describe_close(self) -> str:
        return f"close code {self.close_code}, reason {self.close_reason or '(none given)'!r}"


class GeminiLiveSession:
    """The `ws` that `_sarvam_session` sees. One per `connect()`; it may span
    several Live API connections as they rotate underneath it."""

    def __init__(self, *, api_key: str, url: str, model: str, mode: str,
                 setup: dict, flush_ends_session: bool):
        self._api_key = api_key
        self._url = url
        self._model = model
        self._mode = mode
        self._setup = setup
        self._flush_ends_session = flush_ends_session
        self._http: aiohttp.ClientSession | None = None
        self._serial = 0
        self._current: _GeminiLiveConnection | None = None
        self._replacement: _GeminiLiveConnection | None = None   # set up, not yet carrying audio
        self._replacement_task: asyncio.Task | None = None       # opening one
        self._switch_deadline: float | None = None
        self._next_rotation_try_at = 0.0
        self._retiring: list[_GeminiLiveConnection] = []
        self._closers: set[asyncio.Task] = set()
        self._inbox: asyncio.Queue = asyncio.Queue()
        self._outbox: collections.deque = collections.deque()
        self._held_audio: collections.deque = collections.deque()
        self._held_sec = 0.0
        self._speaking = False
        self._audio_since_final = 0.0
        self._flushing_since: float | None = None
        self._ended = False                     # iteration is over (outbox still drains)
        self._pending_exc: BaseException | None = None
        self._closed = False

    # ── helpers ───────────────────────────────────────────────────────────
    @staticmethod
    def _now() -> float:
        return asyncio.get_running_loop().time()

    def _scrub(self, text: str) -> str:
        return text.replace(self._api_key, "***") if self._api_key else text

    @staticmethod
    def _closed_error():
        import websockets.exceptions as _wse
        return _wse.ConnectionClosedError(None, None)

    def _connections(self) -> list[_GeminiLiveConnection]:
        return ([self._current] if self._current else []) + list(self._retiring)

    # ── opening a connection ──────────────────────────────────────────────
    async def _start(self) -> None:
        self._http = aiohttp.ClientSession()
        self._current = await self._open_connection()

    async def _open_connection(self) -> _GeminiLiveConnection:
        setup = json.loads(json.dumps(self._setup))
        if self._model in _GEMINI_LIVE_NO_COMPRESSION:
            setup["setup"].pop("contextWindowCompression", None)
        try:
            return await self._open_with(setup)
        except GeminiLiveSetupError as e:
            if ("contextWindowCompression" not in setup["setup"]
                    or not getattr(e, "maybe_compression", False)):
                raise
            log.warning(f"Gemini Live: setup refused with context-window compression "
                        f"({e}); retrying without it")
            setup["setup"].pop("contextWindowCompression", None)
            conn = await self._open_with(setup)
            # Remembered only once the retry has SUCCEEDED. A 1007 can be about
            # any invalid field; if the retry fails too, compression was not
            # the problem and must not be switched off for the whole process.
            log.warning(f"Gemini Live: {self._model} accepted the setup without "
                        f"compression — not asking for it again")
            _GEMINI_LIVE_NO_COMPRESSION.add(self._model)
            return conn

    async def _open_with(self, setup: dict) -> _GeminiLiveConnection:
        self._serial += 1
        conn = _GeminiLiveConnection(self._serial)
        try:
            # wait_for rather than asyncio.timeout: the project supports 3.10.
            await asyncio.wait_for(self._handshake(conn, setup), _GEMINI_LIVE_SETUP_TIMEOUT_SEC)
        except asyncio.TimeoutError:
            await self._close_ws(conn)
            raise GeminiLiveSetupError(
                f"Gemini Live sent no setupComplete within "
                f"{_GEMINI_LIVE_SETUP_TIMEOUT_SEC:g}s (model {self._model})") from None
        except BaseException:
            await self._close_ws(conn)
            raise
        conn.dead = False
        conn.opened_at = self._now()
        conn.reader = asyncio.create_task(self._read(conn), name=f"gemini-live-read-{conn.serial}")
        log.info(f"Gemini Live: connection #{conn.serial} ready ({self._model}, "
                 f"{self._mode} mode)")
        return conn

    async def _handshake(self, conn: _GeminiLiveConnection, setup: dict) -> None:
        """Connect, send the setup, and return once the server says setupComplete."""
        try:
            conn.ws = await self._http.ws_connect(
                self._url,
                headers={"x-goog-api-key": self._api_key},
                heartbeat=_GEMINI_LIVE_HEARTBEAT_SEC or None,
                max_msg_size=0,
            )
        except aiohttp.WSServerHandshakeError as e:
            raise GeminiLiveSetupError(self._scrub(
                f"Gemini Live refused the connection: HTTP {e.status} {e.message}")) from None
        except aiohttp.ClientError as e:
            raise GeminiLiveSetupError(self._scrub(
                f"Gemini Live could not be reached: {type(e).__name__}: {e}")) from None
        await conn.ws.send_str(json.dumps(setup))
        while True:
            msg = await conn.ws.receive()
            if msg.type in (aiohttp.WSMsgType.TEXT, aiohttp.WSMsgType.BINARY):
                data = self._parse(msg.data)
                if data is None:
                    continue
                if "setupComplete" in data:
                    return
                if "error" in data:
                    raise GeminiLiveSetupError(self._scrub(
                        f"Gemini Live refused the session setup: {data['error']}"))
                log.debug(f"Gemini Live: before setupComplete: {list(data)}")
                continue
            if msg.type == aiohttp.WSMsgType.CLOSE:
                code, reason = msg.data, msg.extra or ""
            elif msg.type == aiohttp.WSMsgType.ERROR:
                code, reason = None, repr(msg.data)
            else:
                code, reason = None, "the connection closed with no close frame"
            err = GeminiLiveSetupError(self._scrub(
                f"Gemini Live refused the session setup: close code {code}, "
                f"reason {reason or '(none given)'!r}"))
            low = str(reason).lower()
            err.maybe_compression = (code == 1007 or "compression" in low
                                     or "context_window" in low or "contextwindow" in low)
            raise err

    @staticmethod
    def _parse(raw) -> dict | None:
        try:
            data = json.loads(raw)
        except (TypeError, ValueError):
            log.warning(f"Gemini Live: unparseable message ({len(raw or '')} bytes) — ignoring")
            return None
        return data if isinstance(data, dict) else None

    async def _read(self, conn: _GeminiLiveConnection) -> None:
        """Park on one socket and pass whatever arrives to the inbox."""
        ws = conn.ws
        try:
            while True:
                msg = await ws.receive()
                if msg.type in (aiohttp.WSMsgType.TEXT, aiohttp.WSMsgType.BINARY):
                    data = self._parse(msg.data)
                    if data is not None:
                        self._inbox.put_nowait(("msg", conn, data))
                    continue
                if msg.type == aiohttp.WSMsgType.CLOSE:
                    conn.close_code, conn.close_reason = msg.data, msg.extra or ""
                    conn.clean_close = True
                else:
                    # No close frame: aiohttp reports EOF as code 1000, which
                    # would read as a tidy hang-up. It was not one.
                    conn.close_code = 1006
                    conn.close_reason = (repr(msg.data) if msg.type == aiohttp.WSMsgType.ERROR
                                         else repr(ws.exception()) if ws.exception() is not None
                                         else "no close frame")
                break
        except asyncio.CancelledError:
            return
        except Exception as e:
            conn.close_code = conn.close_code or 1006
            conn.close_reason = repr(e)
        conn.dead = True
        self._inbox.put_nowait(("closed", conn, None))

    async def _close_ws(self, conn: _GeminiLiveConnection) -> None:
        conn.dead = True
        if conn.reader is not None and not conn.reader.done():
            conn.reader.cancel()
            await asyncio.gather(conn.reader, return_exceptions=True)
        if conn.ws is not None and not conn.ws.closed:
            try:
                await asyncio.wait_for(conn.ws.close(), 2.0)
            except Exception:
                pass

    def _close_later(self, conn: _GeminiLiveConnection) -> None:
        task = asyncio.create_task(self._close_ws(conn))
        self._closers.add(task)
        task.add_done_callback(self._closers.discard)

    # ── the surface _sarvam_session uses ──────────────────────────────────
    async def transcribe(self, *, audio: str, encoding: str = "", sample_rate: int = 16000) -> None:
        if self._closed or self._ended or self._pending_exc is not None:
            raise self._closed_error()
        pcm = base64.b64decode(audio)
        if pcm[:4] == b"RIFF" and len(pcm) >= 44:
            pcm = pcm[44:]                      # a WAV header, not audio
        rate = int(sample_rate or 16000)
        conn = self._current
        if conn is None or conn.dead or conn.ws is None or conn.ws.closed:
            if self._replacement is not None or self._replacement_task is not None:
                self._hold(pcm, rate)
                return
            log.warning("Gemini Live: audio offered with no live connection")
            raise self._closed_error()
        try:
            while self._held_audio:
                held, held_rate = self._held_audio[0]
                await self._send_audio(conn, held, held_rate)
                self._held_audio.popleft()
            self._held_sec = 0.0
            await self._send_audio(conn, pcm, rate)
        except (ConnectionError, aiohttp.ClientError, RuntimeError) as e:
            if self._replacement is not None or self._replacement_task is not None:
                self._hold(pcm, rate)
                return
            log.warning(f"Gemini Live: sending audio on connection #{conn.serial} "
                        f"failed: {e!r}")
            raise self._closed_error() from None

    def _hold(self, pcm: bytes, rate: int) -> None:
        self._held_audio.append((pcm, rate))
        self._held_sec += len(pcm) / 2 / rate
        while self._held_sec > _GEMINI_LIVE_HELD_AUDIO_SEC and self._held_audio:
            old, old_rate = self._held_audio.popleft()
            self._held_sec -= len(old) / 2 / old_rate

    async def _send_audio(self, conn: _GeminiLiveConnection, pcm: bytes, rate: int) -> None:
        step = max(2, (rate * _GEMINI_LIVE_CHUNK_MS // 1000) * 2)
        mime = f"audio/pcm;rate={rate}"
        for i in range(0, len(pcm), step):
            chunk = pcm[i:i + step]
            await conn.ws.send_str(json.dumps({"realtimeInput": {"audio": {
                "data": base64.b64encode(chunk).decode(), "mimeType": mime}}}))
        self._audio_since_final += len(pcm) / 2 / rate

    async def _send_stream_end(self, conn: _GeminiLiveConnection) -> None:
        if conn.ws is None or conn.ws.closed or conn.dead:
            return
        try:
            await conn.ws.send_str(json.dumps({"realtimeInput": {"audioStreamEnd": True}}))
        except Exception as e:
            log.debug(f"Gemini Live: audioStreamEnd on #{conn.serial} failed: {e!r}")

    async def flush(self) -> None:
        """Hand over what has been heard so far.

        Without `flush_signal` (the end of the audio, the default) this also
        tells the service the stream has ended, lets trailing transcripts
        arrive for up to the idle window, and then ends iteration cleanly.
        With `flush_signal=True` — the supervisor's opt-in forced flush during
        unbroken speech, where Saaras finalises and carries on — it only cuts
        the buffered text as a final and the session continues.
        """
        if self._ended or self._closed:
            return
        for conn in self._connections():
            self._cut(conn, "flush")
        if self._flush_ends_session and self._flushing_since is None:
            self._flushing_since = self._now()
            if self._current is not None:
                await self._send_stream_end(self._current)
        self._inbox.put_nowait(("wake", None, None))

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if not self._ended:
            for conn in self._connections():
                self._cut(conn, "close")
            self._ended = True
        self._inbox.put_nowait(("wake", None, None))
        if self._replacement_task is not None:
            self._replacement_task.cancel()
            try:
                await self._replacement_task
            except BaseException:
                pass
            self._replacement_task = None
        for conn in [self._current, self._replacement, *self._retiring]:
            if conn is not None:
                await self._close_ws(conn)
        if self._closers:
            await asyncio.gather(*list(self._closers), return_exceptions=True)
        if self._http is not None:
            await self._http.close()

    def __aiter__(self):
        return self

    async def __anext__(self) -> dict:
        while True:
            if self._outbox:
                return self._outbox.popleft()
            if self._pending_exc is not None:
                exc, self._pending_exc = self._pending_exc, None
                self._ended = True
                raise exc
            if self._ended:
                raise StopAsyncIteration
            if not self._inbox.empty():
                await self._handle(*self._inbox.get_nowait())
                continue
            now = self._now()
            await self._run_timers(now)
            if self._outbox or self._ended or self._pending_exc is not None \
                    or not self._inbox.empty():
                continue
            timeout = self._next_deadline(now)
            try:
                if timeout is None:
                    event = await self._inbox.get()
                else:
                    event = await asyncio.wait_for(self._inbox.get(), timeout)
            except asyncio.TimeoutError:
                continue
            await self._handle(*event)

    # ── turning pieces into finals ────────────────────────────────────────
    def _append(self, conn: _GeminiLiveConnection, piece: str) -> None:
        conn.buffer += piece
        conn.last_piece_at = self._now()
        if not conn.buffer.strip():
            return
        if not self._speaking:
            self._speaking = True
            self._outbox.append({"type": "events", "data": {"signal_type": "START_SPEECH"}})
        last = None
        for last in _GEMINI_LIVE_CUT_RE.finditer(conn.buffer):
            pass
        if last is not None:
            keep = conn.buffer[last.end():]
            conn.buffer = conn.buffer[:last.end()]
            self._cut(conn, "punctuation", keep=keep)

    def _cut(self, conn: _GeminiLiveConnection, why: str, keep: str = "") -> None:
        """Emit `conn`'s buffer as one final, keeping `keep` as the start of the next."""
        if conn is self._current:
            # Anything a retiring socket still holds was said before this.
            for old in self._retiring:
                if old.buffer.strip():
                    self._cut(old, "ahead of the new connection")
        text = conn.buffer.strip()
        conn.buffer = keep if keep.strip() else ""
        if text and not any(ch.isalnum() for ch in text):
            # A stray "." or "।" arriving after an idle cut. Downstream it can be
            # released on its own after the quiet window and reach the hall as a
            # caption that is nothing but a mark.
            log.debug(f"Gemini Live: dropping a punctuation-only piece on "
                      f"#{conn.serial}: {text!r}")
            text = ""
        if text:
            dur, self._audio_since_final = self._audio_since_final, 0.0
            log.debug(f"Gemini Live: final on #{conn.serial} ({why}): {text!r}")
            self._outbox.append({"type": "data", "data": {
                "transcript": text, "metrics": {"audio_duration": round(dur, 3)}}})
        if self._speaking and not any(c.buffer.strip() for c in self._connections()):
            self._speaking = False
            self._outbox.append({"type": "events", "data": {"signal_type": "END_SPEECH"}})

    # ── events ────────────────────────────────────────────────────────────
    async def _handle(self, kind: str, conn, payload) -> None:
        if kind == "msg":
            self._on_message(conn, payload)
        elif kind == "closed":
            await self._on_closed(conn)
        elif kind == "ready":
            self._replacement_task = None
            if self._ended or self._closed:
                self._close_later(conn)
            elif conn.dead:
                # It closed before this event was handled, so its "closed"
                # event was ignored as belonging to no one. Registering it now
                # would let a later switch move the audio onto a dead socket.
                self._next_rotation_try_at = self._now() + _GEMINI_LIVE_ROTATE_RETRY_SEC
                log.warning(f"Gemini Live: replacement connection #{conn.serial} "
                            f"closed before it could be used ({conn.describe_close()})")
                self._close_later(conn)
            else:
                self._replacement = conn
        elif kind == "ready_failed":
            self._replacement_task = None
            self._next_rotation_try_at = self._now() + _GEMINI_LIVE_ROTATE_RETRY_SEC
            log.warning(f"Gemini Live: could not open a replacement connection "
                        f"({payload}); keeping the current one while it lasts")
            cur = self._current
            if cur is not None and cur.dead:
                self._fail(cur, "its replacement could not be opened")

    def _on_message(self, conn: _GeminiLiveConnection, data: dict) -> None:
        sc = data.get("serverContent")
        if isinstance(sc, dict):
            heard = (sc.get("inputTranscription") or {}).get("text") or ""
            said = (sc.get("outputTranscription") or {}).get("text") or ""
            mine, other = (heard, said) if self._mode == "transcribe" else (said, heard)
            if other:
                log.debug(f"Gemini Live #{conn.serial} "
                          f"{'translation' if self._mode == 'transcribe' else 'source'}: {other!r}")
            if mine:
                self._append(conn, mine)
            if sc.get("turnComplete"):
                self._cut(conn, "turn complete")
            elif sc.get("generationComplete") and self._mode == "translate":
                self._cut(conn, "generation complete")
        if "goAway" in data and conn is self._current:
            left = _gemini_live_duration((data.get("goAway") or {}).get("timeLeft"))
            log.info(f"Gemini Live: connection #{conn.serial} will be ended by the "
                     f"service in {left if left is not None else '?'}s (goAway) — "
                     f"rotating")
            now = self._now()
            self._begin_rotation("goAway", now + max(0.0, (left or 0.0) - _GEMINI_LIVE_GOAWAY_MARGIN_SEC),
                                 urgent=True)
        if "error" in data:
            log.error(f"Gemini Live #{conn.serial} error: {data['error']}")
        if "sessionResumptionUpdate" in data or "usageMetadata" in data:
            log.debug(f"Gemini Live #{conn.serial}: {[k for k in data if k != 'serverContent']}")

    async def _on_closed(self, conn: _GeminiLiveConnection) -> None:
        if conn in self._retiring:
            self._cut(conn, "retired connection closed")
            self._retiring.remove(conn)
            return
        if conn is self._replacement:
            log.warning(f"Gemini Live: replacement connection #{conn.serial} closed "
                        f"before it was used ({conn.describe_close()})")
            self._replacement = None
            # Same spacing as a replacement that failed to open. Without it, a
            # service that accepts the setup and then hangs up (a session or
            # quota limit) is asked again at once, forever — a tight loop into
            # a rate limiter, the thing the supervisor's floor exists to stop.
            self._next_rotation_try_at = self._now() + _GEMINI_LIVE_ROTATE_RETRY_SEC
            return
        if conn is not self._current or self._ended:
            return
        if self._flushing_since is not None:
            # We said the audio had ended; the service hanging up is the answer.
            for c in self._connections():
                self._cut(c, "closed after flush")
            self._ended = True
            return
        log.warning(f"Gemini Live: connection #{conn.serial} ended unexpectedly — "
                    f"{conn.describe_close()}")
        if self._replacement is not None:
            await self._switch("the current connection ended")
        elif self._replacement_task is not None:
            log.info("Gemini Live: holding audio until the replacement is ready")
        else:
            self._fail(conn, conn.describe_close())

    def _fail(self, conn: _GeminiLiveConnection, why: str) -> None:
        """No connection left to carry the audio: end, keeping what was heard."""
        for c in self._connections():
            self._cut(c, "connection lost")
        if conn.clean_close and conn.close_code == 1000:
            log.warning(f"Gemini Live: the service closed the session ({why})")
            self._ended = True
        else:
            log.error(f"Gemini Live: the speech link is gone ({why})")
            self._pending_exc = self._closed_error()

    # ── rotation ──────────────────────────────────────────────────────────
    def _begin_rotation(self, why: str, deadline: float, *, urgent: bool = False) -> None:
        if self._ended or self._closed or self._flushing_since is not None:
            return
        if self._replacement is not None or self._replacement_task is not None:
            if self._switch_deadline is None or deadline < self._switch_deadline:
                self._switch_deadline = deadline
            return
        if not urgent and self._now() < self._next_rotation_try_at:
            return
        self._switch_deadline = deadline
        log.info(f"Gemini Live: opening a replacement connection ({why})")
        self._replacement_task = asyncio.create_task(
            self._open_replacement(), name="gemini-live-replacement")

    async def _open_replacement(self) -> None:
        try:
            conn = await self._open_connection()
        except asyncio.CancelledError:
            raise
        except Exception as e:
            self._inbox.put_nowait(("ready_failed", None, str(e)))
            return
        self._inbox.put_nowait(("ready", conn, None))

    def _quiet(self, conn: _GeminiLiveConnection, now: float) -> bool:
        return (not conn.buffer.strip()
                and (conn.last_piece_at is None
                     or now - conn.last_piece_at >= _GEMINI_LIVE_IDLE_CUT_SEC))

    async def _switch(self, why: str) -> None:
        old, new = self._current, self._replacement
        self._current, self._replacement, self._switch_deadline = new, None, None
        now = self._now()
        if old is not None:
            self._retiring.append(old)
            self._cut(old, "rotation")
            if old.dead:
                self._retiring.remove(old)
                self._close_later(old)
            else:
                old.retire_at = now + _GEMINI_LIVE_DRAIN_SEC
                await self._send_stream_end(old)
        age = f"after {now - old.opened_at:.0f}s" if old is not None else ""
        log.info(f"Gemini Live: rotated to connection #{new.serial} ({why}); "
                 f"#{old.serial if old else '?'} retired {age}, draining for "
                 f"{_GEMINI_LIVE_DRAIN_SEC:.0f}s")

    async def _run_timers(self, now: float) -> None:
        for conn in self._connections():
            if conn.buffer and conn.last_piece_at is not None \
                    and now - conn.last_piece_at >= _GEMINI_LIVE_IDLE_CUT_SEC:
                self._cut(conn, "idle")
        for conn in list(self._retiring):
            if conn.retire_at is not None and now >= conn.retire_at:
                self._cut(conn, "drained")
                self._retiring.remove(conn)
                self._close_later(conn)
        cur = self._current
        if self._flushing_since is not None:
            if now >= self._flush_end_due():
                for c in self._connections():
                    self._cut(c, "flush complete")
                self._ended = True
            return
        if cur is None or self._ended:
            return
        if (_GEMINI_LIVE_ROTATE_SEC > 0 and not cur.dead
                and self._replacement is None and self._replacement_task is None
                and now - cur.opened_at >= _GEMINI_LIVE_ROTATE_SEC):
            self._begin_rotation(f"connection #{cur.serial} is {now - cur.opened_at:.0f}s old",
                                 now + _GEMINI_LIVE_ROTATE_GRACE_SEC)
        if self._replacement is not None:
            if cur.dead:
                await self._switch("the current connection ended")
            elif self._quiet(cur, now):
                await self._switch("at a quiet moment")
            elif self._switch_deadline is not None and now >= self._switch_deadline:
                await self._switch("deadline reached mid-speech")

    def _flush_end_due(self) -> float:
        """When a flushing session may end: quiet for the idle window, not before
        FLUSH_MIN, and never later than FLUSH_MAX."""
        since = self._flushing_since
        last = max([since] + [c.last_piece_at for c in self._connections()
                              if c.last_piece_at is not None])
        quiet_end = max(last + _GEMINI_LIVE_IDLE_CUT_SEC, since + _GEMINI_LIVE_FLUSH_MIN_SEC)
        return min(quiet_end, since + _GEMINI_LIVE_FLUSH_MAX_SEC)

    def _next_deadline(self, now: float) -> float | None:
        due: list[float] = []
        flushing = self._flushing_since is not None
        for conn in self._connections():
            if conn.last_piece_at is not None and (conn.buffer or (
                    not flushing and self._replacement is not None
                    and conn is self._current)):
                due.append(conn.last_piece_at + _GEMINI_LIVE_IDLE_CUT_SEC)
            if conn.retire_at is not None:
                due.append(conn.retire_at)
        if flushing:
            # Rotation and switching are off while flushing (_run_timers returns
            # before them), so their deadlines must not be offered here: a past
            # one would make __anext__ spin on a zero timeout until the end.
            due.append(self._flush_end_due())
            return max(0.0, min(due) - now)
        cur = self._current
        if (cur is not None and not cur.dead and _GEMINI_LIVE_ROTATE_SEC > 0
                and self._replacement is None and self._replacement_task is None):
            due.append(max(cur.opened_at + _GEMINI_LIVE_ROTATE_SEC, self._next_rotation_try_at))
        if self._replacement is not None and self._switch_deadline is not None:
            due.append(self._switch_deadline)
        if not due:
            return None
        return max(0.0, min(due) - now)


class _GeminiLiveConnect:
    """What `connect(...)` returns: an async context manager yielding the session."""

    def __init__(self, client: "GeminiLiveClient", kwargs: dict):
        self._client = client
        self._kwargs = kwargs
        self._session: GeminiLiveSession | None = None

    async def __aenter__(self) -> GeminiLiveSession:
        self._session = self._client._new_session(self._kwargs)
        try:
            await self._session._start()
        except BaseException:
            await self._session.close()
            raise
        return self._session

    async def __aexit__(self, *exc_info) -> bool:
        if self._session is not None:
            await self._session.close()
        return False


class _GeminiLiveStreamingApi:
    def __init__(self, client: "GeminiLiveClient"):
        self._client = client

    def connect(self, **kwargs) -> _GeminiLiveConnect:
        return _GeminiLiveConnect(self._client, kwargs)


class GeminiLiveClient:
    """A drop-in for `AsyncSarvamAI` as `sarvam_loop(client=...)`, backed by the
    Gemini Live API.

    `mode="transcribe"` makes the Gujarati the model hears (inputTranscription)
    the final, and the briefed text translator downstream does the English.
    `mode="translate"` makes the model's own English (outputTranscription) the
    final. `brief`/`glossary` left at None are read from glossary.json at each
    connect, so an edit takes effect on the next session.
    """

    def __init__(self, api_key: str, *, model: str, mode: str = "transcribe",
                 url: str | None = None, brief: str | None = None,
                 glossary: dict | None = None):
        if mode not in ("transcribe", "translate"):
            raise ValueError(f"GeminiLiveClient mode must be 'transcribe' or 'translate', not {mode!r}")
        self._api_key = api_key
        self.model = model
        self.mode = mode
        self.url = url or _GEMINI_LIVE_URL
        self._brief = brief
        self._glossary = glossary
        self.speech_to_text_streaming = _GeminiLiveStreamingApi(self)

    def build_setup(self, kwargs: dict) -> dict:
        """The setup message for one connection, from the supervisor's connect kwargs."""
        source = kwargs.get("language_code") or DEFAULT_SOURCE_LANG
        target = kwargs.get("target_language_code")
        if not target:
            log.warning("Gemini Live: no target_language_code in the connect "
                        "arguments — translating into English")
            target = "en-IN"
        if self._brief is None and self._glossary is None:
            brief, glossary = load_glossary()
        else:
            brief, glossary = self._brief or "", self._glossary or {}
        model = self.model if self.model.startswith("models/") else f"models/{self.model}"
        setup: dict = {
            "model": model,
            "generationConfig": {
                # The model only speaks; its audio is discarded, its transcripts kept.
                "responseModalities": ["AUDIO"],
                "translationConfig": {
                    "targetLanguageCode": _gemini_live_lang(target, "en"),
                    "echoTargetLanguage": _GEMINI_LIVE_ECHO_TARGET,
                },
            },
            "inputAudioTranscription": {},
            "outputAudioTranscription": {},
            "systemInstruction": {"parts": [{"text": build_gemini_live_instruction(
                source_lang=source, target_lang=target, brief=brief, glossary=glossary)}]},
        }
        if _GEMINI_LIVE_COMPRESSION:
            setup["contextWindowCompression"] = {"slidingWindow": {}}
        log.info(f"Gemini Live setup: {self.model}, {self.mode} mode, "
                 f"{source} → {_gemini_live_lang(target, 'en')}, "
                 + (f"{len(glossary)} glossary terms" if glossary else "NO glossary"))
        return {"setup": setup}

    def _new_session(self, kwargs: dict) -> GeminiLiveSession:
        return GeminiLiveSession(
            api_key=self._api_key, url=self.url, model=self.model.removeprefix("models/"),
            mode=self.mode, setup=self.build_setup(kwargs),
            flush_ends_session=not kwargs.get("flush_signal"),
        )


async def sarvam_loop(audio_gen, broadcaster: Broadcaster, use_pp: bool, stop_event: asyncio.Event,
                      state: dict, sarvam_cfg: dict | None = None, gate_cfg: dict | None = None,
                      client=None, retry_wait=None):
    """Sarvam streaming session supervisor.

    Reads the current (source, target) lang pair from
    `state["source"]` / `state["target"]` on each reconnect iteration so a
    mid-session ⇆ flip or any other direction change picks up automatically.
    Stashes the live ws on `state["sarvam_ws"]` so the flip handler can
    close it to force a reconnect.

    `client` is the speech-service client. Left at None — as production always
    does — it is an `AsyncSarvamAI` built from SARVAM_API_KEY. Passing one in
    is the seam the tests use: with a fake client the whole supervisor runs
    with no network, no API key and no audio device. See tests/fakes.py.

    `retry_wait` is the between-attempts hold, `_wait_before_retry` by default.
    It is a parameter for the same reason: it is the only wait here that a
    virtual clock cannot reach.
    """
    retry_wait = retry_wait or _wait_before_retry
    # The Sarvam key is still read in Gemini-only mode: if it is there, Mayura
    # is a rung of the ladder; if not, the ladder is Gemini then source text.
    api_key = os.environ.get("SARVAM_API_KEY", "")
    speech_gemini = SPEECH_SERVICE == "gemini"
    # Short name for the per-attempt lines; the full one (model, mode) is in
    # the Speech/Translator line each session logs once.
    speech = "Gemini Live" if speech_gemini else "Sarvam"
    if client is None:
        if speech_gemini and not GEMINI_API_KEY:
            log.error("CAPTION_SPEECH=gemini but GEMINI_API_KEY not set — "
                      "nothing can listen, so nothing was started. Add "
                      "GEMINI_API_KEY to .env (SARVAM_API_KEY is not needed "
                      "in this mode), or set CAPTION_SPEECH=sarvam.")
            return
        if not speech_gemini and not api_key:
            log.error("SARVAM_API_KEY not set")
            return

    # Everything /api/overlay-status reports about the input side is reset
    # here rather than at the end of the previous run. A carried-over
    # timestamp is the one failure mode this board exists to prevent: it
    # would make a session that has never seen a frame read as freshly fed.
    if state is not None:
        state.update({
            "capture_running":     True,
            "capture_started_at":  time.time(),
            "last_audio_at":       None,
            "last_loud_audio_at":  None,
            "last_final_at":       None,
            "capture_queue":       None,
            "capture_queue_max":   None,
            "capture_queue_drops": 0,
            "session_queue_drops": 0,
            "input_peak":          None,
        })

    # Base kwargs from the UI start payload — model + VAD knobs survive
    # across direction changes. Mode + language_code get derived per-
    # iteration from state["source"]/state["target"] so a flip / dropdown
    # change takes effect on reconnect.
    cfg = sarvam_cfg or {}
    # Validate against SARVAM_MODEL_IDS rather than trusting the posted
    # string outright — a browser tab with stale localStorage from before
    # this fix could still be holding a withdrawn id (e.g. "saaras:v2").
    requested_model = cfg.get("model")
    model = requested_model if requested_model in SARVAM_MODEL_IDS else DEFAULT_SARVAM_MODEL
    base_kwargs = dict(
        model                = model,
        sample_rate          = cfg.get("sample_rate",          16000),
        input_audio_codec    = cfg.get("input_audio_codec",    "pcm_s16le"),
        high_vad_sensitivity = bool(cfg.get("high_vad_sensitivity", True)),
        vad_signals          = bool(cfg.get("vad_signals",     True)),
    )
    # Opt-in: during unbroken speech, ask Saaras to finalise what it has every
    # `force_flush_sec` seconds instead of waiting for the speaker to pause.
    # Off (0) unless the start payload sets it. See _sarvam_session's sender.
    force_flush_sec = _resolve_force_flush_sec(cfg.get("force_flush_sec"))
    if force_flush_sec:
        base_kwargs["flush_signal"] = True
    # Opt-in: reconnect when Sarvam has fallen this far behind. See the
    # receiver in _sarvam_session.
    lag_limit_sec = _resolve_force_flush_sec(cfg.get("lag_limit_sec"), "lag_limit_sec")
    min_coverage = _resolve_force_flush_sec(cfg.get("min_coverage"), "min_coverage")

    # Client-side gate (not sent to Sarvam — pre-filters silence locally).
    gate = gate_cfg or {}
    gate_peak_threshold = float(gate.get("silence_threshold", 0.010))
    gate_hangover_sec   = float(gate.get("hangover_sec",      1.5))
    # Interval of 0 disables the keep-alive; the switch and the interval are
    # separate settings so an operator can turn it off without losing a tuned
    # interval, and either can come from .env or the start payload.
    if gate.get("keepalive", KEEPALIVE_ENABLED):
        keepalive_sec = _resolve_keepalive_sec(
            gate.get("keepalive_sec", KEEPALIVE_SEC), KEEPALIVE_SEC)
    else:
        keepalive_sec = 0.0
    log.info(f"Client silence gate: peak ≥ {gate_peak_threshold*100:.2f}% of full-scale, "
             f"hangover {gate_hangover_sec:.2f}s, "
             + (f"keep-alive every {keepalive_sec:.0f}s" if keepalive_sec else "keep-alive off"))

    if client is None and speech_gemini:
        # Looked up at call time. Reconnecting/rotating the Gemini Live
        # connection without blanking the hall is the adapter's job; the
        # Sarvam ping-timeout patch below is Sarvam's SDK and does not apply.
        client = GeminiLiveClient(GEMINI_API_KEY, model=GEMINI_LIVE_MODEL,
                                  mode=GEMINI_LIVE_MODE)
    elif client is None:
        from sarvamai import AsyncSarvamAI
        _widen_sarvam_ws_ping_timeout()
        client = AsyncSarvamAI(api_subscription_key=api_key)
    pp_session = aiohttp.ClientSession() if use_pp else None
    pp_id: str | None = None
    # Shared aiohttp session for Mayura POST /translate calls during en_gu
    # sessions. One pooled session ⇒ keep-alive, one TLS handshake instead
    # of per-FINAL. Kept regardless of starting direction so a flip mid-
    # session doesn't need to spin one up.
    mt_session = aiohttp.ClientSession()

    if pp_session:
        pp_id = await get_or_create_pp_message(pp_session)
        log.info(f"ProPresenter message id: {pp_id}")

    # ── Audio device lifetime decoupled from session lifetime ──────────────
    # The raw `audio_gen` opens the mic via `with _input_stream(sd, ...)`. If a
    # consumer (the sender task) is cancelled mid-`async for`, CancelledError
    # propagates into the generator, the `with` exits, the device closes,
    # and the generator is then permanently exhausted. That's catastrophic
    # for reconnects (e.g. mid-session direction flip) where we want the mic
    # to keep capturing while a new Sarvam WS is established.
    #
    # Fix: pump `audio_gen` into a shared asyncio.Queue at the loop level.
    # Each session gets a fresh `_queue_consumer()` iterator that pulls
    # from the queue. Cancelling that consumer is harmless — the pump task
    # and the underlying device survive.
    audio_q: asyncio.Queue = asyncio.Queue(maxsize=16)
    audio_pump_done = asyncio.Event()
    # The pump is the last point where "audio is still arriving from the
    # source" is a fact rather than an inference, so it is where
    # /api/overlay-status reads it from. A stalled sender leaves the pump
    # running, and that difference is exactly what the board has to show.
    if state is not None:
        state["capture_queue"]     = audio_q
        state["capture_queue_max"] = audio_q.maxsize
    async def _audio_pump():
        import numpy as np
        pump_drops = 0
        try:
            async for pcm, ts in audio_gen:
                if stop_event.is_set():
                    break
                if state is not None:
                    now = time.time()
                    state["last_audio_at"] = now
                    # 🔴 Loudness is measured HERE and not in the sender, even
                    # though the sender already computes the same peak for the
                    # gate. The sender only runs inside a live speech-service
                    # session; with the link down it never runs at all, so the
                    # board reported "nothing above the silence gate" for a
                    # microphone that was delivering perfectly good speech —
                    # sending the reader to the mixer for a fault that was in
                    # the network. Found by driving the real endpoint with a
                    # bad API key. Whether there is SOUND in the audio is a
                    # property of the input, and must not depend on whether
                    # anything downstream is reachable.
                    try:
                        peak = float(np.abs(np.frombuffer(pcm, dtype=np.int16)).max()) / 32767.0
                        if peak >= gate_peak_threshold:
                            state["last_loud_audio_at"] = now
                        # Its own key, not `last_audio_level`: that one is the
                        # sender's 250ms window, read per FINAL by the
                        # SessionRecorder, and the board must not redefine a
                        # recorded column. Same reason as the timestamp above
                        # — the sender does not run with the link down, and
                        # "how loud is the microphone" is the first question
                        # asked when captions stop. It must still have an
                        # answer when the link is what broke.
                        state["input_peak"] = round(peak, 4)
                    except Exception:
                        pass
                try:
                    audio_q.put_nowait((pcm, ts))
                except asyncio.QueueFull:
                    # Backpressure (e.g. flip reconnect gap): drop oldest so
                    # the freshest audio is what Sarvam sees on reconnect.
                    try:
                        audio_q.get_nowait()
                        audio_q.put_nowait((pcm, ts))
                    except (asyncio.QueueEmpty, asyncio.QueueFull):
                        pass
                    pump_drops += 1
                    if state is not None:
                        state["session_queue_drops"] = pump_drops
        except asyncio.CancelledError:
            raise
        except Exception as e:
            log.error(f"audio pump: {type(e).__name__}: {e!r}")
        finally:
            audio_pump_done.set()
            log.info("audio pump: ended")

    audio_pump_task = asyncio.create_task(_audio_pump(), name="audio-pump")

    async def _queue_consumer():
        # Fresh per-session iterator. Yields until stop_event fires or the
        # pump terminates (e.g. device disconnected). Cancellation closes
        # only this iterator, NOT the underlying audio_gen.
        while True:
            if audio_pump_done.is_set() and audio_q.empty():
                return
            try:
                pcm, ts = await asyncio.wait_for(audio_q.get(), timeout=0.5)
            except asyncio.TimeoutError:
                continue
            yield pcm, ts

    def _audio_source_finished() -> bool:
        # No point reconnecting to Sarvam if no audio will ever arrive.
        return audio_pump_done.is_set() and audio_q.empty()

    # Sarvam's WS sometimes drops with `no close frame received or sent`
    # (server-side idle timeout, transient network blip). Retry the connect
    # with exponential backoff so a brief drop doesn't end the session —
    # the operator only sees an interruption if Sarvam stays unreachable
    # past the backoff cap (8 s). The audio_gen, captionText state on each
    # browser tab, and PP message id all survive across reconnects.
    import websockets.exceptions as _wse
    backoff_sec = 0.0
    attempt = 0
    last_attempt_at: float | None = None
    try:
        while not stop_event.is_set():
            if _audio_source_finished():
                log.warning("audio pump exited and queue is empty — ending sarvam_loop")
                break

            # Hold off until this attempt is due. Spacing is measured from the
            # PREVIOUS attempt, so however the last session ended — clean
            # close, drop, unexpected error — the interval is the same and no
            # path can produce a tight retry loop.
            if last_attempt_at is not None:
                due_in = last_attempt_at + max(RECONNECT_MIN_INTERVAL_SEC, backoff_sec) - time.time()
                if due_in > 0:
                    log.info(f"Next {speech} connection attempt in {due_in:.1f}s")
                    if await retry_wait(due_in, stop_event):
                        break
                if stop_event.is_set():
                    break

            last_attempt_at = time.time()
            attempt += 1
            # Build connect_kwargs from the current (source, target) every
            # iteration. The flip / direction-change handler mutates state
            # and closes the live ws, which falls through to here with new
            # values.
            source = state.get("source", DEFAULT_SOURCE_LANG)
            target = state.get("target", DEFAULT_TARGET_LANG)
            pipe   = derive_pipeline(source, target)
            connect_kwargs = dict(base_kwargs)
            connect_kwargs["mode"]          = pipe["sarvam_mode"]
            connect_kwargs["language_code"] = pipe["sarvam_lang"]
            if speech_gemini:
                # Only for the adapter: Sarvam's SDK may reject a kwarg it
                # does not know, and its own mode/language pair already
                # implies the output language.
                connect_kwargs["target_language_code"] = target
            log.info(f"{speech} connect kwargs (source={source!r} target={target!r}): {connect_kwargs}")
            log.info(("Re-c" if attempt > 1 else "C") + f"onnecting to {speech}… (attempt {attempt})")
            reason = "closed"
            try:
                await _sarvam_session(
                    client, connect_kwargs, _queue_consumer(), broadcaster,
                    pp_session, pp_id, stop_event,
                    gate_peak_threshold, gate_hangover_sec, attempt,
                    source=source, target=target, pipeline=pipe,
                    mt_session=mt_session,
                    api_key=api_key, state=state,
                    keepalive_sec=keepalive_sec,
                    force_flush_sec=force_flush_sec,
                    lag_limit_sec=lag_limit_sec,
                    min_coverage=min_coverage,
                )
                if stop_event.is_set():
                    break
                # Returned without exception (WS closed cleanly) but the
                # operator didn't stop — could be a flip that closed the ws on
                # purpose, or the service hanging up on us.
                #
                # This escalates like any other ending. A clean close is not
                # self-evidently benign: a service that accepts a connection
                # and immediately closes it cleanly would, if this reset to
                # the floor, be retried once a second for as long as the fault
                # lasted — ~3600 attempts an hour into a rate limiter, which is
                # the exact failure the floor exists to prevent. What earns a
                # reset is a session that actually WORKED, handled below.
                log.info(f"{speech} WS closed cleanly — reconnecting")
                backoff_sec = _next_backoff(backoff_sec)
            except asyncio.CancelledError:
                raise
            except _wse.ConnectionClosed as e:
                log.warning(f"{speech} WS dropped: {type(e).__name__}: {e}")
                reason = "dropped"
                backoff_sec = _next_backoff(backoff_sec)
            except Exception as e:
                log.error(f"{speech} session error: {e!r}", exc_info=True)
                reason = "error"
                backoff_sec = _next_backoff(backoff_sec)

            # A session that ran for a while did its job, so whatever ended it
            # is a new fault rather than the last one repeating — start the
            # backoff over. This is what keeps a deliberate direction flip
            # cheap: a flip after an hour of katha reconnects at the floor,
            # while a service that keeps dying on contact keeps backing off.
            # Health is measured by how long it lasted, not by how it ended.
            if time.time() - last_attempt_at >= HEALTHY_SESSION_SEC:
                backoff_sec = 0.0

            if stop_event.is_set() or _audio_source_finished():
                break

            # The link is down, so whatever is on the hall's screen no longer
            # matches anything being said. Blank every surface and name the
            # fault for the operator — a stale caption is worse than none, and
            # a blank bar they cannot explain is worse than a labelled one.
            due_at = last_attempt_at + max(RECONNECT_MIN_INTERVAL_SEC, backoff_sec)
            await _announce_connection(
                broadcaster, state, "disconnected", attempt=attempt, reason=reason,
                retry_in_sec=round(max(0.0, due_at - time.time()), 1),
            )
            await broadcaster.send({"type": "clear"})
    finally:
        # First thing in the finally, deliberately: anything below can raise,
        # and a status board still claiming to be capturing after the loop has
        # left is the exact lie it was built to stop telling. The queue object
        # goes with it — its depth means nothing once nothing is feeding it.
        if state is not None:
            state["capture_running"] = False
            state["capture_ended_at"] = time.time()
            state["capture_queue"] = None
        # Stop the audio pump, then close the underlying audio_gen so the
        # _input_stream `with` block exits cleanly. Without an explicit
        # aclose() the device stream stays alive (the `with` only exits on
        # GC) and we get audio-queue-full warnings for tens of seconds.
        if not audio_pump_task.done():
            audio_pump_task.cancel()
            try:
                await audio_pump_task
            except (asyncio.CancelledError, Exception):
                pass
        try:
            await audio_gen.aclose()
        except Exception:
            pass
        if pp_session:
            await pp_session.close()
        try:
            await mt_session.close()
        except Exception:
            pass
        # Back to idle, not disconnected: nothing is trying to connect any
        # more, so a tab opening after this must not be shown a fault.
        await _announce_connection(broadcaster, state, "idle")
        await broadcaster.send({"type": "stopped"})
        await broadcaster.send({"type": "clear"})
        # Clear the live-ws stash so /api/direction in a stopped state is a no-op.
        state["sarvam_ws"] = None
        # Close the session recorder and emit the sibling SRT. Broadcast
        # the paths so the operator UI can show "Saved to …" once the
        # files land. Recorder may have been stopped already if the
        # operator hit Stop and the loop drained naturally afterward.
        recorder: SessionRecorder | None = state.get("session_recorder") if state else None
        if recorder is not None and recorder.is_active():
            jsonl_path, srt_path = recorder.stop()
            try:
                await broadcaster.send({
                    "type":   "session_saved",
                    "jsonl":  str(jsonl_path) if jsonl_path else None,
                    "srt":    str(srt_path)   if srt_path   else None,
                    # Static-mount URLs so the React UI can download/preview
                    # without needing to know the on-disk path.
                    "jsonl_url": f"/results/{jsonl_path.name}" if jsonl_path else None,
                    "srt_url":   f"/results/{srt_path.name}"   if srt_path   else None,
                })
            except Exception:
                pass
        log.info(f"{speech} loop ended")


# ── A second translator ──────────────────────────────────────────────────
#
# Mayura is competent at Gujarati and it is fast, but it cannot be *told*
# anything: there is no prompt, so there is no way to say that this is a
# Hindu devotional discourse, that કથા here is the recital of scripture and
# not a "story", or how the swami's name is spelled. On the first live
# sample it rendered "ભગવાનની કથાનો આરંભ કરીએ છીએ" as "the Lord" — the
# central noun simply vanished.
#
# A general model can be told all of that, and told it on every line. That
# is the entire reason for a second backend; speed is a constraint on it,
# not the point of it. So: thinking off, temperature zero, a hard timeout,
# and Mayura still sitting underneath as the fallback. A caption that is
# late is worse than a caption that is merely imperfect, and a blank
# caption bar is worse than both.

GEMINI_URL_TMPL = ("https://generativelanguage.googleapis.com/v1beta/"
                   "models/{model}:generateContent")

# Gemini is the default on measured evidence: briefed Gemini scored
# 24/24 on the passage's terminology against Mayura's 13/24, and on six
# minutes of the speaker's own katha it produced readable English where
# Mayura produced word-salad ("Maharaj wrote the Shikshapatri" vs
# "Maharaja Shikshapatri is written"). Sarvam stays underneath as the
# fallback and remains one env var away.
# The set of translators that actually exist. An unrecognised value used to be
# the worst kind of wrong: `derive_pipeline` read "not sarvam" and forced the
# slow two-hop path, `translate_line` read "not gemini" and went straight to
# Mayura, and the startup log read "not sarvam, key present" and announced
# Gemini. One letter -- CAPTION_TRANSLATOR=gemeni -- bought the expensive
# pipeline, delivered the cheap translator, and printed the line the mandir PC
# uses to verify the switchover. Three readers, three different answers, no
# complaint anywhere.
TRANSLATORS = ("gemini", "sarvam")

_requested_translator = os.environ.get("CAPTION_TRANSLATOR", "gemini").strip().lower()
TRANSLATOR = _requested_translator if _requested_translator in TRANSLATORS else "gemini"

# Deliberately NOT a hard exit. This is read at import, so a refusal would mean
# a server that does not start -- and the mandir launches it by double-clicking
# a .bat, where "did not start" is invisible and indistinguishable from "did
# not work". A running server on the documented default still captions the
# katha; a blank overlay is the one outcome with no recovery. So: correct
# defaults, and say so loudly enough that the log cannot be misread.
if _requested_translator not in TRANSLATORS:
    log.error(
        f"CAPTION_TRANSLATOR={_requested_translator!r} is not one of "
        f"{list(TRANSLATORS)} -- almost certainly a typo in .env. "
        f"Falling back to {TRANSLATOR!r}. Fix .env and restart to be sure "
        f"you are getting what you asked for."
    )
# Read from the environment (and therefore from .env). It is never
# written to a file in this repo — both repos are public.
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "").strip()
# Measured live 2026-08-31: "gemini-2.5-flash" returns 404, "no longer
# available to new users". gemini-3.1-flash-lite answers in ~530ms and
# accepts the thinking field; the newest Flash models were repeatedly
# "experiencing high demand" and timed out, which is not what you want
# in front of a hall. Revisit once they have been scored offline.
GEMINI_MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.1-flash-lite").strip()
# 2.5s was a guess and it was too tight: measured median is ~1.8s, so a
# meaningful share of healthy calls would have timed out and been
# answered by Mayura instead — the better translator silently absent.
# How late a caption may be end to end is a separate question; this only stops the
# fallback firing on calls that were going to succeed.
GEMINI_TIMEOUT_SEC = _env_float("GEMINI_TIMEOUT_SEC", 5.0)
# How many previously translated lines to offer as context. Enough to keep
# pronouns and topic consistent; small enough not to cost latency.
GEMINI_CONTEXT_LINES = int(_env_float("GEMINI_CONTEXT_LINES", 3))
# One switch for the three things below that keep captions up with a slow or
# overloaded translator: parallel translation, the hedge and the back-off.
# OFF (the default) is the behaviour before them exactly: one caption
# translated and delivered at a time, Mayura asked only after Gemini gives up,
# and every line offered to Gemini. Some halls would rather every line wait
# for the briefed translator than have any line skip it.
KEEP_UP = (os.environ.get("TRANSLATE_KEEP_UP", "off").strip().lower()
           in {"1", "on", "true", "yes"})
# Past this with no answer from Gemini, Mayura is asked ALONGSIDE it. Gemini
# keeps its whole GEMINI_TIMEOUT_SEC and its answer is used if it comes; the
# hedge only means that when it does not, Mayura's answer is already in hand
# instead of being asked for after the timeout. 0 turns the hedge off. (The
# timeout itself is not shortened: 2.5s was tried and cut healthy calls.)
GEMINI_HEDGE_SEC = _env_float("GEMINI_HEDGE_SEC", 2.5)
# While Gemini is overloaded (HTTP 503 "high demand", 429, timeouts), every
# line waited the full timeout and then got Mayura anyway: on 6 December 12 of
# 25 lines did, at 6-7 s each, against ~4-6 s between captions, so the lag
# snowballed. After this many such failures in a row, lines go straight to
# Mayura for GEMINI_BACKOFF_SEC, then one line tries Gemini again.
GEMINI_BACKOFF_AFTER = int(_env_float("GEMINI_BACKOFF_AFTER", 3))
GEMINI_BACKOFF_SEC = _env_float("GEMINI_BACKOFF_SEC", 30.0)


class GeminiBackoff:
    """Counts Gemini's OVERLOAD failures in a row and, past a limit, says to
    skip it for a while. A refusal or a 400 is not overload and is not
    counted: it says nothing about whether the next line will be slow.

    Holds no clock; the caller passes `now`, so tests drive it directly.
    """

    def __init__(self, after: int, cool_sec: float) -> None:
        self.after = max(0, int(after))
        self.cool_sec = float(cool_sec)
        self.failures = 0
        self.until = 0.0

    def skipping(self, now: float) -> bool:
        """True while lines should go straight to the next rung."""
        return self.after > 0 and now < self.until

    def overloaded(self, now: float, why: str) -> None:
        self.failures += 1
        if self.after > 0 and self.failures >= self.after and now >= self.until:
            self.until = now + self.cool_sec
            log.warning(
                f"Gemini: {self.failures} lines in a row got no answer ({why}). "
                f"Sending lines straight to the next translator for "
                f"{self.cool_sec:g}s, then trying Gemini again. The glossary is "
                f"not applied to those lines.")

    def answered(self) -> None:
        if self.failures >= self.after > 0:
            log.info("Gemini: answering again; lines go to Gemini first")
        self.failures = 0
        self.until = 0.0


# With KEEP_UP off it never trips (and so never warns that it has).
GEMINI_BACKOFF = GeminiBackoff(GEMINI_BACKOFF_AFTER if KEEP_UP else 0, GEMINI_BACKOFF_SEC)


def _env_choice(name: str, allowed: tuple[str, ...], default: str) -> str:
    """Read one closed-set setting, validated where it is read.

    Same rule as CAPTION_TRANSLATOR above, for the same reasons: every reader
    sees one value, an unrecognised one is logged at ERROR naming what it fell
    back to, and nothing exits -- a server that refuses to start is invisible
    behind the mandir's .bat. A function so the typo path can be tested
    without re-importing the module.
    """
    requested = os.environ.get(name, default).strip().lower() or default
    if requested in allowed:
        return requested
    log.error(
        f"{name}={requested!r} is not one of {list(allowed)} -- almost "
        f"certainly a typo in .env. Falling back to {default!r}. Fix .env and "
        f"restart to be sure you are getting what you asked for."
    )
    return default


# ── Which service does the listening ─────────────────────────────────────
#
# Sarvam Saaras is the speech service this tool was built and measured on,
# and it stays the default. "gemini" is the experimental Gemini-only mode:
# Gemini Live does the listening through `GeminiLiveClient`, an adapter that
# presents the same `speech_to_text_streaming.connect()` surface as
# `AsyncSarvamAI`, so the supervisor, the assembler and the ladder do not
# change. It lets the tool run with a GEMINI_API_KEY and no SARVAM_API_KEY.
# UNTESTED on live audio and not yet replay-scored -- see docs/how-it-works.md,
# "Speech service: Sarvam or Gemini Live".
SPEECH_SERVICES = ("sarvam", "gemini")
SPEECH_SERVICE = _env_choice("CAPTION_SPEECH", SPEECH_SERVICES, "sarvam")

# What Gemini Live hands back. "transcribe": Gujarati finals, translated by the
# briefed text translator on the ladder -- the path measured at 24/24 on
# terminology, so it is the default. "translate": English finals straight off
# the speech link, one hop, no separate translate step (like Saaras one-call).
GEMINI_LIVE_MODES = ("transcribe", "translate")
GEMINI_LIVE_MODE = _env_choice("GEMINI_LIVE_MODE", GEMINI_LIVE_MODES, "transcribe")
GEMINI_LIVE_MODEL = (os.environ.get("GEMINI_LIVE_MODEL", "").strip()
                     or "gemini-3.5-live-translate-preview")


def speech_service_label() -> str:
    """The speech service really in use, as a log line should name it."""
    if SPEECH_SERVICE == "gemini":
        return f"Gemini Live {GEMINI_LIVE_MODEL} ({GEMINI_LIVE_MODE})"
    return "Sarvam"

# The domain brief and the glossary are the two things Mayura cannot take.
# Both live in a file the mandir can edit without touching code, because the
# people who know that vocabulary are not the people who deploy this.
# A relative path is read from the data dir, never the current directory: a
# logon task and a desktop launch do not set one.
GLOSSARY_PATH = str(app_config.resolve_data_path(
    os.environ.get("CAPTION_GLOSSARY", "").strip() or "glossary.json"))


def load_glossary(path: str = "") -> tuple[str, dict]:
    """Read the domain brief and term glossary. Absent file → no opinions.

    Shape:
        {"brief":     "...",
         "reference": "the day's passage in published English, optional",
         "terms":     {"<source term>": "<English>", ...}}

    `reference` is folded into the brief. It exists because of what a real
    Vachanamrut reading showed: the passage's central term — શાપિત બુદ્ધિ,
    "cursed intellect" — was misheard as શાંતિ and શાર્પ and came out as
    "He's crazy", "He's brainwashed", "He's real smooth" and "He becomes a
    victim", five renderings of one idea, none of them it. A glossary entry
    cannot repair a mishearing. Telling the model what passage is being read
    can, because it makes the right words the expected ones.
    """
    path = path or GLOSSARY_PATH
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except FileNotFoundError:
        return "", {}
    except Exception as e:
        log.warning(f"glossary {path}: {type(e).__name__}: {e} — ignoring")
        return "", {}
    brief = str(data.get("brief") or "").strip()
    reference = str(data.get("reference") or "").strip()
    if reference:
        brief = (brief + "\n\nThe speaker is working through this passage. "
                 "Its published English translation is below — match its "
                 "terminology and names. Do NOT copy from it: translate what "
                 "was actually said, which will often be the speaker's own "
                 "words about the passage rather than the passage itself."
                 f"\n{reference}").strip()
    terms = data.get("terms") or {}
    if not isinstance(terms, dict):
        log.warning(f"glossary {path}: 'terms' is not an object — ignoring it")
        terms = {}
    return brief, {str(k): str(v) for k, v in terms.items()}


# The passage this tool was built for is *about* being cursed for hurting a
# sant or failing one's parents. Left to default thresholds that reads as
# harassment, and a block is indistinguishable from a timeout: both return
# nothing and silently demote to the weaker translator. Scripture is not
# abuse, and the hall should not lose a line because a filter cannot tell.
_GEMINI_SAFETY = [
    {"category": c, "threshold": "BLOCK_NONE"} for c in (
        "HARM_CATEGORY_HARASSMENT",
        "HARM_CATEGORY_HATE_SPEECH",
        "HARM_CATEGORY_SEXUALLY_EXPLICIT",
        "HARM_CATEGORY_DANGEROUS_CONTENT",
    )
]

# A caption is one sentence. This only has to stop a runaway answer holding
# the caption bar; it is not a quality knob.
GEMINI_MAX_OUTPUT_TOKENS = int(_env_float("GEMINI_MAX_OUTPUT_TOKENS", 256))

# Models that answered 400 on `thinkingConfig`. gemini-3.1-flash-lite accepts
# it and gemini-3.5-flash-lite rejects it, so it cannot be sent blind and the
# vendor documents no way to ask in advance. We try once, remember, move on.
_NO_THINKING_CONFIG: set[str] = set()


def describe_gemini_refusal(data: dict) -> str:
    """Why an answer was unusable, in words a log reader can act on.

    A safety block, a truncation and an empty response all look identical to
    the caller — nothing comes back and Mayura answers instead. Naming them
    apart is what makes a pattern visible over four hours.
    """
    try:
        blocked = (data.get("promptFeedback") or {}).get("blockReason")
        if blocked:
            return f"blocked: {blocked}"
        candidates = data.get("candidates") or []
        if not candidates:
            return "no candidates"
        finish = candidates[0].get("finishReason")
        if finish == "SAFETY":
            return "blocked: SAFETY"
        if finish == "MAX_TOKENS":
            return "truncated"
        return f"empty ({finish})" if finish else "empty"
    except (AttributeError, TypeError, IndexError):
        return "unreadable"


def build_gemini_request(text: str, *, source_lang: str, target_lang: str,
                         brief: str = "", glossary: dict | None = None,
                         context: list[str] | None = None,
                         allow_thinking_config: bool = True) -> dict:
    """The request body, built without touching the network so that what we
    ask for can be asserted in a test.

    The instruction is deliberately blunt about output shape: a caption bar
    has no room for a model's preamble, and "Here is the translation:" on a
    temple screen is worse than a clumsy sentence.
    """
    # The operator label carries a native-script suffix
    # ("Gujarati  ગુજરાતી"); the model wants the English name only.
    src = langname(source_lang).split("  ")[0].strip()
    tgt = langname(target_lang).split("  ")[0].strip()

    rules = [
        f"Translate the {src} line below into {tgt}.",
        "Output ONLY the translation. No preamble, no notes, no quotes, "
        "no transliteration, no alternatives.",
        "Keep proper nouns, deity names and place names as names.",
        "Render it as a caption: natural, dignified, and short enough to "
        "read on a screen while the speaker carries on.",
        "If the line is incomplete, translate what is there and do not "
        "invent an ending.",
    ]
    if brief:
        rules.insert(0, f"Context: {brief}")
    if glossary:
        pairs = "; ".join(f"{k} = {v}" for k, v in glossary.items())
        rules.append(f"Use these renderings for these terms: {pairs}.")

    parts: list[str] = ["\n".join(rules)]
    # The limit is checked HERE as well as at the source of the list, because
    # `context[-0:]` is the whole list: a `GEMINI_CONTEXT_LINES` of 0 would
    # have offered every line of the session so far, which is the opposite of
    # what setting it to 0 asks for. Off must mean off.
    if context and GEMINI_CONTEXT_LINES > 0:
        prior = "\n".join(context[-GEMINI_CONTEXT_LINES:])
        parts.append(
            "The previous lines, already translated, for continuity of "
            f"pronouns and topic only — do NOT translate or repeat them:\n{prior}"
        )
    parts.append(f"The line to translate:\n{text}")

    gen: dict = {
        "temperature": 0,
        "candidateCount": 1,
        "maxOutputTokens": GEMINI_MAX_OUTPUT_TOKENS,
    }
    if allow_thinking_config:
        # A reasoning pass costs seconds, and a caption that arrives after
        # the speaker has moved on is not a caption.
        gen["thinkingConfig"] = {"thinkingBudget": 0}
    return {
        "contents": [{"role": "user", "parts": [{"text": "\n\n".join(parts)}]}],
        "generationConfig": gen,
        "safetySettings": _GEMINI_SAFETY,
    }


def parse_gemini_response(data: dict) -> str | None:
    """Pull the translation out, or None meaning 'fall back'.

    Every shape that is not a usable translation must return None — an empty
    candidate list, a safety block, a truncated response. None is what makes
    the caller try Mayura instead; anything else risks putting a stray token
    on the hall screen.
    """
    try:
        candidates = data.get("candidates") or []
        if not candidates:
            return None
        content = candidates[0].get("content") or {}
        parts = content.get("parts") or []
        out = "".join(p.get("text") or "" for p in parts).strip()
    except (AttributeError, TypeError, IndexError):
        return None
    # Models like to wrap a translation in quotes; a caption bar does not
    # want them.
    if len(out) >= 2 and out[0] in "\"'\u201c" and out[-1] in "\"'\u201d":
        out = out[1:-1].strip()
    return out or None


async def _gemini_translate(session: aiohttp.ClientSession, api_key: str,
                            text: str, source_lang: str, target_lang: str,
                            *, brief: str = "", glossary: dict | None = None,
                            context: list[str] | None = None,
                            model: str = "",
                            timeout_sec: float = 0.0) -> str | None:
    """One Gemini call. Returns None on ANY failure, so the caller falls back.

    Note the contract differs from `_mayura_translate`, which returns the
    source text on failure. Here None is meaningful: it means "I have no
    answer, use the other backend" — and only after that does returning the
    source text become the right thing to do.
    """
    if not api_key or not text:
        return None
    model = model or GEMINI_MODEL
    timeout_sec = timeout_sec or GEMINI_TIMEOUT_SEC

    async def attempt(allow_thinking: bool):
        """Returns (text, retry_without_thinking)."""
        body = build_gemini_request(
            text, source_lang=source_lang, target_lang=target_lang,
            brief=brief, glossary=glossary, context=context,
            allow_thinking_config=allow_thinking)
        async with session.post(
            GEMINI_URL_TMPL.format(model=model),
            json=body,
            headers={"x-goog-api-key": api_key,
                     "Content-Type": "application/json"},
            timeout=aiohttp.ClientTimeout(total=timeout_sec),
        ) as resp:
            if resp.status != 200:
                snippet = (await resp.text())[:200]
                # Some models 400 on the thinking field that others require.
                # There is no documented way to ask in advance, so we find
                # out once per model and remember.
                if resp.status == 400 and allow_thinking:
                    log.info(f"Gemini {model}: 400 with thinkingConfig — "
                             "retrying without, and remembering")
                    return None, True
                log.warning(f"Gemini {model}: HTTP {resp.status}: {snippet!r}")
                if resp.status == 429 or resp.status >= 500:
                    GEMINI_BACKOFF.overloaded(time.time(), f"HTTP {resp.status}")
                return None, False
            data = await resp.json()
            GEMINI_BACKOFF.answered()
            out = parse_gemini_response(data)
            if out is None:
                # Name it: a safety block, a truncation and an empty answer
                # are indistinguishable to the caller, and only the pattern
                # over hours tells you which problem you have.
                log.warning(f"Gemini {model}: {describe_gemini_refusal(data)} "
                            "— falling back")
            return out, False

    try:
        allow = model not in _NO_THINKING_CONFIG
        out, retry = await attempt(allow)
        if retry:
            _NO_THINKING_CONFIG.add(model)
            out, _ = await attempt(False)
        return out
    except asyncio.CancelledError:
        raise
    except asyncio.TimeoutError:
        log.warning(f"Gemini: no answer within {timeout_sec:.1f}s — falling back")
        GEMINI_BACKOFF.overloaded(time.time(), f"no answer within {timeout_sec:.1f}s")
        return None
    except Exception as e:
        log.warning(f"Gemini: {type(e).__name__}: {e} — falling back")
        if isinstance(e, aiohttp.ClientError):
            GEMINI_BACKOFF.overloaded(time.time(), type(e).__name__)
        return None


async def _mayura_translate(session: aiohttp.ClientSession, api_key: str,
                            text: str, source_lang: str, target_lang: str,
                            model: str | None = None,
                            timeout_sec: float = 5.0) -> str:
    """One-shot Sarvam Translate call.

    `model` selects Mayura (default — best for EN + 10 Indic) vs
    "sarvam-translate" (broader coverage incl. the 22 official Indic langs).
    Returns translated text on success; returns the source `text` unchanged
    on any failure (caller decides whether that's acceptable — broadcasting
    the source is preferable to broadcasting nothing).
    """
    payload: dict = {
        "input":                text,
        "source_language_code": source_lang,
        "target_language_code": target_lang,
    }
    if model:
        payload["model"] = model
    headers = {
        "api-subscription-key": api_key,
        "Content-Type":         "application/json",
    }
    try:
        async with session.post(
            SARVAM_TRANSLATE_URL,
            json=payload, headers=headers,
            timeout=aiohttp.ClientTimeout(total=timeout_sec),
        ) as resp:
            if resp.status != 200:
                body_resp = (await resp.text())[:200]
                log.warning(f"Mayura: HTTP {resp.status}: {body_resp!r} — falling back to source")
                return text
            data = await resp.json()
            # API field name is `translated_text` per the documented schema.
            out = (data.get("translated_text") or "").strip()
            if not out:
                log.warning(f"Mayura: empty translated_text, payload={data!r} — falling back to source")
                return text
            return out
    except asyncio.CancelledError:
        raise
    except Exception as e:
        log.warning(f"Mayura: {type(e).__name__}: {e} — falling back to source")
        return text


def effective_translator(gemini_key: str = "", sarvam_key: str | None = None) -> str:
    """Which rung `translate_line` will actually try first, given the keys it has.

    Exists so that no log line has to re-derive it. The configured value and the
    reachable one are not the same thing: CAPTION_TRANSLATOR=gemini with an empty
    GEMINI_API_KEY means Gemini is never attempted, and because it is never
    attempted the per-line "falling back to Mayura" never prints either. A label
    reading "gemini" over Mayura's captions, with zero fallbacks logged, is the
    exact shape of the bug this whole change set exists to remove.

    Returns "gemini", "sarvam" (Mayura), or "source text" when neither is
    reachable — Gemini-only mode with no usable Gemini key, or Sarvam chosen
    with no SARVAM_API_KEY. Naming Mayura there would be the same lie again.
    `sarvam_key=None` means "read SARVAM_API_KEY from the environment".
    """
    if TRANSLATOR == "gemini" and (gemini_key or GEMINI_API_KEY):
        return "gemini"
    if sarvam_key is None:
        sarvam_key = os.environ.get("SARVAM_API_KEY", "")
    return "sarvam" if sarvam_key else "source text"


# Said once per process, not once per line: with no SARVAM_API_KEY there is no
# Mayura rung, and that is a configuration fact, not a per-caption event. The
# old behaviour made a doomed HTTP call per line (latency, then a 401 warning
# each time) before landing on the source text anyway.
_NO_MAYURA_RUNG_NOTED = False


def _note_no_mayura_rung() -> None:
    global _NO_MAYURA_RUNG_NOTED
    if not _NO_MAYURA_RUNG_NOTED:
        _NO_MAYURA_RUNG_NOTED = True
        log.info("No SARVAM_API_KEY, so there is no Mayura rung: a line the "
                 "translator above it cannot answer is shown as the source text")


async def translate_line(session: aiohttp.ClientSession, text: str, *,
                         source_lang: str, target_lang: str,
                         sarvam_key: str = "", gemini_key: str = "",
                         brief: str = "", glossary: dict | None = None,
                         context: list[str] | None = None,
                         mayura_model: str | None = None) -> str:
    """Translate one line. Best backend first; never returns nothing.

    The order is the whole point. Gemini can be told what this event is and
    what its vocabulary means, so it goes first when configured. Mayura sits
    underneath because it is fast and always there, and Mayura's own last
    resort is to hand back the source text. Three rungs, and the bottom one
    still puts words on the screen — a blank caption bar in a full hall is
    the one outcome with no recovery.

    With no `sarvam_key` there is no Mayura rung: the ladder is Gemini (if
    configured) then the source text, and no Mayura request is made.
    """
    def ask_mayura():
        return _mayura_translate(
            session, sarvam_key, text,
            source_lang=source_lang, target_lang=target_lang, model=mayura_model,
        )

    mayura_task: asyncio.Future | None = None
    # While Gemini is overloaded, lines skip it (GEMINI_BACKOFF): each would
    # wait the whole timeout and then get Mayura anyway. KEEP_UP only.
    skip = KEEP_UP and GEMINI_BACKOFF.skipping(time.time())
    if TRANSLATOR == "gemini" and gemini_key and not skip:
        gemini_task = asyncio.ensure_future(_gemini_translate(
            session, gemini_key, text,
            source_lang=source_lang, target_lang=target_lang,
            brief=brief, glossary=glossary, context=context,
        ))
        try:
            # The hedge: a slow Gemini starts Mayura alongside it, so a line
            # Gemini cannot answer costs its timeout, not timeout + Mayura.
            # Gemini's answer still wins whenever it comes in time.
            if KEEP_UP and sarvam_key and GEMINI_HEDGE_SEC > 0:
                done, _ = await asyncio.wait({gemini_task}, timeout=GEMINI_HEDGE_SEC)
                if not done:
                    mayura_task = asyncio.ensure_future(ask_mayura())
            out = await gemini_task
        except BaseException:
            for t in (gemini_task, mayura_task):
                if t is not None and not t.done():
                    t.cancel()
            raise
        # Same reason as the door below: whitespace is truthy and blank.
        # A model that answers with a space has not answered.
        if (out or "").strip():
            if mayura_task is not None and not mayura_task.done():
                mayura_task.cancel()
            return out.strip()
        log.info("Gemini gave no answer — falling back to "
                 + ("Mayura" if sarvam_key else "the source text (no Mayura rung)")
                 + " for this line")
    if not sarvam_key:
        # Gemini-only mode (or a missing key): skip the call that cannot
        # succeed and go straight to the bottom rung.
        _note_no_mayura_rung()
        return text
    # A raise here is NOT swallowed: the fan-out substitutes the source text
    # per target and logs it, so a broken rung stays visible.
    out = await (mayura_task if mayura_task is not None else ask_mayura())
    # The promise in the docstring is kept HERE, not delegated. It used to rest
    # entirely on _mayura_translate remembering to `return text` in each of its
    # three failure paths; changing any one of them to return the empty string
    # left all 101 tests passing and put a blank bar in front of the hall.
    # A total function should be total at its own door.
    #
    # `.strip()` matters and is not tidying: a whitespace-only answer is
    # truthy in Python and blank on a screen. Truthiness is the wrong test
    # for "did the hall get words".
    return (out or "").strip() or text


def describe_translation_path(pipe: dict, *, sarvam_key: str, brief: str = "",
                              glossary: dict | None = None) -> tuple[int, str]:
    """The once-per-session line saying what is REALLY in the path.

    Returns (log level, message). Speech service, then translator — the
    configured value and the reachable one have come apart before (the switch
    was set and the pipeline never called the translator at all) and the
    captions looked plausible throughout, so nothing on screen gave it away.

    With Sarvam listening and a Sarvam key, the strings are the ones docs/setup.md
    tells the mandir PC to look for ("Translator: Gemini <model>, Mayura
    underneath, N glossary terms") and must stay so. Gemini-only mode
    prefixes "Speech: Gemini Live <model> (<mode>) · ".
    """
    needs_mt = pipe["needs_translation"]
    gloss = ((f", {len(glossary)} glossary terms" if glossary else ", NO glossary")
             + (", passage reference loaded" if "published English" in (brief or "") else ""))
    prefix = (f"Speech: {speech_service_label()} · " if SPEECH_SERVICE == "gemini" else "")

    if SPEECH_SERVICE == "gemini" and pipe["sarvam_mode"] == "translate":
        terms = (f"{len(glossary)} glossary terms in {GLOSSARY_PATH}" if glossary
                 else f"NO glossary at {GLOSSARY_PATH} — unbriefed")
        return logging.INFO, (
            prefix + "Translator: Gemini Live translates in one hop, glossary in "
            f"its system instruction ({terms}); text translator not used"
            + ("; SARVAM_RECORD_SOURCE is on but one hop never produces the "
               "source text, so none is recorded" if RECORD_SOURCE_TEXT else ""))

    if TRANSLATOR == "sarvam":
        if not needs_mt:
            return logging.INFO, prefix + "Translator: Sarvam (Saaras one-call)"
        if sarvam_key:
            return logging.INFO, prefix + "Translator: Sarvam (Mayura, two-hop)"
        return logging.ERROR, (
            prefix + "Translator: sarvam was requested but there is no "
            "SARVAM_API_KEY — nothing can translate, so every line will be the "
            "SOURCE TEXT, untranslated. Set CAPTION_TRANSLATOR=gemini "
            "(with GEMINI_API_KEY) or add SARVAM_API_KEY, then restart.")
    if not GEMINI_API_KEY:
        if sarvam_key:
            return logging.WARNING, (
                prefix + f"Translator: {TRANSLATOR} was requested but there is no "
                "GEMINI_API_KEY — every line will come from Mayura")
        return logging.ERROR, (
            prefix + f"Translator: {TRANSLATOR} was requested but there is no "
            "GEMINI_API_KEY and no SARVAM_API_KEY — every line will be the "
            "SOURCE TEXT, untranslated")
    if not needs_mt:
        return logging.ERROR, (
            prefix + f"Translator: {TRANSLATOR} was requested but this direction "
            "needs no separate translate step, so it will NOT be used")
    if sarvam_key:
        return logging.INFO, (prefix + f"Translator: Gemini {GEMINI_MODEL}, "
                              "Mayura underneath" + gloss)
    return logging.INFO, (prefix + f"Translator: Gemini {GEMINI_MODEL}" + gloss
                          + ", source text underneath (no SARVAM_API_KEY, so no Mayura)")


# The coverage check judges the last three minutes, and only once at least
# two of them were audio above the gate: a session warming up, or a room that
# is mostly quiet, has too little to judge. 7 Oct 09:09 read 18% while warming.
COVERAGE_WINDOW_SEC = 180.0
COVERAGE_MIN_SENT_SEC = 120.0


def _window_coverage(sent_log, final_log, now: float) -> float | None:
    """Audio finalised ÷ audio sent over the last COVERAGE_WINDOW_SEC, or None
    while too little was sent to judge. Trims both logs to the window."""
    for q in (sent_log, final_log):
        while q and q[0][0] < now - COVERAGE_WINDOW_SEC:
            q.popleft()
    sent = sum(sec for _, sec in sent_log)
    if sent < COVERAGE_MIN_SENT_SEC:
        return None
    return sum(sec for _, sec in final_log) / sent


async def _sarvam_session(client, connect_kwargs: dict, audio_gen,
                          broadcaster: "Broadcaster",
                          pp_session, pp_id: str | None,
                          stop_event: asyncio.Event,
                          gate_peak_threshold: float, gate_hangover_sec: float,
                          attempt: int,
                          *,
                          source: str = DEFAULT_SOURCE_LANG,
                          target: str = DEFAULT_TARGET_LANG,
                          pipeline: dict | None = None,
                          mt_session: aiohttp.ClientSession | None = None,
                          api_key: str = "",
                          state: dict | None = None,
                          keepalive_sec: float = 0.0,
                          force_flush_sec: float = 0.0,
                          lag_limit_sec: float = 0.0,
                          min_coverage: float = 0.0) -> None:
    """One Sarvam WebSocket session. Returns when WS closes cleanly or when
    stop_event is set. Raises websockets.exceptions.ConnectionClosed (or
    other) when the WS dies unexpectedly — the outer reconnect loop in
    sarvam_loop catches that and retries.

    Pipeline:
        if pipeline.needs_translation:
            Saaras returns text in pipeline.saaras_output_lang; the receive
            loop then fans out a Mayura call per unique target language
            needed (display + every enabled feed) in parallel and broadcasts
            one tagged final per target.
        else:
            Saaras already returns text in the display target language;
            broadcast it as-is. Each feed targeting that same language gets
            the same text; feeds wanting OTHER languages do their own
            Mayura step (the receive loop handles both branches uniformly).
    """
    import websockets.exceptions as _wse
    pipe        = pipeline or derive_pipeline(source, target)
    saaras_out  = pipe["saaras_output_lang"]
    needs_mt    = pipe["needs_translation"]
    speech_tag  = "gemini-live" if SPEECH_SERVICE == "gemini" else "sarvam"
    # Translation is off only when there is genuinely nothing to translate
    # with. It used to be off whenever the SARVAM key was missing, which in
    # Gemini-only mode would have switched off Gemini too and put untranslated
    # Gujarati on the hall's screen with every other log line looking healthy.
    gemini_usable = TRANSLATOR == "gemini" and bool(GEMINI_API_KEY)
    if mt_session is None or not (api_key or gemini_usable):
        # Without a translator we can only do display targets that match the
        # speech link's output language; every other target gets the source
        # text (the bottom rung). Log loudly so the operator sees it.
        log.error("_sarvam_session: no translator reachable ("
                  + ("no HTTP session" if mt_session is None else
                     "no SARVAM_API_KEY for Mayura, and Gemini is "
                     + ("not the chosen translator" if TRANSLATOR != "gemini"
                        else "missing GEMINI_API_KEY"))
                  + ") — translation disabled, any line needing it shows the source text")
        mt_disabled = True
    else:
        mt_disabled = False

    async with client.speech_to_text_streaming.connect(**connect_kwargs) as ws:
        log.info(f"{'Gemini Live' if speech_tag == 'gemini-live' else 'Sarvam'} connected "
                 f"(source={source} → target={target}, "
                 f"saaras_out={saaras_out}, "
                 f"translate={effective_translator(GEMINI_API_KEY, api_key) if needs_mt and not mt_disabled else 'off'}). Listening…")
        # Stash live ws for the flip handler.
        if state is not None:
            state["sarvam_ws"] = ws
        # Operator UI can show a brief "RECONNECTED" pill instead of a stale
        # ERROR. Browser ignores unknown msg types.
        try:
            await broadcaster.send({"type": "reconnected", "attempt": attempt})
        except Exception:
            pass
        await _announce_connection(broadcaster, state, "connected", attempt=attempt)

        # The brief and glossary are read once per session, so the mandir
        # can edit glossary.json between sessions and have it take effect on
        # the next start without a restart of anything else.
        brief, glossary = load_glossary()
        # Always say which translator is REALLY in the path, not which one was
        # asked for. The two came apart once already — the switch was set and
        # the pipeline never called the translator at all — and the captions
        # looked plausible throughout, so nothing on screen gave it away.
        level, path_line = describe_translation_path(
            pipe, sarvam_key=api_key, brief=brief, glossary=glossary)
        log.log(level, path_line)
        # The last few English lines, offered to the model for continuity of
        # pronouns and topic. Display target only.
        recent_lines: list[str] = []

        # ── Sentence assembly ────────────────────────────────────────
        # Saaras hands us one final per VAD segment, which is not the same
        # thing as a sentence. `assembler` holds the fragments; whatever it
        # releases is what actually gets translated and shown.
        assembler = SentenceAssembler(
            max_wait_sec = SENTENCE_MAX_WAIT_SEC,
            quiet_sec    = SENTENCE_QUIET_SEC,
            max_chars    = SENTENCE_MAX_CHARS,
            min_words    = SENTENCE_MIN_WORDS,
            enabled      = SENTENCE_MODE,
        )

        async def _translate_sentence(text: str) -> dict[str, str]:
            """Stage one of a caption: every wanted language, from the network.

            Runs as soon as the sentence is released, alongside any caption
            still being translated (see _publish). Its context is the lines
            DELIVERED so far, taken now: in a burst a line may not see the one
            just before it, which is the price of not queueing behind it.

            Reached from two places — the message loop, when a sentence
            closes itself, and the audio sender, when the speaker stops
            talking mid-sentence. Both paths must produce identical output,
            which is why this is one function and not two code paths.
            """
            context_now = list(recent_lines)
            # ── Multi-target fan-out ─────────────────────────────
            # The display wants `target`; each enabled feed wants
            # its own target_lang. Saaras returned text in
            # `saaras_out`. For every UNIQUE wanted language we
            # need a Mayura call (skipping the one that matches
            # saaras_out — that's a free passthrough).
            registry = state.get("feed_registry") if state else None
            feed_targets: set[str] = set()
            if registry is not None:
                for f in registry.enabled():
                    if f.target_lang in SARVAM_LANG_CODES:
                        feed_targets.add(f.target_lang)
            wanted = {target} | feed_targets
            wanted.discard(saaras_out)   # saaras_out is free

            # One translate call per wanted language, in parallel. Not
            # bounded: `wanted` is the set of distinct target languages, so
            # it is as wide as the number of enabled feeds — single digits.
            translated: dict[str, str] = {saaras_out: text}
            if wanted and not mt_disabled:
                t_mt = time.time()
                async def _do_one(tgt: str) -> tuple[str, str]:
                    out = await translate_line(
                        mt_session, text,
                        source_lang=saaras_out, target_lang=tgt,
                        sarvam_key=api_key, gemini_key=GEMINI_API_KEY,
                        brief=brief, glossary=glossary,
                        # Only the display target gets continuity context;
                        # a feed in another language has its own thread of
                        # meaning and would be confused by English lines.
                        context=context_now if tgt == target else None,
                        mayura_model=mayura_model_for(saaras_out, tgt),
                    )
                    return tgt, out
                # return_exceptions=True is load-bearing. With it False, one
                # raise anywhere in a fan-out task propagated to _publish, whose
                # only done-callback is in_flight.discard -- so nothing was ever
                # broadcast and the hall kept the PREVIOUS caption. A stale line
                # is the worst outcome this project has: it is confidently wrong
                # and nothing on screen says so.
                wanted_list = list(wanted)
                results = await asyncio.gather(
                    *( _do_one(t) for t in wanted_list ),
                    return_exceptions=True,
                )
                for tgt, res in zip(wanted_list, results):
                    if isinstance(res, asyncio.CancelledError):
                        raise res          # shutdown must still cut through
                    if isinstance(res, BaseException):
                        log.warning(f"translate for {tgt} raised "
                                    f"{type(res).__name__}: {res} — using source text")
                        translated[tgt] = text
                    else:
                        _tgt, out = res
                        translated[tgt] = out or text
                mt_ms = (time.time() - t_mt) * 1000
                # Name the translator that was actually asked, not a fixed
                # string. This line said "Mayura" whichever rung answered, and
                # it cost real time: the mandir PC's log showed "Mayura" at
                # Gemini latencies, with zero fallbacks logged, which reasonably
                # read as the briefed translator not being in the path at all
                # -- during a katha. A label is not evidence, and this one
                # was actively misleading.
                log.info(f"translate fan-out ({effective_translator(GEMINI_API_KEY, api_key)}) "
                         f"→ {sorted(wanted)} in {mt_ms:.0f}ms total")
            elif wanted:
                # No Mayura available — substitute source text so
                # downstream still gets something.
                for t in wanted: translated[t] = text
            return translated

        async def _deliver_sentence(text: str, translated: dict[str, str]) -> None:
            """Stage two: rules, then every surface. Always in spoken order
            (see _publish), so the context and the record stay in sequence."""
            registry = state.get("feed_registry") if state else None

            # ── Post-translate rule pass ─────────────────────────
            # Apply substitution rules to each target's output
            # before any downstream surface sees it. Rules are
            # whole-word case-insensitive by default; longer
            # phrases beat shorter ones; exclusion (replacement
            # == "…") masks a word without dropping the
            # utterance. The same rule set runs against every
            # target so the LED wall, PP, YouTube CC tracks, and
            # Pi displays stay consistent.
            #
            # We keep `raw_by_target` alongside the translated
            # dict so the operator UI can show a badge with the
            # pre-rules text. `translated[target]` gets
            # overwritten to the corrected text (that's what
            # downstream surfaces use).
            raw_by_target: dict[str, str] = dict(translated)
            rules_reg: "RulesRegistry | None" = state.get("rules_registry") if state else None
            active_rules = rules_reg.all() if rules_reg is not None else []
            fired_by_target: dict[str, list[str]] = {}
            for tgt_lang in list(translated.keys()):
                corrected, fired = apply_caption_rules(
                    translated[tgt_lang], active_rules)
                translated[tgt_lang]     = corrected
                fired_by_target[tgt_lang] = fired

            display_corrected = translated.get(target, text)
            # Feed the next line's context. Bounded, and it holds the
            # corrected text — the rules are part of what the hall saw.
            recent_lines.append(display_corrected)
            # Cut computed rather than written as `[:-GEMINI_CONTEXT_LINES]`,
            # which trims nothing at 0 (-0 is 0, so the slice is empty) and so
            # let the list grow for the whole of a 28-hour katha.
            del recent_lines[:max(0, len(recent_lines) - GEMINI_CONTEXT_LINES)]
            display_raw       = raw_by_target.get(target, text)
            display_fired     = fired_by_target.get(target, [])
            fired_labels      = [rules_reg.label_for(rid) for rid in display_fired] if rules_reg else []

            await broadcaster.send({
                "type":        "final",
                "text":        display_corrected,
                "raw":         display_raw,
                "rules_fired": fired_labels,
                "target_lang": yt_lang_from_sarvam(target),
            })
            if state is not None:
                state["last_final_at"] = time.time()

            # Per-feed routing: each enabled feed gets its own
            # target's text. FINALs only — partials are
            # LED-wall-only by design.
            if registry is not None:
                for f in registry.enabled():
                    feed_text = translated.get(f.target_lang, text)
                    f.pusher.submit(feed_text)

            if pp_session and pp_id:
                await push_to_pp(pp_session, pp_id, display_corrected)

            # Storage: record raw + corrected + which rules
            # fired so the SRT export and forensic audit can
            # use whichever text they need.
            recorder: "SessionRecorder | None" = state.get("session_recorder") if state else None
            if recorder is not None and recorder.is_active():
                recorder.write_final(
                    raw          = display_raw,
                    corrected    = display_corrected,
                    rules_fired  = display_fired,
                    source_lang  = source,
                    target_lang  = target,
                    audio_level  = state.get("last_audio_level") if state else None,
                    source_text      = text,
                    source_text_lang = saaras_out,
                )

        # ── Handing a sentence off ───────────────────────────────────
        # Translating goes over the network. The audio sender must NEVER wait
        # on the network: the capture queue holds about four seconds and
        # drops the OLDEST frame when it overflows, so a stalled sender
        # discards speech before it was ever transcribed — absent from the
        # record, with nothing in the output showing a gap. Measured at 3.5s
        # of lost audio against a 7.5s translate (see the test named for it).
        #
        # So nothing awaits the emitter inline. Each release starts its own
        # short-lived task, and a lock keeps them in the order they were
        # spoken — a late caption is a small fault, a caption that overtakes
        # the sentence before it is a confusing one.
        #
        # Deliberately NOT a long-lived consumer task. One was tried twice
        # (a ticker, then a queue-and-publisher) and both perturbed the event
        # loop's ready queue enough to delay the message loop's discovery of
        # a dropped connection. A task that exists only while a caption is in
        # flight costs nothing when nothing is being said.
        #
        # Translation is NOT serialised, only delivery. Each caption starts
        # translating the moment it is released and waits only for the caption
        # before it to be DELIVERED. With one lock around both, a line that took
        # Gemini's full timeout (6-7 s with the fallback) held every line behind
        # it for that long too, and at ~4-6 s between captions the lag grew with
        # each one: 6 December, five such lines in a row.
        in_flight: set[asyncio.Task] = set()
        last_publish: list[asyncio.Task | None] = [None]
        # A ceiling, not a queue anyone should reach: speech releases about a
        # sentence a second at most, and the slowest translation is ~7 s.
        translate_slots = asyncio.Semaphore(8)
        # KEEP_UP off: the lock the pipeline replaced, around translate AND
        # deliver, exactly as before. asyncio.Lock is FIFO, so spoken order
        # holds, and each line has the one before it as context.
        one_at_a_time = asyncio.Lock()

        async def _publish(text: str, before: "asyncio.Task | None",
                           span: tuple[float, float], released_at: float) -> None:
            if KEEP_UP:
                async with translate_slots:
                    translated = await _translate_sentence(text)
                translated_at = time.time()
                if before is not None and not before.done():
                    # Order, not success: a caption that failed has already said
                    # so (_publish_finished) and must not hold the next one back.
                    await asyncio.wait({before})
                waited = time.time() - translated_at
                translating = translated_at - released_at
                await _deliver_sentence(text, translated)
            else:
                async with one_at_a_time:
                    started_at = time.time()
                    translated = await _translate_sentence(text)
                    translating = time.time() - started_at
                    waited = started_at - released_at
                    await _deliver_sentence(text, translated)
            first_at, last_at = span
            if last_at:
                done_at = time.time()
                # The four places a caption's lateness comes from, in one line
                # with no caption text in it. "Since the last words" is from the
                # final for the last fragment; the speech itself ended a little
                # before that (the speech service's own finalising time).
                log.info(
                    f"caption timing: {done_at - last_at:.1f}s since the last words "
                    f"arrived ({done_at - first_at:.1f}s since the first) = "
                    f"held {released_at - last_at:.1f}s in assembly + "
                    f"translated {translating:.1f}s + "
                    f"waited {waited:.1f}s for the caption before")

        def _publish_finished(task: "asyncio.Task") -> None:
            """Retire the task AND say something if it died.

            `in_flight.discard` alone never retrieved the exception, so a raise
            anywhere in the publish stage produced silence: nothing broadcast,
            the PREVIOUS caption left frozen on the hall screen, and an
            operator debug panel that still looked like a healthy session. The
            translate step is now guarded per target, but everything after it
            — the label, the feed loop, ProPresenter, the recorder — can still
            raise, and a stale caption that reports itself is far cheaper to
            diagnose than one that does not.
            """
            in_flight.discard(task)
            if task.cancelled():
                return
            exc = task.exception()
            if exc is not None:
                log.error(
                    f"publishing a caption raised {type(exc).__name__}: {exc} — "
                    f"nothing was broadcast, so the hall is still showing the "
                    f"previous line",
                    exc_info=exc,
                )

        def _hand_off(text: str) -> None:
            """Start publishing a sentence. Never blocks, never awaits."""
            span = assembler.last_span
            task = asyncio.create_task(
                _publish(text, last_publish[0], span, time.time()), name="publish-caption")
            last_publish[0] = task
            in_flight.add(task)
            task.add_done_callback(_publish_finished)

        # Forced-flush bookkeeping. The receiver writes from Sarvam's VAD
        # signals and finals; the sender reads it per frame to decide when to
        # flush. `flush_pending` marks the final a flush asked for.
        speech = {"in_progress": False, "last_cut": 0.0, "flush_pending": False,
                  "last_audio_sent": 0.0}
        # Seconds of audio sent and finalised, as (time, seconds), over the
        # last COVERAGE_WINDOW_SEC. See the coverage check in the receiver.
        sent_log: collections.deque = collections.deque()
        final_log: collections.deque = collections.deque()
        # Set when the sender stops feeding the socket, for ANY reason —
        # the audio ran out and we flushed, or the sender died. Both leave
        # the receive side waiting on a socket nothing will ever feed again,
        # and it is that state, not the flush specifically, that the drain
        # watchdog below needs to hear about. Naming it for the flush alone
        # would leave the sender's error paths unbounded.
        sender_finished = asyncio.Event()

        async def sender():
            import numpy as np
            log.info("sender: started, waiting for first chunk from audio_gen")
            # Threshold + hangover come from the operator UI (defaults: 1%
            # peak, 1.5 s hangover). Tunable per-session via the Sarvam
            # config row without restarting the server.
            PEAK_THRESHOLD = gate_peak_threshold
            HANGOVER_SEC   = gate_hangover_sec
            LEVEL_BROADCAST_HZ = 4   # ~250 ms cadence to the meter

            sent, skipped, slow_sends, keepalives = 0, 0, 0, 0
            last_report = time.time()
            last_active = 0.0
            # The connection is fresh, so it is idle from now — not from the
            # last time we sent audio on some previous one.
            last_sent = time.time()
            silent_frame = b""
            first_send_logged = False
            silence_streak_logged = False
            level_peak = 0.0
            last_level_broadcast = 0.0

            async def send_frame(payload: bytes) -> None:
                # Per-message `encoding` is a pydantic literal that only
                # accepts "audio/wav". The real codec is at connect-time.
                await ws.transcribe(
                    audio=base64.b64encode(payload).decode(),
                    encoding="audio/wav",
                    sample_rate=16000,
                )

            async for pcm, _ in audio_gen:
                if stop_event.is_set():
                    break

                peak = float(np.abs(np.frombuffer(pcm, dtype=np.int16)).max()) / 32767.0
                if peak > level_peak:
                    level_peak = peak

                now = time.time()

                # The audio frames ARE the heartbeat for sentence assembly.
                # A held sentence must be released when the speaker stops,
                # and the message loop cannot do it: that loop only wakes
                # when Sarvam sends something, and a speaker who has stopped
                # generates nothing to wake it. Frames keep arriving whether
                # or not anyone is speaking, so checking here needs no timer
                # of its own. (A dedicated ticker task was tried and
                # reverted — an extra task in the ready queue measurably
                # delayed the message loop's discovery of a dropped
                # connection, which is a worse fault than a late caption.)
                released = assembler.due(now=now)
                if released:
                    _hand_off(released)

                if now - last_level_broadcast >= (1.0 / LEVEL_BROADCAST_HZ):
                    try:
                        await broadcaster.send({"type": "level", "peak": level_peak})
                    except Exception:
                        pass
                    # Stash latest peak so the SessionRecorder can attach
                    # it to each FINAL record — a single column to spot
                    # mic-mute / mic-gain incidents in the JSONL after the
                    # fact.
                    if state is not None:
                        state["last_audio_level"] = level_peak
                    level_peak = 0.0
                    last_level_broadcast = now

                if peak >= PEAK_THRESHOLD:
                    last_active = now
                    silence_streak_logged = False
                if now - last_active > HANGOVER_SEC:
                    skipped += 1
                    if keepalive_sec and now - last_sent >= keepalive_sec:
                        # A frame of digital silence, same geometry as the one
                        # we just gated. Holds the connection open without
                        # giving Sarvam anything to transcribe.
                        if len(silent_frame) != len(pcm):
                            silent_frame = bytes(len(pcm))
                        try:
                            await send_frame(silent_frame)
                        except Exception as e:
                            log.error(f"sender: keep-alive ws.transcribe() raised: {e!r}")
                            raise
                        last_sent = now
                        keepalives += 1
                    if not silence_streak_logged and last_active and (now - last_active) > 10:
                        held = (f" Connection held open by a keep-alive every "
                                f"{keepalive_sec:.0f}s." if keepalive_sec else "")
                        log.warning(
                            f"sender: 10s of silence — last loud chunk was "
                            f"{now - last_active:.0f}s ago. Mic gain too low? "
                            f"Threshold = {PEAK_THRESHOLD*100:.1f}% of full-scale."
                            + held
                        )
                        silence_streak_logged = True
                    continue

                sent += 1
                if not first_send_logged:
                    log.info(f"sender: got chunk 1 ({len(pcm)} bytes, peak={peak*100:.1f}%) → ws.transcribe()")
                t_pre = time.time()
                try:
                    await send_frame(pcm)
                except Exception as e:
                    log.error(f"sender: ws.transcribe() raised on chunk {sent}: {e!r}")
                    raise
                last_sent = now
                speech["last_audio_sent"] = now
                sent_log.append((now, len(pcm) / 2 / 16000))
                # Trimmed here as well as in the coverage check, which only
                # runs when min_coverage is set: off, this grew for the life
                # of the connection, about two entries a second.
                while sent_log and sent_log[0][0] < now - COVERAGE_WINDOW_SEC:
                    sent_log.popleft()
                if (force_flush_sec and speech["in_progress"]
                        and now - speech["last_cut"] >= force_flush_sec):
                    # Saaras finalises only on a pause. A swami who speaks for
                    # 12s without one would otherwise put those first words on
                    # the hall screen 12s+ late.
                    held_for = now - speech["last_cut"]
                    speech["last_cut"] = now
                    speech["flush_pending"] = True
                    log.info(f"sender: forced flush after {held_for:.1f}s of speech with no final")
                    try:
                        await ws.flush()
                    except _wse.ConnectionClosed:
                        raise          # the reconnect path owns a dead socket
                    except Exception as e:
                        # Optional, so it must never end the captions.
                        log.error(f"sender: forced flush raised {e!r}; carrying on")
                dt = time.time() - t_pre
                if not first_send_logged:
                    log.info(f"sender: chunk 1 acknowledged by SDK in {dt*1000:.0f}ms")
                    first_send_logged = True
                if dt > 0.4:
                    slow_sends += 1
                now = time.time()
                if now - last_report >= 5:
                    total = sent + skipped
                    pct   = (skipped / total * 100) if total else 0
                    log.info(f"sender: sent {sent}, skipped {skipped} silent "
                             f"({pct:.0f}% saved, {keepalives} keep-alive) in last "
                             f"{now-last_report:.1f}s "
                             f"(slow_sends={slow_sends}, last_dt={dt*1000:.0f}ms)")
                    sent, skipped, slow_sends, keepalives, last_report = 0, 0, 0, 0, now
            log.info("sender: audio_gen exhausted / stopped, flushing")
            try:
                await ws.flush()
            except Exception:
                pass
            sender_finished.set()

        sender_task = asyncio.create_task(sender())

        # If the sender dies on a NON-recoverable error (e.g. SDK validation
        # bug), surface it and end the session. If it dies because the WS
        # closed (ConnectionClosed), the outer reconnect loop will handle it
        # — don't set stop_event for that.
        def _on_sender_done(task):
            # However it ended, no more audio is going to the socket. Set
            # this first: the early returns below are all cases where the
            # receive side would otherwise wait on a socket with nothing
            # left to feed it.
            sender_finished.set()
            if task.cancelled():
                return
            exc = task.exception()
            if exc is None:
                return
            if isinstance(exc, _wse.ConnectionClosed):
                log.warning(f"sender task: WS closed ({type(exc).__name__}) "
                            "— reconnect loop will handle")
                return
            log.error(f"sender task died with unrecoverable error: {exc!r} — stopping session")
            stop_event.set()
        sender_task.add_done_callback(_on_sender_done)

        msg_counts: dict[str, int] = {}
        stale_backlog = False
        # Inbound messages seen. Only the drain watchdog below reads it, and
        # only to tell a silent socket from a busy one.
        inbound_seen = 0

        # The drain watchdog runs beside this loop rather than racing
        # it. Nothing may come between the socket and the `async for` below:
        # a single extra scheduling hop there delays the discovery of a
        # dropped connection, and in this repo's own tests that was enough to
        # let five more frames go out to a dead socket and swallow a
        # reconnect entirely. Same reason the note above rejects a ticker.
        async def _drain_watchdog():
            """End the session once the socket goes quiet after the flush.

            An IDLE window, not a total budget: it re-arms on every message,
            so a service still sending trailing transcripts is never cut off
            — only one that has gone silent without closing, which is the
            fault this exists for.

            It does nothing at all until the sender has stopped. Mid-katha a
            silent socket is normal — swami pauses — and ending the session
            over one would be far worse than the fault being fixed.
            """
            await sender_finished.wait()
            waited = 0.0
            while True:
                seen = inbound_seen
                await asyncio.sleep(SOCKET_DRAIN_SEC)
                waited += SOCKET_DRAIN_SEC
                if inbound_seen != seen and waited < SOCKET_DRAIN_MAX_SEC:
                    continue
                why = ("still sending after "
                       f"{SOCKET_DRAIN_MAX_SEC:.0f}s"
                       if inbound_seen != seen else
                       f"nothing received for {SOCKET_DRAIN_SEC:.0f}s")
                log.warning(
                    f"sarvam: {why} after the sender stopped — closing the "
                    "socket rather than waiting on one nothing will feed "
                    "again")
                _log_ws_keepalive_state(ws)
                await _close_speech_socket(ws, "drain watchdog")
                return

        drain_task = asyncio.create_task(_drain_watchdog())

        try:
            async for msg in ws:
                if stop_event.is_set():
                    break
                inbound_seen += 1

                if isinstance(msg, dict):
                    d = msg
                else:
                    d = {k: v for k, v in vars(msg).items() if not k.startswith("_")} if hasattr(msg, "__dict__") else {}
                    if hasattr(msg, "model_dump"):
                        d = msg.model_dump()

                # Sarvam Saaras v3 envelopes:
                #   {"type":"data",   "data":{"transcript":"...", "metrics":{...}}}
                #     → one final translated utterance.
                #   {"type":"events", "data":{"signal_type":"START_SPEECH"|"END_SPEECH", ...}}
                #     → VAD boundaries.
                envelope = d.get("type", "")
                inner = d.get("data") if isinstance(d.get("data"), dict) else {}

                if envelope == "data":
                    text = (inner.get("transcript") or inner.get("text") or "").strip()
                    msg_counts["transcript"] = msg_counts.get("transcript", 0) + 1
                    behind = (time.time() - speech["last_audio_sent"]
                              if speech["last_audio_sent"] else 0.0)
                    if text and lag_limit_sec and behind > lag_limit_sec:
                        # Nothing has been sent for `behind` seconds, so this
                        # final is about speech at least that old: Sarvam has
                        # a backlog our latency figure cannot see (7 Oct, the
                        # hall 10+ min behind). Its words are stale, so drop
                        # them, and a fresh connection starts from now.
                        log.warning(
                            f"sarvam: a final arrived {behind:.0f}s after the last "
                            f"audio sent, so the service is at least that far "
                            f"behind. Dropping it and reconnecting. Text: {text!r}")
                        stale_backlog = True
                        break
                    if text and min_coverage:
                        now = time.time()
                        dur = (inner.get("metrics") or {}).get("audio_duration")
                        if isinstance(dur, (int, float)):
                            final_log.append((now, float(dur)))
                        coverage = _window_coverage(sent_log, final_log, now)
                        if coverage is not None and coverage < min_coverage:
                            # Healthy sessions finalise 79-89% of what they
                            # hear. Far less, for minutes, while finals keep
                            # coming, is the service falling behind: 7 Oct
                            # 09:24-09:44 sat at 10-38% and drifted 11 min.
                            log.warning(
                                f"sarvam: finalised only {coverage:.0%} of the audio "
                                f"sent in the last {COVERAGE_WINDOW_SEC:.0f}s, so it is "
                                f"falling behind. Dropping this final and reconnecting. "
                                f"Text: {text!r}")
                            stale_backlog = True
                            break
                    if text:
                        dur = (inner.get("metrics") or {}).get("audio_duration")
                        suffix = f"  [{dur:.2f}s]" if isinstance(dur, (int, float)) else ""
                        log.info(f"FINAL  ▶ {text}{suffix}")
                        speech["last_cut"] = time.time()
                        # Hold the fragment until it is a whole sentence.
                        # See SentenceAssembler at module top for why.
                        ready = assembler.add(text, now=time.time())
                        if speech["flush_pending"]:
                            # A forced fragment goes out now. The swami is not
                            # pausing, so the assembler's quiet window would
                            # hold it and spend the time the flush saved.
                            speech["flush_pending"] = False
                            ready = ready or assembler.flush()
                        if ready:
                            _hand_off(ready)
                    else:
                        log.info(f"{speech_tag}: empty data msg — inner={inner}")
                elif envelope == "events":
                    sig = inner.get("signal_type") or inner.get("event_type") or "?"
                    msg_counts[f"event:{sig}"] = msg_counts.get(f"event:{sig}", 0) + 1
                    if sig == "START_SPEECH":
                        log.info(f"{speech_tag}: VAD start")
                        speech["in_progress"] = True
                        speech["last_cut"] = time.time()
                        await broadcaster.send({"type": "partial", "text": "…"})
                    elif sig == "END_SPEECH":
                        log.info(f"{speech_tag}: VAD end")
                        speech["in_progress"] = False
                        await broadcaster.send({"type": "partial", "text": ""})
                    else:
                        log.info(f"{speech_tag}: event signal_type={sig!r} inner={inner}")
                elif envelope == "error":
                    log.error(f"{speech_tag} ERROR: {d}")
                else:
                    msg_counts[envelope] = msg_counts.get(envelope, 0) + 1
                    log.info(f"{speech_tag}: unknown envelope={envelope!r} d={d}")
        finally:
            # Stop the sender FIRST. The receive loop has ended, so nothing
            # sent from here on can come back as a caption; audio it pulls off
            # the queue now goes into a dead socket and is lost. Left on the
            # queue, the next connection transcribes it. This used to come
            # after the in-flight wait below, which let the sender drain up to
            # SENTENCE_DRAIN_SEC of speech into the closing session, and left a
            # watchdog reconnect with no audio to reconnect for.
            #
            # Cancel REPEATEDLY until it has actually stopped. On Python
            # 3.10/3.11, `asyncio.wait_for` (which the queue consumer reads
            # through) drops a cancellation that lands in the same tick as the
            # `get()` it wraps completing, and the sender simply carries on:
            # streaming into a socket nothing reads, and, with a live mic that
            # never runs dry, never finishing, so this block would wait on it
            # for ever. Fixed in 3.12's wait_for; this holds on either.
            # Every tick at first, because each tick the sender is left alone
            # it can take another frame off the queue; then gently, so a
            # sender slow to unwind cannot spin the event loop.
            ticks = 0
            while not sender_task.done():
                sender_task.cancel()
                ticks += 1
                if ticks <= 200:
                    await asyncio.sleep(0)
                else:
                    await asyncio.wait({sender_task}, timeout=0.05)
            # Say the last words of the katha. A session that ends while a
            # sentence is still being assembled must not swallow it.
            tail = assembler.flush()
            if tail and not stale_backlog:
                _hand_off(tail)
            # Let anything still in flight finish, so the last words of the
            # katha are actually said — but never hang the shutdown on a
            # wedged translator.
            if in_flight:
                try:
                    await asyncio.wait_for(
                        asyncio.gather(*in_flight, return_exceptions=True),
                        timeout=SENTENCE_DRAIN_SEC)
                except (asyncio.TimeoutError, Exception):
                    log.warning("gave up waiting for captions still publishing")
                for task in list(in_flight):
                    task.cancel()
            # The watchdog goes LAST, and deliberately so. Every `await` in
            # this block would be a window in which the sender pushed more
            # audio at a socket that is already gone, which is why the
            # sender is cancelled at the top.
            if not drain_task.done():
                drain_task.cancel()
                try:
                    await drain_task
                except (asyncio.CancelledError, Exception):
                    pass

        if msg_counts:
            summary = ", ".join(f"{k}={v}" for k, v in sorted(msg_counts.items()))
            log.info(f"{speech_tag} session summary: {summary}")
        else:
            log.warning(f"{speech_tag} session summary: NO messages received from the speech service")


# ── HTTP handlers ─────────────────────────────────────────────────────────────

async def handle_config(request: web.Request):
    """Single-shot boot config for the React UI. Branding + defaults +
    language matrix in one round-trip. Fetched once on app mount; the
    response is small enough that no caching is needed."""
    return web.json_response({
        "appName":       APP_NAME,
        "accentHsl":     ACCENT_HSL,
        "defaultSource": DEFAULT_SOURCE_LANG,
        "defaultTarget": DEFAULT_TARGET_LANG,
        "sarvamLangs":   [list(p) for p in SARVAM_LANGS],
        "mayuraLangs":   sorted(MAYURA_LANGS),
        "sarvamModels":  SARVAM_MODELS,
    })


async def handle_devices(request: web.Request):
    # So the operator page lists an input plugged in after the server started.
    reread_audio_devices(request.app["state"])
    devices = list_audio_devices()
    return web.json_response({"devices": devices})


async def _stop_monitor(app) -> None:
    """Stop the always-on level monitor and wait for it to release the
    device. Idempotent — does nothing if no monitor is running."""
    state = app["state"]
    ev   = state.get("monitor_stop_event")
    task = state.get("monitor_task")
    if ev: ev.set()
    if task and not task.done():
        try:
            await asyncio.wait_for(task, timeout=2.0)
        except (asyncio.TimeoutError, Exception):
            task.cancel()
            try: await task
            except Exception: pass
    state["monitor_task"] = None
    state["monitor_stop_event"] = None


async def handle_monitor_start(request: web.Request):
    """Open the given input device and start broadcasting level events. The
    operator's audio meter pulls from these so they can verify the mic is
    hot before pressing Start.
    """
    app = request.app
    state = app["state"]
    if state.get("caption_task") and not state["caption_task"].done():
        return web.json_response({"ok": False, "reason": "transcribing"}, status=409)
    body = await request.json()
    device = body.get("device")
    if device in (None, ""):
        return web.Response(status=400, text="device required")
    # Stop any existing monitor first (device change, etc.)
    await _stop_monitor(app)
    stop_event = asyncio.Event()
    state["monitor_stop_event"] = stop_event
    state["monitor_task"] = asyncio.create_task(
        audio_monitor_loop(device, app["broadcaster"], stop_event)
    )
    return web.json_response({"ok": True})


async def handle_monitor_stop(request: web.Request):
    await _stop_monitor(request.app)
    return web.json_response({"ok": True})


async def handle_start(request: web.Request):
    app = request.app
    state = app["state"]
    if state.get("caption_task") and not state["caption_task"].done():
        return web.Response(status=409, text="Already running")

    body = await request.json()
    source  = body.get("source", "device")   # audio source: device | file
    device  = body.get("device")             # an index in today's device list
    file    = body.get("file")
    seconds = body.get("seconds")
    sarvam_cfg = body.get("sarvam") or {}
    gate_cfg   = body.get("gate")   or {}
    # Language pair — keyed `source_lang` / `target_lang` on the wire to
    # avoid colliding with the audio-`source` field above. If the JS posted
    # explicit values, prefer them; otherwise keep whatever was last set.
    src_lang = body.get("source_lang")
    tgt_lang = body.get("target_lang")
    if src_lang in SARVAM_LANG_CODES:
        state["source"] = src_lang
    if tgt_lang in SARVAM_LANG_CODES:
        state["target"] = tgt_lang
    state.setdefault("source", DEFAULT_SOURCE_LANG)
    state.setdefault("target", DEFAULT_TARGET_LANG)

    # Release the level monitor first so the device is available for the
    # real capture in sarvam_loop. CoreAudio gives exclusive access on macOS.
    # Also so the device list can be re-read below: never under an open stream.
    await _stop_monitor(app)

    # A device by name (and optionally host API) is looked up in today's list,
    # because Windows renumbers the inputs between boots. The list is re-read
    # first, so a device plugged in, disabled or re-enabled since the server
    # started is seen as it is now. The name wins over any index sent with it;
    # the index only chooses between entries of that name.
    # From here to the capture task being created there is no await, so
    # nothing can re-read the list between the lookup and the capture.
    device_name = body.get("device_name")
    if source != "file" and device_name:
        host_api = body.get("device_host_api") or ""
        reread_audio_devices(state)
        found = resolve_device(list_audio_devices(), device_name, host_api,
                               index=device)
        if found is None:
            refusal = no_device_named(device_name, host_api)
            log.warning(f"start refused: {refusal}")
            return web.Response(status=400, text=refusal)
        device = found["id"]

    broadcaster: Broadcaster = app["broadcaster"]
    use_pp: bool = app["use_pp"]

    if source == "file":
        if not file or not Path(file).exists():
            return web.Response(status=400, text=f"File not found: {file}")
        audio_gen = audio_from_file(file, seconds)
    else:
        audio_gen = audio_from_device(device, state=state)

    stop_event = asyncio.Event()
    state["stop_event"] = stop_event
    # Remember audio_source + device so a mid-session page refresh can
    # re-sync the operator UI (dropdown selection, mic/file radio). Without
    # this the refresh defaults the dropdown to the first device and the
    # operator thinks the wrong mic is in use. NB: `audio_source` is the
    # mic/file selector — NOT to be confused with `state["source"]` which
    # holds the *language* source code (gu-IN, en-IN, …).
    state["audio_source"] = source
    state["device"]       = device
    state["file"]         = file

    # Open the per-session JSONL recorder. Header captures the config the
    # operator chose so a forensic look-back can reconstruct the pipeline
    # state (audio device, language pair, Sarvam knobs, gate thresholds).
    recorder: SessionRecorder | None = app.get("session_recorder")
    if recorder is not None:
        recorder.start({
            "audio_source": source,
            "device":       device,
            "file":         file,
            "seconds":      seconds,
            "source_lang":  state["source"],
            "target_lang":  state["target"],
            "sarvam":       sarvam_cfg,
            "gate":         gate_cfg,
        })

    state["caption_task"] = asyncio.create_task(
        sarvam_loop(audio_gen, broadcaster, use_pp, stop_event, state,
                    sarvam_cfg=sarvam_cfg, gate_cfg=gate_cfg)
    )
    log.info(f"Started: audio_source={source} device={device} file={file} seconds={seconds} "
             f"direction={state['source']}→{state['target']} sarvam={sarvam_cfg} gate={gate_cfg}")
    # Broadcast running=true so every connected tab (including overlays
    # opened elsewhere on the LAN) flips its Start→Stop state without
    # waiting for the operator to refresh. Mirrors the handle_ws snapshot
    # shape so clients can reuse the same handler.
    try:
        await broadcaster.send({
            "type":         "session_status",
            "running":      True,
            "lang_source":  state["source"],
            "lang_target":  state["target"],
            "audio_source": source,
            "device":       device,
            "file":         file,
        })
    except Exception:
        pass
    return web.json_response({
        "status": "started",
        "source": state["source"],
        "target": state["target"],
    })


async def handle_direction(request: web.Request):
    """POST /api/direction {source: "<lang>", target: "<lang>"}.

    Mutates the server-side language pair. If a session is running, closes
    the live Sarvam WS so the reconnect loop picks up the new mode + lang.
    Idle case: just persists; the next /api/start uses it.

    YouTube CC fan-out is driven from the FINAL handler (per-feed target_lang
    via FeedRegistry), so this handler does NOT have to cascade lang values
    to feeds — they each carry their own.
    """
    app = request.app
    state = app["state"]
    body = await request.json()
    src = body.get("source")
    tgt = body.get("target")
    if src not in SARVAM_LANG_CODES or tgt not in SARVAM_LANG_CODES:
        return web.Response(status=400,
                            text=f"source and target must each be one of "
                                 f"{sorted(SARVAM_LANG_CODES)} — got src={src!r}, tgt={tgt!r}")
    prev_src = state.get("source", DEFAULT_SOURCE_LANG)
    prev_tgt = state.get("target", DEFAULT_TARGET_LANG)
    state["source"] = src
    state["target"] = tgt
    # If a session is live, close the current Sarvam WS to trigger reconnect
    # with the new direction. audio_gen, browser tabs, transcript, PP id all
    # survive.
    ws_client = state.get("sarvam_ws")
    if ws_client is not None:
        log.info(f"flip: {prev_src}→{prev_tgt}  ⇒  {src}→{tgt}")
        await _close_speech_socket(ws_client, "direction flip")
    else:
        log.info(f"flip: {prev_src}→{prev_tgt}  ⇒  {src}→{tgt}  (no live session — applied to state only)")
    # Broadcast the new lang pair to every connected client so the
    # operator's other tabs and the overlay all reflect the flip. Same
    # message shape the WS-connect snapshot uses, so the React handler
    # can reuse its existing session_status handler.
    broadcaster: Broadcaster = app["broadcaster"]
    task   = state.get("caption_task")
    is_run = bool(task and not task.done())
    try:
        await broadcaster.send({
            "type":         "session_status",
            "running":      is_run,
            "lang_source":  src,
            "lang_target":  tgt,
            "audio_source": state.get("audio_source"),
            "device":       state.get("device"),
            "file":         state.get("file"),
        })
    except Exception:
        pass
    return web.json_response({
        "ok": True, "source": src, "target": tgt,
        "previous_source": prev_src, "previous_target": prev_tgt,
    })


async def handle_stop(request: web.Request):
    state = request.app["state"]
    if ev := state.get("stop_event"):
        ev.set()
    if task := state.get("caption_task"):
        task.cancel()
    return web.json_response({"status": "stopped"})


# ── mDNS service advertisement ────────────────────────────────────────────────
#
# Caption sidecars (e.g. Raspberry Pi displays) use this to auto-discover the
# captions tool wherever it's running on the local network — operator can
# shift the tool to a laptop or a different Mac and clients re-connect without
# config.
#
# Service type: _captions._tcp.local. (custom, no IANA reg — local-link only)
# Properties:   path=/ws (WebSocket endpoint), version=1 (protocol version)

CAPTIONS_SERVICE_TYPE = "_captions._tcp.local."

def _detect_local_ip() -> str:
    """Best-effort local IP detection. Uses the UDP-connect trick so the
    kernel picks the interface that would route to a public address (no actual
    packets are sent). Falls back to 127.0.0.1 if everything fails."""
    import socket as _sock
    s = _sock.socket(_sock.AF_INET, _sock.SOCK_DGRAM)
    try:
        # Connect to a public IP; the kernel binds the socket to whichever
        # local interface routes outbound, which gives us the LAN-facing IP.
        s.connect(("8.8.8.8", 1))
        return s.getsockname()[0]
    except Exception:
        try:
            return _sock.gethostbyname(_sock.gethostname())
        except Exception:
            return "127.0.0.1"
    finally:
        try: s.close()
        except Exception: pass


_DNS_LABEL_MAX = 63   # bytes, RFC 1035; zeroconf refuses a longer instance name


def _mdns_names(hostname: str) -> tuple[str, str]:
    """(instance label, server name) for the advert, both within DNS limits.

    The instance is unique on the LAN by carrying the hostname, so two
    captions tools coming up at once (rare) don't collide. A long hostname
    (cloud VMs, some domain-joined PCs) is shortened and given a hash of the
    full name, so it stays unique. Sidecars browse by service type; nothing
    reads the instance name back.
    """
    import hashlib
    short = (hostname or "").split(".")[0] or "live-captions"
    instance = f"captions-{short}"
    if len(instance.encode("utf-8")) > _DNS_LABEL_MAX:
        digest = hashlib.sha1(short.encode("utf-8")).hexdigest()[:8]
        head = instance.encode("utf-8")[:_DNS_LABEL_MAX - len(digest) - 1]
        instance = head.decode("utf-8", "ignore").rstrip("-") + "-" + digest
    # The server name is a host name: letters, digits and hyphens only.
    host = re.sub(r"[^A-Za-z0-9-]+", "-", short).strip("-")[:_DNS_LABEL_MAX].strip("-")
    return instance, f"{host or 'live-captions'}.local."


async def register_mdns_service(port: int) -> tuple[object, object] | None:
    """Register the captions tool as `_captions._tcp.local.` on mDNS.
    Returns (zc, info) so main() can unregister on shutdown. Returns None
    if zeroconf isn't importable (graceful degradation — Pi sidecars can
    still connect via an explicit CAPTIONS_WS_URL env override)."""
    try:
        from zeroconf.asyncio import AsyncZeroconf
        from zeroconf import ServiceInfo
    except ImportError as e:
        log.warning(f"mDNS: zeroconf not available ({e}); Pi sidecars will need "
                    f"CAPTIONS_WS_URL set explicitly")
        return None
    import socket as _sock
    # The advert is a convenience for sidecars. Nothing about it may stop the
    # server: a name zeroconf refuses, no usable interface, a busy 5353 all
    # end here as a warning, with captions carrying on.
    zc = None
    try:
        ip = _detect_local_ip()
        instance, server = _mdns_names(_sock.gethostname())
        info = ServiceInfo(
            type_=CAPTIONS_SERVICE_TYPE,
            name=f"{instance}.{CAPTIONS_SERVICE_TYPE}",
            addresses=[_sock.inet_aton(ip)],
            port=port,
            properties={
                b"path":    b"/ws",
                b"version": b"1",
            },
            server=server,
        )
        zc = AsyncZeroconf()
        await zc.async_register_service(info)
    except Exception as e:
        log.warning(f"mDNS: registration failed ({e}); Pi sidecars will need "
                    f"CAPTIONS_WS_URL set explicitly")
        if zc is not None:
            try:
                await zc.async_close()
            except Exception:
                pass
        return None
    log.info(f"mDNS: advertising as '{instance}' at {ip}:{port} "
             f"(type {CAPTIONS_SERVICE_TYPE})")
    return zc, info


async def unregister_mdns_service(handle) -> None:
    if handle is None:
        return
    zc, info = handle
    try:
        await zc.async_unregister_service(info)
    except Exception:
        pass
    try:
        await zc.async_close()
    except Exception:
        pass


async def handle_ws(request: web.Request):
    broadcaster: Broadcaster = request.app["broadcaster"]
    ws = web.WebSocketResponse()
    await ws.prepare(request)
    broadcaster.add(ws)
    log.info(f"WS connected ({len(broadcaster._clients)} clients)")
    # Snapshot the YT pusher state to the freshly-connected tab so the toggle
    # / delay / status pill reflect current values without waiting for the
    # next periodic broadcast.
    pusher: YouTubeCaptionPusher | None = request.app.get("yt_pusher")
    if pusher is not None:
        try:
            await ws.send_str(json.dumps({"type": "yt_status", **pusher.status()}))
        except Exception:
            pass
    # Snapshot session state so a tab that refreshed mid-session paints
    # the right button (■ Stop, not ▶ Start), the right direction pill,
    # and the right input device. Without this, the browser would let the
    # operator click Start and get a 409 "Already running", and the device
    # dropdown would default to the first option rather than the one
    # actually in use.
    state = request.app["state"]
    task   = state.get("caption_task")
    is_run = bool(task and not task.done())
    try:
        await ws.send_str(json.dumps({
            "type":         "session_status",
            "running":      is_run,
            "lang_source":  state.get("source", DEFAULT_SOURCE_LANG),
            "lang_target":  state.get("target", DEFAULT_TARGET_LANG),
            "audio_source": state.get("audio_source"),
            "device":       state.get("device"),
            "file":         state.get("file"),
        }))
    except Exception:
        pass
    # Snapshot the speech-service link state. A broadcast only reaches the
    # tabs that were open when it went out, so without this a tab opened —
    # or refreshed — during an outage would show an empty caption bar and no
    # reason for it, which is exactly the ambiguity this state exists to end.
    try:
        await ws.send_str(json.dumps(state.get("connection") or CONNECTION_IDLE))
    except Exception:
        pass
    # Snapshot the current YouTube CC feeds so a fresh tab paints the
    # Outputs list without having to trigger a write first. Mirrors the
    # rules snapshot below.
    feed_reg: FeedRegistry | None = request.app.get("feed_registry")
    if feed_reg is not None:
        try:
            await ws.send_str(json.dumps({
                "type":  "feeds_list",
                "feeds": feed_reg.list_for_wire(),
            }))
        except Exception:
            pass
    # Snapshot the current rules list so a fresh tab paints the Rules
    # sidebar without waiting for the next mutation broadcast.
    rules_reg: RulesRegistry | None = request.app.get("rules_registry")
    if rules_reg is not None:
        try:
            await ws.send_str(json.dumps({
                "type":  "rules_list",
                "rules": rules_reg.list_for_wire(),
            }))
        except Exception:
            pass
    # Debug log replay so the Debug panel paints with history instead of
    # waiting for the next log event. After this, live records fan out
    # via _RingHandler.emit → broadcaster.send({type:"log", ...}).
    try:
        await ws.send_str(json.dumps({
            "type": "log_snapshot",
            "logs": list(_recent_logs),
        }))
    except Exception:
        pass
    try:
        async for _ in ws:
            pass
    finally:
        broadcaster.remove(ws)
    return ws


async def handle_feeds_list(request: web.Request):
    """GET /api/feeds → {feeds: [...]} — each feed's wire-safe status."""
    reg: FeedRegistry = request.app["feed_registry"]
    return web.json_response({"feeds": reg.list_for_wire()})


async def handle_feeds_create_or_update(request: web.Request):
    """POST /api/feeds. If body has `id` matching an existing feed → update.
    Else → create. Stream key updates land BEFORE the enabled flip so the
    pusher is configured first.
    """
    reg: FeedRegistry = request.app["feed_registry"]
    try:
        body = await request.json()
    except Exception:
        return web.Response(status=400, text="bad JSON")
    fid = body.get("id")
    # Validation
    target = body.get("target_lang")
    if target is not None and target not in SARVAM_LANG_CODES:
        return web.Response(status=400,
                            text=f"target_lang must be one of {sorted(SARVAM_LANG_CODES)}")
    if fid and fid in reg.feeds:
        f = await reg.update(
            fid,
            label       = body.get("label"),
            stream_key  = body.get("stream_key"),
            target_lang = target,
            enabled     = body.get("enabled")     if "enabled"     in body else None,
            advance_sec = body.get("advance_sec") if "advance_sec" in body else None,
        )
        return web.json_response({"ok": True, "feed": f.status_payload() if f else None})
    # Create
    stream_key = (body.get("stream_key") or "").strip()
    if not stream_key:
        return web.Response(status=400, text="stream_key required when creating a feed")
    if not target:
        target = DEFAULT_TARGET_LANG
    f = await reg.create(
        label       = body.get("label") or "(unnamed)",
        stream_key  = stream_key,
        target_lang = target,
        enabled     = bool(body.get("enabled", False)),
        advance_sec = float(body.get("advance_sec", 1.5)),
    )
    return web.json_response({"ok": True, "feed": f.status_payload()})


async def handle_feeds_delete(request: web.Request):
    """DELETE /api/feeds/<id> — permanently removes the feed (incl. its
    stream key). Operator can re-create by pasting the key again.
    """
    reg: FeedRegistry = request.app["feed_registry"]
    fid = request.match_info["fid"]
    ok = await reg.delete(fid)
    if not ok:
        return web.Response(status=404, text="no such feed")
    return web.json_response({"ok": True, "deleted": fid})


async def handle_feeds_enable(request: web.Request):
    """POST /api/feeds/<id>/enable — light-weight surface for external tools
    (Companion, curl, hotkeys). No body needed. Returns the feed snapshot."""
    reg: FeedRegistry = request.app["feed_registry"]
    fid = request.match_info["fid"]
    f = await reg.update(fid, enabled=True)
    if not f:
        return web.Response(status=404, text="no such feed")
    return web.json_response({"ok": True, "feed": f.status_payload()})


async def handle_feeds_disable(request: web.Request):
    """POST /api/feeds/<id>/disable — light-weight surface (see /enable)."""
    reg: FeedRegistry = request.app["feed_registry"]
    fid = request.match_info["fid"]
    f = await reg.update(fid, enabled=False)
    if not f:
        return web.Response(status=404, text="no such feed")
    return web.json_response({"ok": True, "feed": f.status_payload()})


async def handle_feeds_disable_all(request: web.Request):
    """POST /api/feeds/disable-all — kill-switch. Mutes every enabled feed
    in one call. Used by the sidebar "Disable all" button and as a panic
    button for ops (e.g. fire it from a Companion preset to hush all YT
    output during a service-wide announcement)."""
    reg: FeedRegistry = request.app["feed_registry"]
    n = 0
    for fid, f in list(reg.feeds.items()):
        if f.enabled:
            await reg.update(fid, enabled=False)
            n += 1
    return web.json_response({"ok": True, "disabled": n})


async def handle_feeds_enable_all(request: web.Request):
    """POST /api/feeds/enable-all — the opposite of disable-all. Skips
    feeds with no stream key (those can never go live)."""
    reg: FeedRegistry = request.app["feed_registry"]
    n = 0
    for fid, f in list(reg.feeds.items()):
        if (not f.enabled) and f.pusher and f.pusher.configured:
            await reg.update(fid, enabled=True)
            n += 1
    return web.json_response({"ok": True, "enabled": n})


# ── Rules REST endpoints ─────────────────────────────────────────────────────

async def handle_rules_list(request: web.Request):
    """GET /api/rules → {rules: [...]} — wire-safe rule snapshot."""
    reg: RulesRegistry = request.app["rules_registry"]
    return web.json_response({"rules": reg.list_for_wire()})


async def handle_rules_create_or_update(request: web.Request):
    """POST /api/rules. If body has `id` matching an existing rule → update.
    Else → create. Pattern + replacement are both required for creation
    (replacement may be the empty string only if `is_exclusion` is true,
    in which case it's normalised to "…")."""
    reg: RulesRegistry = request.app["rules_registry"]
    try:
        body = await request.json()
    except Exception:
        return web.Response(status=400, text="bad JSON")
    rid = body.get("id")
    pattern     = body.get("pattern")
    replacement = body.get("replacement")
    if replacement is None and bool(body.get("is_exclusion")):
        replacement = "…"
    if rid and rid in reg.rules:
        r = await reg.update(
            rid,
            pattern     = pattern,
            replacement = replacement,
            regex       = body.get("regex")   if "regex"   in body else None,
            enabled     = body.get("enabled") if "enabled" in body else None,
        )
        return web.json_response({"ok": True, "rule": r.to_wire() if r else None})
    # Create
    if not pattern or not pattern.strip():
        return web.Response(status=400, text="pattern required when creating a rule")
    if replacement is None:
        return web.Response(status=400, text="replacement required (use \"…\" for exclusions)")
    r = await reg.create(
        pattern     = pattern,
        replacement = replacement,
        regex       = bool(body.get("regex", False)),
        enabled     = bool(body.get("enabled", True)),
    )
    return web.json_response({"ok": True, "rule": r.to_wire()})


async def handle_rules_delete(request: web.Request):
    """DELETE /api/rules/<id> — permanent removal."""
    reg: RulesRegistry = request.app["rules_registry"]
    rid = request.match_info["rid"]
    ok = await reg.delete(rid)
    if not ok:
        return web.Response(status=404, text="no such rule")
    return web.json_response({"ok": True, "deleted": rid})


# ── Past-sessions browser ────────────────────────────────────────────────────
#
# captions/results/ holds one JSONL + one SRT per Start→Stop session
# (written by SessionRecorder). These endpoints expose them to the
# operator UI's Transcript tab so historical sessions are browsable
# without leaving the app.

def _session_id_from_path(p: Path) -> str:
    """Filename without extension acts as the stable session id."""
    return p.stem


def _scan_sessions(results_dir: Path, active_path: Path | None) -> list[dict]:
    """Walk results/, parse each JSONL's header + footer for metadata.
    Returns newest-first list. Reading just the first + last lines keeps
    this fast even for hour-long sessions.
    """
    if not results_dir.exists():
        return []
    out: list[dict] = []
    for jsonl in sorted(results_dir.glob("*.jsonl"), reverse=True):
        # Skip word-timing caches (`*-words.jsonl`) an older install may have left here.
        if "-words" in jsonl.stem:
            continue
        try:
            meta = _read_session_metadata(jsonl)
        except Exception as e:
            log.warning(f"_scan_sessions: skipping {jsonl.name}: {e!r}")
            continue
        # A real SessionRecorder file always has a session_start header
        # with an ISO timestamp. Anything else (orphan sample JSONLs,
        # ad-hoc test files) gets filtered out.
        if not meta.get("started_at"):
            continue
        sid = _session_id_from_path(jsonl)
        srt = jsonl.with_suffix(".srt")
        meta.update({
            "id":         sid,
            "jsonl_url":  f"/results/{jsonl.name}",
            "srt_url":    f"/results/{srt.name}" if srt.exists() else None,
            "active":     active_path is not None and active_path == jsonl,
            "size_bytes": jsonl.stat().st_size,
        })
        out.append(meta)
    return out


def _read_session_metadata(jsonl: Path) -> dict:
    """Pull session_start (first line) + session_stop (last line). Falls
    back gracefully when the session is still in progress (no stop record).
    """
    header: dict = {}
    footer: dict = {}
    # First line — session_start
    with jsonl.open("r", encoding="utf-8") as f:
        first = f.readline().strip()
        if first:
            try:
                rec = json.loads(first)
                if rec.get("type") == "session_start":
                    header = rec
            except Exception:
                pass
    # Last non-empty line — could be session_stop, or a partial line if
    # we're reading an in-progress session.
    try:
        with jsonl.open("rb") as f:
            f.seek(0, 2)
            end = f.tell()
            chunk = b""
            # Read backwards in 4 KB chunks until we find the last
            # newline-terminated line. Bounded so we don't read the
            # entire file for sessions with a long body.
            for back in range(1, 32):
                step = min(4096 * back, end)
                f.seek(max(0, end - step))
                chunk = f.read(step)
                if chunk.count(b"\n") >= 2:
                    break
            lines = [ln for ln in chunk.split(b"\n") if ln.strip()]
            if lines:
                try:
                    rec = json.loads(lines[-1])
                    if rec.get("type") == "session_stop":
                        footer = rec
                except Exception:
                    pass
    except Exception:
        pass
    return {
        "started_at":  header.get("ts", ""),
        "ended_at":    footer.get("ts", ""),
        "source_lang": header.get("source_lang", ""),
        "target_lang": header.get("target_lang", ""),
        "audio_source": header.get("audio_source", ""),
        "device":      header.get("device"),
        "file":        header.get("file"),
        "final_count": footer.get("final_count", 0),
        "elapsed_s":   footer.get("elapsed_s", 0.0),
    }


def _parse_session_finals(jsonl: Path) -> list[dict]:
    """Parse a session's JSONL into a wire-friendly finals[] list. Keeps
    rendering parity with the live in-memory transcript (same fields).
    """
    out: list[dict] = []
    with jsonl.open("r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except Exception:
                continue
            if rec.get("type") != "final":
                continue
            out.append({
                "ts":          rec.get("ts", ""),
                "elapsed_s":   rec.get("elapsed_s", 0.0),
                "raw":         rec.get("raw", ""),
                "text":        rec.get("corrected") or rec.get("raw") or "",
                "rules_fired": rec.get("rules_fired") or [],
                "audio_level": rec.get("audio_level"),
            })
    return out


async def handle_sessions_list(request: web.Request):
    """GET /api/sessions → {sessions: [...]} newest first.
    Includes the currently-active session as `active: true` if any.
    """
    recorder: SessionRecorder = request.app["session_recorder"]
    results_dir = recorder.results_dir
    active_path = recorder.path if recorder.is_active() else None
    sessions = _scan_sessions(results_dir, active_path)
    return web.json_response({"sessions": sessions})


async def handle_session_get(request: web.Request):
    """GET /api/sessions/<id> → full session: header metadata + finals[]."""
    recorder: SessionRecorder = request.app["session_recorder"]
    results_dir = recorder.results_dir
    sid = request.match_info["sid"]
    # Resolve id → path; reject anything that tries to escape the dir.
    jsonl = results_dir / f"{sid}.jsonl"
    try:
        jsonl_resolved = jsonl.resolve()
        results_resolved = results_dir.resolve()
        if not str(jsonl_resolved).startswith(str(results_resolved) + os.sep) and jsonl_resolved.parent != results_resolved:
            return web.Response(status=400, text="bad session id")
    except Exception:
        return web.Response(status=400, text="bad session id")
    if not jsonl.exists():
        return web.Response(status=404, text="no such session")
    active_path = recorder.path if recorder.is_active() else None
    meta = _read_session_metadata(jsonl)
    meta["id"] = sid
    meta["active"] = active_path is not None and active_path == jsonl
    meta["jsonl_url"] = f"/results/{jsonl.name}"
    srt = jsonl.with_suffix(".srt")
    meta["srt_url"] = f"/results/{srt.name}" if srt.exists() else None
    finals = _parse_session_finals(jsonl)
    return web.json_response({"session": meta, "finals": finals})


async def handle_session_delete(request: web.Request):
    """DELETE /api/sessions/<id> → remove JSONL + SRT from disk. Refuses
    to delete the active session (operator must stop first).
    """
    recorder: SessionRecorder = request.app["session_recorder"]
    results_dir = recorder.results_dir
    sid = request.match_info["sid"]
    jsonl = results_dir / f"{sid}.jsonl"
    try:
        jsonl_resolved = jsonl.resolve()
        results_resolved = results_dir.resolve()
        if jsonl_resolved.parent != results_resolved:
            return web.Response(status=400, text="bad session id")
    except Exception:
        return web.Response(status=400, text="bad session id")
    if not jsonl.exists():
        return web.Response(status=404, text="no such session")
    if recorder.is_active() and recorder.path == jsonl:
        return web.Response(status=409, text="cannot delete the active session — stop it first")
    srt = jsonl.with_suffix(".srt")
    try:
        jsonl.unlink()
        if srt.exists(): srt.unlink()
    except Exception as e:
        return web.Response(status=500, text=str(e))
    return web.json_response({"ok": True, "deleted": sid})


# The same ceiling as the app's client_max_size, which the streamed multipart
# read does not enforce by itself.
UPLOAD_AUDIO_MAX_BYTES = 2 * 1024**3
# Uploads are kept so a file can be re-run without re-uploading, but a hall PC
# is never tidied by hand: only the newest few stay.
UPLOAD_AUDIO_KEEP = 10


class _UploadTooLarge(Exception):
    pass


def _prune_uploads(uploads_dir: Path, keep: Path, limit: int) -> None:
    """Delete all but the newest `limit` uploads (never `keep`). Never raises."""
    try:
        files = sorted((p for p in uploads_dir.iterdir() if p.is_file()),
                       key=lambda p: p.stat().st_mtime, reverse=True)
    except OSError:
        return
    for old in files[limit:]:
        if old == keep:
            continue
        try:
            old.unlink()
            log.info(f"upload-audio: removed an old upload, {old.name}")
        except OSError:
            pass


async def handle_upload_audio(request: web.Request):
    """POST /api/upload-audio — multipart upload, saves to captions/uploads/,
    returns {path, name, size} so the operator UI can then POST /api/start
    with source=file and the returned absolute path.

    The on-disk filename is timestamped + sanitized to avoid collisions and
    to keep the basename safe to embed in URLs. Files persist after the
    session — re-running with different language settings should not require
    a re-upload — but only the newest UPLOAD_AUDIO_KEEP are kept, and one
    file is capped at UPLOAD_AUDIO_MAX_BYTES.
    """
    uploads_dir: Path = request.app["uploads_dir"]
    uploads_dir.mkdir(parents=True, exist_ok=True)

    reader = await request.multipart()
    field = await reader.next()
    while field is not None and field.name != "file":
        field = await reader.next()
    if field is None:
        return web.Response(status=400, text="missing 'file' part")

    orig = field.filename or "upload"
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", orig).strip("._") or "upload"
    stamp = time.strftime("%Y%m%d-%H%M%S")
    out_path = uploads_dir / f"{stamp}-{safe}"

    size = 0
    try:
        with out_path.open("wb") as f:
            while True:
                chunk = await field.read_chunk(64 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > UPLOAD_AUDIO_MAX_BYTES:
                    raise _UploadTooLarge()
                f.write(chunk)
    except _UploadTooLarge:
        out_path.unlink(missing_ok=True)
        return web.Response(
            status=413, text=f"that file is over {UPLOAD_AUDIO_MAX_BYTES // 1024**3} GB")
    except BaseException:
        # A dropped connection must not leave half a file behind for ever.
        out_path.unlink(missing_ok=True)
        raise

    _prune_uploads(uploads_dir, keep=out_path, limit=UPLOAD_AUDIO_KEEP)
    log.info(f"upload-audio: saved {size} bytes to {out_path}")
    return web.json_response({
        "ok":   True,
        "path": str(out_path),
        "name": orig,
        "size": size,
    })


# What each caption surface says it is doing, keyed by the id it reports.
#
# 🔴 This exists because the overlay runs inside vMix's browser input on an
# unattended machine in Bolton, where NOBODY CAN OPEN DEVTOOLS. The overlay
# publishes its state as a DOM attribute, which is readable from a browser and
# useless from a terminal — so the one question worth asking of a hall screen,
# "what do you think you are showing right now?", had no answer from outside.
#
# Added after a deploy on the mandir PC could not report these numbers back:
# from that machine, only the server log or an HTTP endpoint can be read.
#
# Bounded, and last-write-wins per surface: this is a status board, not a log.
_overlay_reports: dict[str, dict] = {}
MAX_OVERLAY_REPORTS = 16

# Past this, capture has stopped being fed at all: the device has gone, been
# taken by another process, or lost its permission. Frames arrive every 500 ms,
# so ten missed frames is not a hiccup.
CAPTURE_STALLED_AFTER_SEC = 5.0

# Past this, audio is arriving but none of it is above the silence gate. A
# katha contains long deliberate pauses, so this is set well beyond any of
# them — the fault it names is a dead or muted mixer feed, which delivers a
# flawless stream of digital silence and leaves every other counter healthy.
CAPTURE_SILENT_AFTER_SEC = 30.0

# Past this, captions have stopped reaching the hall even though audio is
# still being captured — the speech-service link, the translator or the
# publish path. The capture side is not at fault, so the verdict does not
# change; `why` names it, because a 37-second gap with nobody able to say why
# is what this endpoint was widened for.
CAPTION_GAP_WORTH_NAMING_SEC = 20.0

# Past this, a surface is no longer describing anything that exists.
#
# 🔴 Found on the mandir PC: its test browser was closed and the surface kept
# listing, correctly aged — but its `budget` and `opacity` still read exactly
# like live values. `age_sec` alone makes the reader know the threshold and do
# the arithmetic; someone glancing at a status board under time pressure will
# not. Surfaces report every 5s, so three missed reports is dead.
OVERLAY_STALE_AFTER_SEC = 15.0


# A real report is about 1-2 KB (12 short lines and a dozen numbers).
OVERLAY_REPORT_MAX_BYTES = 64 * 1024


def _report_state(state) -> dict:
    """The `state` a surface reports, kept small: at most 24 keys, scalar
    values only, strings cut to 64 characters. It is diagnostics, echoed by
    /api/overlay-status, and must not become a place to park data."""
    if not isinstance(state, dict):
        return {}
    out = {}
    for k, v in list(state.items())[:24]:
        if isinstance(v, (bool, int, float)) or v is None:
            out[str(k)[:32]] = v
        elif isinstance(v, str):
            out[str(k)[:32]] = v[:64]
    return out


async def handle_overlay_report(request: web.Request):
    """POST /api/overlay-report — a caption surface publishing its own state.

    Fire-and-forget from the browser's point of view. It must never be able to
    take a caption surface down, so every failure here is swallowed into a 200:
    a diagnostics channel that can break the thing it reports on is worse than
    no diagnostics channel.
    """
    # Read at most OVERLAY_REPORT_MAX_BYTES. The app's client_max_size is set
    # for audio uploads (gigabytes) and applies to every route, so without a
    # limit here one bad client could pin that much memory with one report.
    try:
        raw = await request.content.read(OVERLAY_REPORT_MAX_BYTES + 1)
    except Exception:
        return web.json_response({"ok": False, "reason": "unreadable"})
    if len(raw) > OVERLAY_REPORT_MAX_BYTES:
        return web.json_response({"ok": False, "reason": "too large"})
    try:
        body = json.loads(raw)
    except Exception:
        return web.json_response({"ok": False, "reason": "unparseable"})
    if not isinstance(body, dict):
        return web.json_response({"ok": False, "reason": "not an object"})

    surface = str(body.get("surface") or "unknown")[:64]
    if surface not in _overlay_reports and len(_overlay_reports) >= MAX_OVERLAY_REPORTS:
        # A page that reloads with a fresh id each time must not grow this
        # without bound. Drop the oldest.
        oldest = min(_overlay_reports, key=lambda k: _overlay_reports[k].get("at", 0))
        _overlay_reports.pop(oldest, None)

    # `shown` is the SEQUENCE of lines that reached the screen; `on_screen` is
    # only the latest. The board reports every 5s and a line changes every ~2s,
    # so a snapshot alone cannot answer "did the whole sentence appear, and in
    # order?" — it will always miss some of them.
    shown = body.get("shown") or []
    if not isinstance(shown, list):
        shown = []

    # 🔴 The lines are kept SEPARATE as well as joined. `on_screen` reads as one
    # sentence, which is what a person wants; but the claim this whole display
    # makes is that a WHOLE line moves up at a time, and a joined string cannot
    # be used to check it — two lines and one long line look identical. The
    # reader diagnosing a half-line on the hall screen needs the boundaries.
    on_screen_lines = body.get("onScreenLines") or []
    if not isinstance(on_screen_lines, list):
        on_screen_lines = []

    # Which caption profile the surface's URL named, and whether the page it
    # was served had it. Anything not of that shape is dropped to None rather
    # than refused — see the docstring.
    profile = body.get("profile")
    if isinstance(profile, dict) and isinstance(profile.get("found"), bool):
        profile = {"name": str(profile.get("name") or "")[:64],
                   "found": profile["found"]}
    else:
        profile = None

    _overlay_reports[surface] = {
        "at":              time.time(),
        "state":           _report_state(body.get("state")),
        "on_screen":       str(body.get("onScreen") or "")[:400],
        "on_screen_lines": [str(x)[:200] for x in on_screen_lines[:8]],
        "shown":           [str(x)[:200] for x in shown[-12:]],
        "profile":         profile,
    }
    return web.json_response({"ok": True})


def _sec_ago(at: float | None, now: float) -> float | None:
    """Seconds since `at`, or None if it never happened.

    A raw epoch timestamp is not an answer to anyone reading this JSON on a
    phone at the back of a mandir, and the arithmetic is exactly what a
    person under time pressure gets wrong. Clamped at zero because a clock
    that has stepped backwards must not report a negative age as if it meant
    something.
    """
    if at is None:
        return None
    try:
        return round(max(0.0, now - float(at)), 1)
    except (TypeError, ValueError):
        return None


def _queue_depth(q) -> int | None:
    """How many audio chunks are waiting. None when there is no queue."""
    try:
        return int(q.qsize())
    except Exception:
        return None


def _describe_capture(state: dict | None, now: float) -> tuple[dict, str, str]:
    """The input side of the pipeline: (capture block, verdict, why).

    🔴 The caption surfaces can only report what they were GIVEN. If the
    overlay is healthy and the audio has stopped, every field on the surface
    side reads fine and the hall still has no subtitles — that is how a
    37-second caption gap once went undiagnosed from outside. This is the
    half of the board that can tell those two apart.
    """
    state = state if isinstance(state, dict) else {}

    task      = state.get("caption_task")
    task_done = bool(task is not None and getattr(task, "done", lambda: False)())
    running   = bool(state.get("capture_running")) and not task_done

    started_at   = state.get("capture_started_at")
    last_audio   = state.get("last_audio_at")
    last_loud    = state.get("last_loud_audio_at")
    last_final   = state.get("last_final_at")
    audio_ago    = _sec_ago(last_audio, now)
    loud_ago     = _sec_ago(last_loud,  now)
    final_ago    = _sec_ago(last_final, now)

    conn = state.get("connection")
    conn = conn if isinstance(conn, dict) else {}

    device_drops  = state.get("capture_queue_drops") or 0
    session_drops = state.get("session_queue_drops") or 0

    capture = {
        "running":                 running,
        "audio_source":            state.get("audio_source"),
        "device":                  state.get("device"),
        "file":                    state.get("file"),
        "source_lang":             state.get("source"),
        "target_lang":             state.get("target"),
        "running_for_sec":         _sec_ago(started_at, now) if running else None,
        "stopped_sec_ago":         None if running else _sec_ago(state.get("capture_ended_at"), now),
        "link_state":              conn.get("state"),
        "link_reason":             conn.get("reason"),
        "last_audio_sec_ago":      audio_ago,
        "last_loud_audio_sec_ago": loud_ago,
        "last_final_sec_ago":      final_ago,
        # The pump's reading first — it is the only one that survives a link
        # outage. The sender's falls back in for a file replay, where there
        # is no device pump. Written as an explicit None test because the
        # pump resets the key to None at every session start, so `.get` with
        # a default would return that None and never reach the fallback, and
        # a peak of exactly 0.0 is a real reading that must not fall through.
        "last_audio_level":        (state.get("input_peak")
                                    if state.get("input_peak") is not None
                                    else state.get("last_audio_level")),
        "queue_depth":             _queue_depth(state.get("capture_queue")),
        "queue_max":               state.get("capture_queue_max"),
        "dropped_chunks":          device_drops + session_drops,
        "dropped_capture_queue":   device_drops,
        "dropped_session_queue":   session_drops,
        # Stated rather than left implicit: a reader deciding whether 41s is
        # bad should not have to find the thresholds in the source.
        "stalled_after_sec":       CAPTURE_STALLED_AFTER_SEC,
        "silent_after_sec":        CAPTURE_SILENT_AFTER_SEC,
    }

    where = _describe_audio_input(state)

    if not running:
        return capture, "not running", (
            "No capture session is running — nobody has pressed Start, or it "
            "stopped. Nothing can reach the hall screen until it is started."
        )

    ran_for = capture["running_for_sec"]
    if audio_ago is None:
        return capture, "silent", (
            f"Capture has been running {ran_for}s and NOT ONE audio chunk has "
            f"reached the pipeline from {where}. Check the input device is the "
            "right one, is not held by another program, and has microphone "
            "permission."
        )

    if audio_ago > CAPTURE_STALLED_AFTER_SEC:
        return capture, "silent", (
            f"No audio has arrived for {audio_ago}s from {where} (a chunk is "
            f"due every 0.5s). The audio source has stopped delivering — "
            "unplugged, switched off, or taken by another program."
        )

    if loud_ago is None or loud_ago > CAPTURE_SILENT_AFTER_SEC:
        heard = ("nothing above the silence gate since capture started"
                 if loud_ago is None else
                 f"nothing above the silence gate for {loud_ago}s")
        return capture, "silent", (
            f"Audio is arriving from {where} ({audio_ago}s ago) but {heard}. "
            "Either the speaker has stopped, or the feed is muted / the fader "
            "is down — both sound identical from here."
        )

    why = (f"Capturing from {where}: audio {audio_ago}s ago, speech "
           f"{loud_ago}s ago")
    # A link that has just dropped has not yet produced a long caption gap,
    # and it is about to. Say so now rather than in twenty seconds' time.
    if conn.get("state") == "disconnected":
        return capture, "capturing", (
            why + f", but the link to the speech service is DOWN "
            f"({conn.get('reason') or 'no reason given'}, attempt "
            f"{conn.get('attempt')}). The microphone is fine — captions have "
            "stopped because nothing can transcribe them."
        )
    if final_ago is None:
        why += (f", and no caption has been published in the {ran_for}s this "
                "session has been running — speech is being heard but nothing "
                "is coming out of the transcribe/translate path")
    elif final_ago > CAPTION_GAP_WORTH_NAMING_SEC:
        why += (f", but the last caption was {final_ago}s ago. Audio is being "
                f"captured and the link reads "
                f"{conn.get('state') or 'unknown'}, so the fault is after "
                "capture — transcribe, translate or publish. The server log "
                "names which")
    else:
        why += f", last caption {final_ago}s ago"
    return capture, "capturing", why + "."


def _describe_audio_input(state: dict) -> str:
    """The audio input in the words the person on the mandir PC picked it by."""
    source = state.get("audio_source")
    if source == "file":
        return f"file {state.get('file') or '(unnamed)'}"
    device = state.get("device")
    if device in (None, ""):
        return "the default input device"
    return f"input device {device}"


async def handle_overlay_status(request: web.Request):
    """GET /api/overlay-status — is a capture running, and what do the caption
    surfaces say they are showing?

    🔴 `verdict` and `why` are the whole point, and they are first in the
    response on purpose. The reader is a diagnostician on a locked Windows box
    inside vMix who cannot open devtools and cannot read this file, and `curl`
    is the only call they have. They should not have to interpret a single
    other field to know whether to look at the audio or at the screen.

    ⚠️ This must never be able to take the server down. It is a diagnostics
    path on a live production process, and a status endpoint that 500s during
    a fault is worse than no status endpoint — so every field is optional,
    every read is guarded, and a failure to build the answer is reported IN
    the answer rather than raised.
    """
    now = time.time()
    try:
        state = request.app.get("state")
    except Exception:
        state = None

    try:
        capture, verdict, why = _describe_capture(state, now)
    except Exception as e:
        log.error(f"/api/overlay-status: building the capture block raised {e!r}",
                  exc_info=True)
        capture = {"error": f"{type(e).__name__}: {e}"}
        verdict = "unknown"
        why = ("The server could not read its own capture state — this is a "
               "bug in the status endpoint, not necessarily in the capture.")

    surfaces = []
    for name, r in sorted(_overlay_reports.items(),
                          key=lambda kv: kv[1].get("at", 0), reverse=True):
        try:
            at = r.get("at", now)
            surface_state = r.get("state")
            surfaces.append({
                "surface":   name,
                "age_sec":   _sec_ago(at, now),
                # The last values are KEPT rather than blanked — what a surface
                # was showing when it stopped is evidence, and often the most
                # interesting thing on the board.
                "stale":     (now - at) > OVERLAY_STALE_AFTER_SEC,
                "on_screen": r.get("on_screen", ""),
                "on_screen_lines": r.get("on_screen_lines", []),
                "shown":     r.get("shown", []),
                **(surface_state if isinstance(surface_state, dict) else {}),
                # After the spread, so a `profile` inside the surface's own
                # state cannot replace the checked one.
                "profile":   r.get("profile"),
            })
        except Exception as e:
            # One malformed report must not cost the reader the whole board,
            # least of all the capture verdict above it.
            surfaces.append({"surface": name, "error": f"{type(e).__name__}: {e}"})

    try:
        profile_warnings = _describe_profile_warnings(surfaces)
    except Exception as e:
        log.error(f"/api/overlay-status: building profile_warnings raised {e!r}",
                  exc_info=True)
        profile_warnings = [f"could not check the surfaces' profiles: "
                            f"{type(e).__name__}: {e}"]

    return web.json_response({
        "verdict":  verdict,
        "why":      why,
        "at":       round(now, 1),
        "capture":  capture,
        "surfaces": surfaces,
        "profile_warnings": profile_warnings,
    })


def _describe_profile_warnings(surfaces: list[dict]) -> list[str]:
    """One plain sentence per live surface that asked for a profile that
    does not exist.

    The overlay never says so on the hall screen — it renders the defaults
    instead, because a wrong-looking caption beats a blank or a warning in
    front of the sabha. That makes this board the only place the fault is
    visible at all, so it is said here in words, not left as a `found: false`
    for somebody to spot. A stale surface is left out: it is not showing
    anything any more, and a warning about it would be noise.
    """
    out = []
    default = _read_default_profile_name()
    if default is not None and _profile_entry(default) is None:
        out.append(f"The hall default profile '{default}' does not exist — overlay "
                   "URLs without profile= are showing their stored layout.")
    for s in surfaces:
        p = s.get("profile")
        if not isinstance(p, dict) or p.get("found") is not False or s.get("stale"):
            continue
        out.append(f"{s.get('surface')} asked for profile '{p.get('name')}', "
                   "which does not exist — it is showing the default layout.")
    return out


# ── Caption profiles ─────────────────────────────────────────────────────
#
# A profile is a named set of overlay settings that the overlay URL can name
# (`/?overlay=1&profile=hall`) in place of carrying every setting itself.
#
# 🔴 Why this exists: the overlay URL lives in a vMix preset on the mandir PC
# (docs/adr/0002), and changing it means a person at that PC re-saving the
# preset with a clear hall. A profile moves the settings to this server, so
# the look can change from the operator page without anyone touching vMix.
# `profile` is a NEW query parameter, which the ADR allows; nothing in the
# existing vocabulary changes, and `&fs=80` etc. still win over a profile.
#
# Built-ins ship in the tracked `profiles.builtin.json`. Saved profiles are
# one file each under `data/profiles/` (gitignored — a hall's own). A saved
# profile with a built-in's name wins ("modified"); deleting it reverts.
#
# The server INLINES the profile into the page it serves, so the overlay has
# it at first paint without a second request (see `_spa_index_response`).
# It takes effect on the next page load only — there is no live push.

PROFILES_BUILTIN_PATH = app_config.resources_dir() / "profiles.builtin.json"
PROFILES_DIR          = app_config.profiles_dir()

PROFILE_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")

# A background's name is its content hash and type, chosen by the server. So a
# name is safe to put in a path or a URL as it stands, the same picture
# uploaded twice is one file, and a name can be cached for ever.
BACKGROUND_NAME_RE = re.compile(r"^[0-9a-f]{16}\.(png|jpg|webp)$")

# The allowlist: every key a profile may carry, as (kind, min, max). These are
# the overlay's own Settings field names (web/src/settings.ts), and the ranges
# are the ones the overlay clamps its URL parameters to. Anything else is
# refused, so a profile can never carry something the overlay does not read.
# A "size" is a number above zero: a zero-width caption area is a blank bar in
# the hall, so the overlay ignores one (applyProfile in web/src/settings.ts),
# and a profile it would quietly ignore must not be saved in the first place.
_PROFILE_FIELDS: dict[str, tuple[str, float | None, float | None]] = {
    "lines":              ("int",    1,    10),
    "areaX":              ("number", None, None),
    "areaY":              ("number", None, None),
    "areaW":              ("size",   None, None),
    "areaH":              ("size",   None, None),
    "blockEnabled":       ("bool",   None, None),
    "blockX":             ("number", None, None),
    "blockY":             ("number", None, None),
    "blockW":             ("size",   None, None),
    "blockH":             ("size",   None, None),
    "fontSize":           ("int",    8,    200),
    "fontWeight":         ("int",    100,  900),
    "fontFamily":         ("str",    None, 64),
    "bg":                 ("str",    None, 64),
    "overlayFitWidth":    ("bool",   None, None),
    "textBgOpacity":      ("number", 0,    1),
    "panelFixed":         ("bool",   None, None),
    "aiLabel":            ("bool",   None, None),
    "lineMinDwellSec":    ("number", 0.25, 10),
    "captionMaxDwellSec": ("number", 1,    120),
    # A picture from the background library (`/backgrounds/<name>`), or "" for
    # none. Only a library name: never a URL, so a profile cannot point the
    # hall screen at something on the internet or elsewhere on disk.
    "bgImage":            ("bgimage", None, None),
    "bgImageFit":         ("choice", None, None),
}

# The allowed values of each "choice" field above.
_PROFILE_CHOICES: dict[str, tuple[str, ...]] = {
    "bgImageFit": ("cover", "contain"),
}


class ProfileError(ValueError):
    """A profile name or settings object that cannot be accepted. The message
    names the key, because "invalid profile" tells the operator nothing."""


def _check_profile_name(name) -> str:
    if not isinstance(name, str) or not PROFILE_NAME_RE.match(name):
        raise ProfileError(
            f"profile name {name!r} is not allowed: use 1–32 lowercase letters, "
            "digits or hyphens, starting with a letter or digit")
    return name


def _validate_profile_settings(settings) -> dict:
    """`settings` checked against the allowlist, or ProfileError naming the
    first key that is wrong. Returns a clean copy (integral floats for int
    fields become ints — JSON has one kind of number)."""
    if not isinstance(settings, dict):
        raise ProfileError("settings must be a JSON object")
    out = {}
    for key, value in settings.items():
        spec = _PROFILE_FIELDS.get(key)
        if spec is None:
            raise ProfileError(f"'{key}' is not a profile setting")
        kind, lo, hi = spec
        if kind == "bool":
            # True is an int in Python and 1 is truthy in JS: neither is a bool.
            if type(value) is not bool:
                raise ProfileError(f"'{key}' must be true or false, not {value!r}")
        elif kind == "bgimage":
            if not isinstance(value, str) or (value and not BACKGROUND_NAME_RE.match(value)):
                raise ProfileError(f"'{key}' must be a background from the library, "
                                   f"or empty for none, not {str(value)[:80]!r}")
        elif kind == "choice":
            allowed = _PROFILE_CHOICES[key]
            if value not in allowed:
                raise ProfileError(f"'{key}' must be one of {', '.join(allowed)}, "
                                   f"not {str(value)[:80]!r}")
        elif kind == "str":
            if not isinstance(value, str):
                raise ProfileError(f"'{key}' must be a string")
            if len(value) > hi:
                raise ProfileError(f"'{key}' must be at most {int(hi)} characters")
            if any(ord(c) < 0x20 or ord(c) == 0x7f for c in value):
                raise ProfileError(f"'{key}' must not contain control characters")
        else:
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise ProfileError(f"'{key}' must be a number, not {value!r}")
            if value != value or value in (float("inf"), float("-inf")):
                raise ProfileError(f"'{key}' must be a finite number")
            if kind == "size" and value <= 0:
                raise ProfileError(f"'{key}' must be more than 0, not {value!r}")
            if kind == "int":
                if not float(value).is_integer():
                    raise ProfileError(f"'{key}' must be a whole number, not {value!r}")
                value = int(value)
            if (lo is not None and value < lo) or (hi is not None and value > hi):
                raise ProfileError(f"'{key}' must be between {lo:g} and {hi:g}, "
                                   f"not {value!r}")
        out[key] = value
    return out


# Built-ins are re-read when the file changes, and only then: a bad entry is
# logged once per edit rather than on every page load.
_builtin_profiles_cache: tuple[tuple, dict[str, dict]] | None = None


def _load_builtin_profiles() -> dict[str, dict]:
    """The built-in profiles, name → validated settings.

    Never raises. A missing or unparseable file means no built-ins, and a bad
    entry is skipped — either is logged, and neither may take the server or
    the overlay down: the overlay falls back to its defaults.
    """
    global _builtin_profiles_cache
    path = PROFILES_BUILTIN_PATH
    try:
        st = path.stat()
        key = (str(path), st.st_mtime_ns, st.st_size)
    except OSError:
        key = (str(path), None, None)
    if _builtin_profiles_cache is not None and _builtin_profiles_cache[0] == key:
        return _builtin_profiles_cache[1]

    out: dict[str, dict] = {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        log.warning(f"profiles: no built-in profiles file at {path}")
        raw = {}
    except (OSError, ValueError) as e:
        log.error(f"profiles: could not read built-in profiles {path} "
                  f"({type(e).__name__}: {e}) — no built-ins this run")
        raw = {}
    if not isinstance(raw, dict):
        log.error(f"profiles: {path} is not a JSON object — no built-ins this run")
        raw = {}
    for name, settings in raw.items():
        try:
            _check_profile_name(name)
            out[name] = _validate_profile_settings(settings)
        except ProfileError as e:
            log.error(f"profiles: built-in profile {name!r} in {path} skipped: {e}")
    _builtin_profiles_cache = (key, out)
    return out


def _profile_path(name: str) -> Path:
    return PROFILES_DIR / f"{name}.json"


def _read_saved_profile(name: str) -> dict | None:
    """{"settings", "saved_at"} for a saved profile, or None if there is no
    usable one. A file that exists but does not validate is logged and treated
    as absent, so a built-in of the same name shows through instead."""
    path = _profile_path(name)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as e:
        log.error(f"profiles: saved profile {path} unreadable "
                  f"({type(e).__name__}: {e}) — ignored")
        return None
    try:
        if not isinstance(raw, dict):
            raise ProfileError("file is not a JSON object")
        settings = _validate_profile_settings(raw.get("settings"))
    except ProfileError as e:
        log.error(f"profiles: saved profile {path} ignored: {e}")
        return None
    saved_at = raw.get("saved_at")
    return {"settings": settings,
            "saved_at": saved_at if isinstance(saved_at, str) else None}


def _saved_profile_names() -> list[str]:
    try:
        return sorted(p.stem for p in PROFILES_DIR.glob("*.json")
                      if p.is_file() and PROFILE_NAME_RE.match(p.stem))
    except OSError:
        return []


def _profile_entry(name: str, builtins: dict[str, dict] | None = None) -> dict | None:
    """The effective profile called `name`, or None. A saved profile beats a
    built-in of the same name; that is what "modified" means."""
    if builtins is None:
        builtins = _load_builtin_profiles()
    saved = _read_saved_profile(name)
    if saved is not None:
        return {"name": name,
                "source": "modified" if name in builtins else "saved",
                "settings": saved["settings"],
                "saved_at": saved["saved_at"]}
    if name in builtins:
        return {"name": name, "source": "builtin",
                "settings": dict(builtins[name]), "saved_at": None}
    return None


def _list_profiles() -> list[dict]:
    builtins = _load_builtin_profiles()
    names = sorted(set(builtins) | set(_saved_profile_names()))
    return [e for e in (_profile_entry(n, builtins) for n in names) if e is not None]


def _save_profile(name: str, settings: dict) -> dict:
    """Write a saved profile atomically: a crash mid-write leaves either the
    old file or the new one, never half of one (which would read as absent
    and quietly revert the hall to the built-in)."""
    PROFILES_DIR.mkdir(parents=True, exist_ok=True)
    stamp = _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="seconds")
    body = json.dumps({"settings": settings, "saved_at": stamp}, indent=2,
                      sort_keys=True)
    fd, tmp = tempfile.mkstemp(dir=PROFILES_DIR, prefix=f".{name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(body)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, _profile_path(name))
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise
    log.info(f"profiles: saved {name!r} to {_profile_path(name)}")
    return _profile_entry(name)


def _profile_name_or_400(request: web.Request) -> str:
    name = request.match_info.get("name", "")
    try:
        return _check_profile_name(name)
    except ProfileError as e:
        raise web.HTTPBadRequest(text=json.dumps({"error": str(e)}),
                                 content_type="application/json")


async def handle_profiles_list(request: web.Request):
    """GET /api/profiles — every profile, built-in and saved, by name, and
    which one (if any) the hall default is."""
    return web.json_response({"profiles": _list_profiles(),
                              "default": _read_default_profile_name()})


async def handle_profile_get(request: web.Request):
    """GET /api/profiles/{name} — one profile, or 404."""
    name = _profile_name_or_400(request)
    entry = _profile_entry(name)
    if entry is None:
        return web.json_response({"error": f"no profile called '{name}'"}, status=404)
    return web.json_response(entry)


async def handle_profile_put(request: web.Request):
    """PUT /api/profiles/{name} — save a profile. Body: {"settings": {...}}.

    Every key is checked; the first bad one is named in the 400. Saving over a
    built-in's name makes a "modified" profile, which DELETE reverts.
    """
    name = _profile_name_or_400(request)
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "body is not JSON"}, status=400)
    if not isinstance(body, dict) or "settings" not in body:
        return web.json_response({"error": "body must be {\"settings\": {...}}"},
                                 status=400)
    try:
        settings = _validate_profile_settings(body["settings"])
    except ProfileError as e:
        return web.json_response({"error": str(e)}, status=400)
    try:
        entry = _save_profile(name, settings)
    except OSError as e:
        log.error(f"profiles: could not save {name!r}: {e!r}")
        return web.json_response({"error": f"could not save: {e}"}, status=500)
    return web.json_response(entry)


async def handle_profile_delete(request: web.Request):
    """DELETE /api/profiles/{name} — remove a saved profile.

    A built-in of the same name shows through again ("reverted_to_builtin").
    A built-in on its own cannot be deleted: 409, because it is in the repo,
    not on this PC, and would only come back on the next update.
    """
    name = _profile_name_or_400(request)
    is_builtin = name in _load_builtin_profiles()
    path = _profile_path(name)
    try:
        path.unlink()
    except FileNotFoundError:
        if is_builtin:
            return web.json_response(
                {"error": f"'{name}' is a built-in profile and cannot be deleted"},
                status=409)
        return web.json_response({"error": f"no profile called '{name}'"}, status=404)
    except OSError as e:
        log.error(f"profiles: could not delete {path}: {e!r}")
        return web.json_response({"error": f"could not delete: {e}"}, status=500)
    log.info(f"profiles: deleted saved {name!r}"
             + (" — the built-in shows through again" if is_builtin else ""))
    # A default that names nothing would leave the plain overlay URL asking for
    # a profile that is not there. Clearing it puts that URL back on exactly
    # what it showed before there was a default.
    cleared_default = False
    if not is_builtin and _read_default_profile_name() == name:
        try:
            _write_default_profile_name(None)
            cleared_default = True
        except OSError as e:
            log.error(f"profiles: deleted {name!r} but could not clear it as the "
                      f"hall default: {e!r}")
    return web.json_response({"deleted": name, "reverted_to_builtin": is_builtin,
                              "cleared_default": cleared_default})


# ── The hall default ─────────────────────────────────────────────────────
#
# The overlay URL in the hall's vMix preset is `/?overlay=1`, with no
# `profile=`, and changing it costs a person at that PC (ADR 0002). The
# default is the profile that URL gets. It is OFF until someone sets it: with
# no default, an overlay URL without `profile=` is served exactly as it always
# was, byte for byte, and reads its layout from the browser's storage.
#
# Kept as `_default.json` beside the saved profiles. The leading underscore is
# not a legal profile name, so it can never be listed or loaded as one.

def _default_profile_path() -> Path:
    return PROFILES_DIR / "_default.json"


def _read_default_profile_name() -> str | None:
    """The hall default's name, or None. Never raises: an unreadable file is
    logged and read as no default, which is the behaviour from before there
    was one."""
    path = _default_profile_path()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as e:
        log.error(f"profiles: hall default {path} unreadable "
                  f"({type(e).__name__}: {e}) — no default")
        return None
    name = raw.get("name") if isinstance(raw, dict) else None
    if not isinstance(name, str) or not PROFILE_NAME_RE.match(name):
        log.error(f"profiles: hall default {path} names no valid profile — no default")
        return None
    return name


def _write_default_profile_name(name: str | None) -> None:
    """Set (atomically) or clear the hall default."""
    path = _default_profile_path()
    if name is None:
        with contextlib.suppress(FileNotFoundError):
            path.unlink()
        log.info("profiles: hall default cleared — overlay URLs without "
                 "profile= read their stored layout again")
        return
    PROFILES_DIR.mkdir(parents=True, exist_ok=True)
    stamp = _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="seconds")
    fd, tmp = tempfile.mkstemp(dir=PROFILES_DIR, prefix="._default.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(json.dumps({"name": name, "set_at": stamp}, indent=2))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise
    log.info(f"profiles: hall default is now {name!r} — overlay URLs without "
             "profile= load it from their next load")


async def handle_profile_default_get(request: web.Request):
    """GET /api/profile-default — {"name": the hall default, or null}."""
    return web.json_response({"name": _read_default_profile_name()})


async def handle_profile_default_put(request: web.Request):
    """PUT /api/profile-default {"name": "hall" | null} — set or clear it.
    The profile must exist: a default that names nothing is refused here
    rather than discovered on the hall screen."""
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "body is not JSON"}, status=400)
    if not isinstance(body, dict) or "name" not in body:
        return web.json_response({"error": "body must be {\"name\": \"...\" | null}"},
                                 status=400)
    name = body["name"]
    if name is not None:
        try:
            _check_profile_name(name)
        except ProfileError as e:
            return web.json_response({"error": str(e)}, status=400)
        if _profile_entry(name) is None:
            return web.json_response({"error": f"no profile called '{name}'"}, status=404)
    try:
        _write_default_profile_name(name)
    except OSError as e:
        log.error(f"profiles: could not set the hall default: {e!r}")
        return web.json_response({"error": f"could not save: {e}"}, status=500)
    return web.json_response({"name": name})


def _live_overlay_surfaces() -> list[tuple[str, dict]]:
    """(surface, report) for every hall-side caption surface heard from
    recently. Operator pages report too; they are not screens anyone reads."""
    now = time.time()
    return [(k, r) for k, r in _overlay_reports.items()
            if k.startswith("overlay-") and (now - r.get("at", 0)) <= OVERLAY_STALE_AFTER_SEC]


def _surfaces_showing(name: str, is_default: bool) -> int:
    """How many live overlays an apply of `name` would change: those on that
    profile, plus, for the hall default, those on no profile at all."""
    n = 0
    for _surface, r in _live_overlay_surfaces():
        p = r.get("profile")
        if isinstance(p, dict) and p.get("name") == name:
            n += 1
        elif p is None and is_default:
            n += 1
    return n


async def handle_profile_apply(request: web.Request):
    """POST /api/profiles/{name}/apply — put the SAVED profile on every overlay
    showing it, now, rather than on its next load.

    🔴 Deliberate and separate from saving. A running overlay keeps its look
    until it reloads, so that pressing Save never moves the hall screen
    mid-line; this is the one way to change it on purpose. What is sent is
    what is on disk, never the desk's unsaved edits, so the hall shows
    nothing that a reload would not also show.

    Overlays on the hall default that were loaded with no profile pick it up
    too: setting a default and applying it is how the plain vMix URL is moved
    without anyone touching vMix.
    """
    name = _profile_name_or_400(request)
    entry = _profile_entry(name)
    if entry is None:
        return web.json_response({"error": f"no profile called '{name}'"}, status=404)
    is_default = _read_default_profile_name() == name
    broadcaster: Broadcaster = request.app["broadcaster"]
    await broadcaster.send({
        "type":     "profile_apply",
        "name":     name,
        "source":   entry["source"],
        "settings": entry["settings"],
        "default":  is_default,
    })
    n = _surfaces_showing(name, is_default)
    log.info(f"profiles: applied {name!r} on air"
             + (" (the hall default)" if is_default else "")
             + f" — {n} live overlay(s) on it")
    return web.json_response({"name": name, "default": is_default, "surfaces": n})


# ── Background pictures ──────────────────────────────────────────────────
#
# A small library of pictures a profile can put behind the captions
# (`bgImage`). Uploaded from the Appearance page, kept in the data dir, served
# at `/backgrounds/<name>` where the overlay can load them. Names are content
# hashes, so a name never changes meaning and can be cached for ever.

BACKGROUNDS_DIR = app_config.backgrounds_dir()
BACKGROUND_MAX_BYTES = 20 * 1024 * 1024
BACKGROUND_MAX_COUNT = 100


def _background_type(head: bytes) -> str | None:
    """The file extension for a PNG, JPEG or WebP, by its first bytes, else
    None. The browser's word for the type (and the file name) is not trusted:
    these three are what every Chromium the overlay runs in can draw."""
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if head.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "webp"
    return None


def _background_entry(path: Path) -> dict:
    try:
        size = path.stat().st_size
    except OSError:
        size = None
    return {"name": path.name, "url": f"/backgrounds/{path.name}", "size": size}


def _list_backgrounds() -> list[dict]:
    try:
        files = [p for p in BACKGROUNDS_DIR.iterdir()
                 if p.is_file() and BACKGROUND_NAME_RE.match(p.name)]
    except OSError:
        return []
    files.sort(key=lambda p: p.stat().st_mtime if p.exists() else 0, reverse=True)
    return [_background_entry(p) for p in files]


def _profiles_using_background(name: str) -> list[str]:
    return [e["name"] for e in _list_profiles()
            if e.get("settings", {}).get("bgImage") == name]


async def handle_backgrounds_list(request: web.Request):
    """GET /api/backgrounds — the library, newest first."""
    return web.json_response({"backgrounds": _list_backgrounds()})


async def handle_background_upload(request: web.Request):
    """POST /api/backgrounds — multipart `file`: a PNG, JPEG or WebP up to
    20 MB. Returns the library entry. The same picture twice is one file."""
    try:
        reader = await request.multipart()
        field = await reader.next()
        while field is not None and getattr(field, "name", None) != "file":
            field = await reader.next()
    except Exception:
        return web.json_response({"error": "expected a multipart upload with a 'file' part"},
                                 status=400)
    if field is None:
        return web.json_response({"error": "missing 'file' part"}, status=400)
    data = bytearray()
    while True:
        chunk = await field.read_chunk(64 * 1024)
        if not chunk:
            break
        data += chunk
        if len(data) > BACKGROUND_MAX_BYTES:
            return web.json_response(
                {"error": f"that picture is over {BACKGROUND_MAX_BYTES // (1024 * 1024)} MB; "
                          "export it smaller (1920×1080 is all the overlay draws)"},
                status=413)
    ext = _background_type(bytes(data[:16]))
    if ext is None:
        return web.json_response(
            {"error": "that is not a PNG, JPEG or WebP picture"}, status=415)
    name = f"{hashlib.sha256(data).hexdigest()[:16]}.{ext}"
    path = BACKGROUNDS_DIR / name
    if not path.exists():
        if len(_list_backgrounds()) >= BACKGROUND_MAX_COUNT:
            return web.json_response(
                {"error": f"the library already holds {BACKGROUND_MAX_COUNT} pictures; "
                          "remove some first"}, status=409)
        try:
            BACKGROUNDS_DIR.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=BACKGROUNDS_DIR, prefix=".upload.", suffix=".tmp")
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
                os.replace(tmp, path)
            except BaseException:
                with contextlib.suppress(OSError):
                    os.unlink(tmp)
                raise
        except OSError as e:
            log.error(f"backgrounds: could not save an upload: {e!r}")
            return web.json_response({"error": f"could not save: {e}"}, status=500)
        log.info(f"backgrounds: added {name} ({len(data)} bytes)")
    return web.json_response(_background_entry(path))


async def handle_background_delete(request: web.Request):
    """DELETE /api/backgrounds/{name}. Refused (409) while a profile uses it,
    naming the profiles: a hall screen whose picture vanished would show the
    colour behind it with no word to anyone."""
    name = request.match_info.get("name", "")
    if not BACKGROUND_NAME_RE.match(name):
        return web.json_response({"error": "not a background name"}, status=400)
    users = _profiles_using_background(name)
    if users:
        return web.json_response(
            {"error": f"used by {', '.join(users)}; choose another background there first",
             "profiles": users}, status=409)
    try:
        (BACKGROUNDS_DIR / name).unlink()
    except FileNotFoundError:
        return web.json_response({"error": "no such background"}, status=404)
    except OSError as e:
        return web.json_response({"error": f"could not delete: {e}"}, status=500)
    log.info(f"backgrounds: removed {name}")
    return web.json_response({"deleted": name})


async def handle_background_file(request: web.Request):
    """GET /backgrounds/{name} — the picture itself, for the overlay and the
    desk. Content-addressed, so cached for a year."""
    name = request.match_info.get("name", "")
    if not BACKGROUND_NAME_RE.match(name):
        raise web.HTTPNotFound()
    path = BACKGROUNDS_DIR / name
    if not path.is_file():
        raise web.HTTPNotFound()
    return web.FileResponse(path, headers={
        "Cache-Control": "public, max-age=31536000, immutable"})


def _caption_profile_payload(raw_name: str) -> dict:
    """What the overlay is told about the profile its URL names.

    Never raises: any failure is `found: false`, which the overlay renders as
    its defaults. The hall must never see a blank, a 500, or a warning — the
    desk is told instead, here in the log and on /api/overlay-status.
    """
    try:
        name = _check_profile_name(raw_name)
        entry = _profile_entry(name)
    except ProfileError:
        log.warning(f"overlay asked for profile {raw_name[:64]!r}, which is not a "
                    "valid profile name — serving the default layout")
        return {"name": raw_name[:64], "found": False, "source": None, "settings": None}
    except Exception as e:
        log.error(f"overlay asked for profile {raw_name[:64]!r} and reading it "
                  f"raised {e!r} — serving the default layout", exc_info=True)
        return {"name": raw_name[:64], "found": False, "source": None, "settings": None}
    if entry is None:
        log.warning(f"overlay asked for profile {name!r}, which does not exist — "
                    "serving the default layout")
        return {"name": name, "found": False, "source": None, "settings": None}
    return {"name": name, "found": True, "source": entry["source"],
            "settings": entry["settings"]}


_HEAD_OPEN_RE   = re.compile(r"<head\b[^>]*>", re.IGNORECASE)
_SCRIPT_OPEN_RE = re.compile(r"<script\b", re.IGNORECASE)


def _inline_caption_profile(html: str, payload: dict) -> str:
    """`html` with `window.__CAPTION_PROFILE__` set before any other script.

    The JSON is escaped so nothing in a profile can close the script tag or
    open a comment: every `<`, `>` and `&` becomes a \\u escape, and
    ensure_ascii takes care of U+2028/2029, which ES5 (Chromium 51) does not
    allow raw in a string literal.
    """
    blob = (json.dumps(payload, ensure_ascii=True, separators=(",", ":"))
            .replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026"))
    tag = f"<script>window.__CAPTION_PROFILE__={blob};</script>"
    m = _HEAD_OPEN_RE.search(html)
    if m:
        return html[:m.end()] + tag + html[m.end():]
    m = _SCRIPT_OPEN_RE.search(html)
    if m:
        return html[:m.start()] + tag + html[m.start():]
    return tag + html


async def _spa_index_response(request: web.Request, index_path: Path):
    """The SPA shell, with the named caption profile inlined when the overlay
    asks for one.

    Without `profile=` (or without `overlay=1`) this is exactly the file, as
    it always was. With it, the page is built per request and marked
    no-store, so a profile re-saved at the desk is picked up on the next
    load rather than on whenever vMix's browser decides its cache is stale.
    """
    q = request.query
    if q.get("overlay") != "1":
        return web.FileResponse(index_path)
    if "profile" in q:
        payload = _caption_profile_payload(q.get("profile", ""))
    else:
        # No profile named: the hall default, when one is set and exists.
        # Otherwise the file exactly as before defaults existed, so the page
        # reads its stored layout — never the defaults by surprise.
        default = _read_default_profile_name()
        if default is None:
            return web.FileResponse(index_path)
        payload = _caption_profile_payload(default)
        if not payload["found"]:
            log.warning(f"overlay without profile=: the hall default {default!r} "
                        "is missing — serving the stored layout as before")
            return web.FileResponse(index_path)
        payload["via"] = "default"
    try:
        html = index_path.read_text(encoding="utf-8")
        html = _inline_caption_profile(html, payload)
    except Exception as e:
        # Serving the page without its profile still puts captions on the
        # hall screen, in the default layout. Failing here would put nothing.
        log.error(f"overlay page: could not inline profile into {index_path}: "
                  f"{e!r} — serving it unmodified", exc_info=True)
        return web.FileResponse(index_path)
    return web.Response(text=html, content_type="text/html", charset="utf-8",
                        headers={"Cache-Control": "no-store"})


async def handle_test_render(request: web.Request):
    """POST /api/test-render — broadcast a synthetic FINAL via the
    existing Broadcaster so every connected client (operator surface
    and overlay served at /?overlay=1) renders the same text.

    Without this, the React Test button could only update the local
    store — meaning the overlay (a separate browser tab with its own
    store) would never see it. Going through the WS path mirrors what
    real Sarvam FINALs do.
    """
    broadcaster: Broadcaster = request.app["broadcaster"]
    try:
        body = await request.json()
    except Exception:
        body = {}
    text = (body.get("text") or
            "Testing live caption rendering — this is a server-side test FINAL.")
    await broadcaster.send({
        "type":        "final",
        "text":        text,
        "raw":         text,
        "rules_fired": [],
        "target_lang": "en",
    })
    return web.json_response({"ok": True, "broadcast": text})


# ── Main ──────────────────────────────────────────────────────────────────────

# The header `stop-captions` sends. Its only job is to be something a
# cross-origin <form> cannot set — see the note in handle_shutdown.
SHUTDOWN_HEADER = "X-Captions-Control"
SHUTDOWN_HEADER_VALUE = "shutdown"


async def handle_shutdown(request: web.Request) -> web.Response:
    """Stop the server properly, without Task Manager.

    This is the documented way out now that a stray Ctrl+C is refused. It ends
    the process through the same clean path as a normal exit, so the mDNS
    advert is withdrawn, the YouTube feeds drain and the log records a clean
    stop rather than a hole.

    **Localhost only.** Every other route here is unauthenticated because this
    is a control-room LAN tool, and `/api/stop` already ends captions from
    anywhere on that network. Ending the whole server is a bigger hammer than
    that, and it exists for a script running on the machine itself (and the
    desktop app's *Quit and stop captions*), so it is not offered to the
    network unless ALLOW_REMOTE_ADMIN is on. Same guard as the settings writes.
    """
    refused = _admin_write_refusal(request)
    if refused is not None:
        return refused

    # ⚠️ A localhost check ALONE is not a control, and reviewing this caught it.
    # The operator's own browser is 127.0.0.1. Any web page open on that machine
    # can auto-submit a form-encoded POST to this URL — a "simple request", so
    # no preflight, no consent, no visible sign — and take the katha's captions
    # down. DNS rebinding extends the same trick from off the box.
    #
    # A custom header is the fix, because the one thing a cross-origin <form>
    # cannot do is set one. `fetch` can, but only by asking permission first via
    # a preflight this server never answers. The stop scripts send it.
    if request.headers.get(SHUTDOWN_HEADER, "").strip().lower() != SHUTDOWN_HEADER_VALUE:
        log.warning(
            f"/api/shutdown refused: missing or wrong {SHUTDOWN_HEADER}. "
            f"A browser page cannot set it; stop-captions can."
        )
        return web.json_response(
            {"ok": False, "error": f"{SHUTDOWN_HEADER} header required"}, status=403
        )

    ev = request.app.get("shutdown_event")
    if ev is None:
        return web.json_response(
            {"ok": False, "error": "server has no shutdown event"}, status=500
        )

    log.warning("Shutdown requested over /api/shutdown - stopping cleanly.")

    # Set it on the NEXT turn of the loop, not now: `runner.cleanup()` can win
    # the race against this response being written, and the stop script would
    # then report a failure for a shutdown that worked perfectly.
    asyncio.get_running_loop().call_later(0.25, ev.set)
    return web.json_response({"ok": True, "stopping": True})


# ── Settings and app info: the desktop app's API ─────────────────────────────
#
# docs/desktop-architecture.md is the contract. Reads are open to the LAN like
# every other route, and never carry a secret's value. Writes are refused unless
# they come from this machine, because they change what the hall sees at the
# next restart and nothing here has a password.

_LOOPBACK_ADDRS = {"127.0.0.1", "::1"}
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def _remote_admin_allowed() -> bool:
    return os.environ.get("ALLOW_REMOTE_ADMIN", "").strip().lower() in {"1", "on", "true", "yes"}


def _host_name(host: str) -> str:
    """`127.0.0.1:8765` → `127.0.0.1`, `[::1]:8765` → `::1`."""
    host = (host or "").strip().lower()
    if host.startswith("["):
        return host[1:host.find("]")] if "]" in host else host[1:]
    return host.split(":", 1)[0]


def _admin_write_refusal(request: web.Request) -> "web.Response | None":
    """None when this request may change settings or stop the server, else the
    403 to send.

    Two checks. The peer must be loopback. And the Host header must name
    loopback too, because a web page on a domain that re-resolves to 127.0.0.1
    (DNS rebinding) passes the first check from the operator's own browser.
    The desktop window loads http://127.0.0.1:<port>/, so it passes both.
    """
    if _remote_admin_allowed():
        return None
    peer = request.remote or ""
    if peer.startswith("::ffff:"):
        peer = peer[7:]
    if peer not in _LOOPBACK_ADDRS:
        log.warning(f"{request.method} {request.path} refused for {peer!r} - "
                    f"only from this machine (ALLOW_REMOTE_ADMIN is off)")
        return web.json_response(
            {"ok": False,
             "error": "This can only be done on the machine running the captions."},
            status=403)
    if _host_name(request.host) not in _LOOPBACK_HOSTS:
        log.warning(f"{request.method} {request.path} refused: Host {request.host!r} "
                    f"is not this machine's own name")
        return web.json_response(
            {"ok": False,
             "error": "Open the operator page at http://127.0.0.1 to do this."},
            status=403)
    return None


async def _json_object(request: web.Request) -> "tuple[dict | None, web.Response | None]":
    """The request's JSON object body, or the error response to send.

    The content type is required, not just parsed: a cross-site <form> can post
    text/plain that happens to be JSON, but cannot send application/json
    without a CORS preflight this server never answers.
    """
    if request.content_type != "application/json":
        return None, web.json_response(
            {"ok": False, "error": "Send JSON with Content-Type: application/json."},
            status=415)
    try:
        body = await request.json()
    except Exception:
        return None, web.json_response({"ok": False, "error": "The body is not valid JSON."},
                                       status=400)
    if not isinstance(body, dict):
        return None, web.json_response({"ok": False, "error": "The body must be a JSON object."},
                                       status=400)
    return body, None


def _capturing(app: web.Application) -> bool:
    task = app["state"].get("caption_task")
    return bool(task and not task.done())


def glossary_status(path: "str | None" = None) -> dict:
    """What the translator will be briefed with at the next Start, for the
    operator to see before it matters: the glossary is the quality margin."""
    p = Path(path or GLOSSARY_PATH)
    out = {"path": str(p), "loaded": False, "terms": 0, "has_brief": False, "error": None}
    if not p.is_file():
        out["error"] = f"No glossary file at {p}. The translator would run unbriefed."
        return out
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError) as e:
        out["error"] = f"Could not read {p.name}: {type(e).__name__}."
        return out
    except ValueError as e:
        out["error"] = f"{p.name} is not valid JSON ({e}). The translator would run unbriefed."
        return out
    if not isinstance(data, dict):
        out["error"] = f"{p.name} is not a JSON object. The translator would run unbriefed."
        return out
    terms = data.get("terms") or {}
    out["loaded"] = True
    out["terms"] = len(terms) if isinstance(terms, dict) else 0
    out["has_brief"] = bool(str(data.get("brief") or "").strip()
                            or str(data.get("reference") or "").strip())
    if not isinstance(terms, dict):
        out["error"] = f"'terms' in {p.name} is not an object, so no terms are used."
    elif not terms:
        out["error"] = f"{p.name} has no terms."
    return out


def app_info(app: web.Application) -> dict:
    """GET /api/app. `name` lets the desktop shell tell one of our engines from
    something else that happens to hold the port."""
    resolved = app_config.resolve()
    log_path = app.get("log_path")
    return {
        "name":            "live-captions",
        "version":         VERSION,
        "commit":          build_commit(),
        "mode":            app.get("mode", "cli"),
        "pid":             os.getpid(),
        "data_dir":        str(app_config.data_dir()),
        "log_path":        str(log_path) if log_path else None,
        "config_path":     str(app_config.config_path()),
        "first_run":       app_config.first_run(resolved),
        "capturing":       _capturing(app),
        "restart_pending": app_config.restart_pending(),
        "keyring_backend": app_config.secrets_backend_label(),
        "port":            app.get("port"),
        "glossary":        glossary_status(),
    }


async def handle_app_info(request: web.Request):
    return web.json_response(app_info(request.app))


async def handle_settings_get(request: web.Request):
    return web.json_response(app_config.public_view())


async def handle_settings_put(request: web.Request):
    """PUT /api/settings {"values": {KEY: value | null}}. All or nothing."""
    refused = _admin_write_refusal(request)
    if refused is not None:
        return refused
    body, err = await _json_object(request)
    if err is not None:
        return err
    values = body.get("values")
    if not isinstance(values, dict):
        return web.json_response({"errors": {"values": "must be an object of setting: value"}},
                                 status=400)
    try:
        result = await asyncio.to_thread(app_config.update, values)
    except app_config.SettingsError as e:
        # Keys and messages only. A message never repeats the value it refused.
        log.warning(f"Settings not saved: {', '.join(sorted(e.errors))} refused")
        return web.json_response({"errors": e.errors}, status=400)
    except app_config.StoreError as e:
        log.error(f"Settings not saved: {e}")
        return web.json_response({"ok": False, "error": str(e)}, status=500)
    if result["changed"]:
        log.info(f"Settings saved: {', '.join(result['changed'])}"
                 + (" - restart the engine to apply" if result["restart_required"] else ""))
    return web.json_response(app_config.public_view())


_SERVICE_TEST_TIMEOUT_SEC = 8.0
_GEMINI_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models"
# Sarvam has no "who am I" endpoint. Listing this account's pronunciation
# dictionaries is a GET that needs the key, reads no audio or text and bills
# nothing, which makes it the cheapest authenticated call in the SDK. Every
# other authenticated GET there needs a job id that does not exist yet.
_SARVAM_PROBE_URL = "https://api.sarvam.ai/text-to-speech/pronunciation-dictionary"


def _scrub(text: str, key: str) -> str:
    return text.replace(key, "***") if key else text


async def _error_detail(resp: "aiohttp.ClientResponse", key: str) -> str:
    try:
        data = await resp.json(content_type=None)
        err = data.get("error") if isinstance(data, dict) else None
        msg = (err.get("message") if isinstance(err, dict) else err) or data.get("message", "")
    except Exception:
        msg = ""
    msg = _scrub(str(msg or ""), key).strip()
    return f"HTTP {resp.status}" + (f": {msg[:200]}" if msg else "")


async def probe_service_key(service: str, key: str) -> dict:
    """One cheap authenticated request. {"ok", "message", "latency_ms"}.

    The key goes in a header, never a URL, so no proxy or access log keeps it,
    and it is scrubbed from any message the service sends back.
    """
    if service == "gemini":
        name, url, headers = "Gemini", f"{_GEMINI_MODELS_URL}?pageSize=1", {"x-goog-api-key": key}
    else:
        name, url, headers = "Sarvam", _SARVAM_PROBE_URL, {"api-subscription-key": key}
    t0 = time.monotonic()
    timeout = aiohttp.ClientTimeout(total=_SERVICE_TEST_TIMEOUT_SEC)
    try:
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.get(url, headers=headers) as resp:
                ms = int((time.monotonic() - t0) * 1000)
                if 200 <= resp.status < 300:
                    return {"ok": True, "message": f"{name} accepted the key.", "latency_ms": ms}
                detail = await _error_detail(resp, key)
                if resp.status in (400, 401, 403):
                    msg = f"{name} refused the key ({detail}). Check it was copied whole."
                elif resp.status == 429:
                    msg = (f"{name} is rate-limiting this key ({detail}). It may be valid "
                           f"but out of quota; captions would fail the same way.")
                else:
                    msg = f"{name} answered, but not with a yes ({detail}). Try again shortly."
                return {"ok": False, "message": msg, "latency_ms": ms}
    except asyncio.TimeoutError:
        return {"ok": False, "latency_ms": int((time.monotonic() - t0) * 1000),
                "message": f"No answer from {name} within {_SERVICE_TEST_TIMEOUT_SEC:g} s. "
                           f"Check this machine's internet connection."}
    except aiohttp.ClientError as e:
        return {"ok": False, "latency_ms": int((time.monotonic() - t0) * 1000),
                "message": f"Could not reach {name} ({type(e).__name__}). "
                           f"Check this machine's internet connection."}


async def handle_settings_test(request: web.Request):
    """POST /api/settings/test {"service": "sarvam"|"gemini", "key"?}."""
    refused = _admin_write_refusal(request)
    if refused is not None:
        return refused
    body, err = await _json_object(request)
    if err is not None:
        return err
    service = str(body.get("service") or "").strip().lower()
    if service not in ("sarvam", "gemini"):
        return web.json_response({"ok": False, "message": "service must be sarvam or gemini",
                                  "latency_ms": 0}, status=400)
    key = body.get("key")
    if key is not None and not isinstance(key, str):
        return web.json_response({"ok": False, "message": "key must be text",
                                  "latency_ms": 0}, status=400)
    key = (key or "").strip()
    if not key:
        key = (app_config.secret_value(f"{service.upper()}_API_KEY") or "").strip()
    if not key:
        return web.json_response({"ok": False, "latency_ms": 0,
                                  "message": f"No {service.capitalize()} key is saved yet."})
    result = await probe_service_key(service, key)
    log.info(f"Key test: {service} - {'ok' if result['ok'] else 'failed'} "
             f"({result['latency_ms']} ms)")
    return web.json_response(result)


async def handle_settings_import(request: web.Request):
    """POST /api/settings/import {"path": folder or .env}."""
    refused = _admin_write_refusal(request)
    if refused is not None:
        return refused
    body, err = await _json_object(request)
    if err is not None:
        return err
    path = body.get("path")
    if not isinstance(path, str) or not path.strip():
        return web.json_response({"ok": False, "error": "path is required"}, status=400)
    try:
        result = await asyncio.to_thread(app_config.import_from, path.strip())
    except app_config.SettingsError as e:
        return web.json_response({"errors": e.errors}, status=400)
    except app_config.StoreError as e:
        return web.json_response({"ok": False, "error": str(e)}, status=400)
    log.info(f"Imported from another install: {len(result['imported'])} setting(s) "
             f"({', '.join(result['imported']) or 'none'}), {len(result['copied'])} file(s), "
             f"{len(result['skipped'])} skipped")
    return web.json_response({**result, "restart_pending": app_config.restart_pending()})


async def handle_onboarding_complete(request: web.Request):
    refused = _admin_write_refusal(request)
    if refused is not None:
        return refused
    try:
        await asyncio.to_thread(app_config.mark_onboarding_complete)
    except app_config.StoreError as e:
        return web.json_response({"ok": False, "error": str(e)}, status=500)
    return web.json_response({"ok": True})


def _register_app_routes(app: web.Application) -> None:
    """The desktop API. A function so tests can mount exactly these."""
    app.router.add_get("/api/app",                       handle_app_info)
    app.router.add_post("/api/app/onboarding-complete",  handle_onboarding_complete)
    app.router.add_get("/api/settings",                  handle_settings_get)
    app.router.add_put("/api/settings",                  handle_settings_put)
    app.router.add_post("/api/settings/test",            handle_settings_test)
    app.router.add_post("/api/settings/import",          handle_settings_import)


def _print_ready_line(port: int) -> None:
    """The one line the desktop shell waits for (`serve --supervised`)."""
    line = json.dumps({"event": "ready", "port": port, "pid": os.getpid(), "version": VERSION})
    try:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()
    except (OSError, ValueError):
        log.warning("Could not write the ready line to stdout; the parent may be gone. "
                    "Captions carry on.")


def _register_spa_routes(app: web.Application, web_dist: Path) -> None:
    """Mount the React UI at /. Registered LAST by main(), so the catch-all
    `/{tail:.*}` does not shadow /api/*, /ws or /results. A module-level
    function, not inline in main(), so tests can mount the real routes
    over a dist directory of their own."""
    if web_dist.exists():
        # Both go through _spa_index_response for index.html, which inlines
        # a caption profile when the overlay URL names one (`profile=`).
        async def _spa_root(request: web.Request):
            return await _spa_index_response(request, web_dist / "index.html")
        async def _spa_fallback(request: web.Request):
            # Serve a hashed asset if it exists in dist, otherwise fall
            # back to index.html so client-side routes work. Unknown
            # /api/* and /ws/* paths must 404 instead of returning the
            # SPA shell — otherwise typo'd endpoints look like 200 OK to
            # API consumers (and the React fetch parser chokes on HTML).
            rel = request.match_info.get("tail", "")
            if rel == "api" or rel.startswith("api/") \
                    or rel == "ws" or rel.startswith("ws/"):
                raise web.HTTPNotFound()
            candidate = web_dist / rel
            if candidate.is_file() and rel != "index.html":
                return web.FileResponse(candidate)
            return await _spa_index_response(request, web_dist / "index.html")
        app.router.add_get("/",            _spa_root)
        app.router.add_get("/{tail:.*}",   _spa_fallback)
        log.info(f"React UI: serving {web_dist} at /")
    else:
        async def _spa_missing(request: web.Request):
            # The overlay must NEVER be told about this in ink. An unstyled
            # HTML page renders on Chromium's default WHITE background, so
            # vMix would composite a full-screen white panel -- with a shell
            # command printed on it -- over the programme feed, in front of
            # the hall. That is the same fault as the operator boot gate
            # bleeding onto the overlay, one layer further down, and it sits
            # on exactly the path that is most likely to hit it: a build
            # writing dist/ underneath a live browser input.
            #
            # For the overlay the honest failure is an empty transparent
            # stage. The operator still gets the instruction.
            if request.query.get("overlay") == "1":
                return web.Response(
                    status=200, content_type="text/html",
                    text="<!doctype html><html><head><meta charset='utf-8'>"
                         "<style>html,body{background:transparent;margin:0}</style>"
                         "</head><body></body></html>"
                )
            return web.Response(
                status=503, content_type="text/html",
                text="<h1>UI not built yet</h1><p>Run "
                     "<code>cd web &amp;&amp; pnpm install &amp;&amp; pnpm build</code> "
                     "and reload.</p>"
            )
        app.router.add_get("/",          _spa_missing)
        app.router.add_get("/{tail:.*}", _spa_missing)
        log.info(f"React UI: dist not built — / returns a placeholder")


# How long cleanup waits for request handlers still running once the open
# WebSockets have been closed. A backstop: closing them is what makes a stop
# prompt, and nothing a handler is still doing is worth holding Quit for.
RUNNER_SHUTDOWN_TIMEOUT_SEC = 3.0


async def _close_websockets_on_shutdown(app: web.Application) -> None:
    n = await app["broadcaster"].close_all()
    if n:
        log.info(f"Closed {n} open WebSocket(s) for shutdown")


def _make_runner(app: web.Application) -> web.AppRunner:
    """The AppRunner main() serves with: every open /ws closed first on the
    way out, and a short ceiling on the rest. A function so a test can stop a
    real server with a socket open, the way the hall does."""
    app.on_shutdown.append(_close_websockets_on_shutdown)
    return web.AppRunner(app, shutdown_timeout=RUNNER_SHUTDOWN_TIMEOUT_SEC)


async def main(args):
    broadcaster = Broadcaster()

    # Now that we're inside the running loop, wire the logging ring handler
    # so live log records fan out over the WS bus as they happen.
    global _log_loop, _log_broadcaster
    _log_loop        = asyncio.get_running_loop()
    _log_broadcaster = broadcaster

    # Feed registry — manages a list of YouTube CC destinations, each with
    # its own pusher worker. Migrates from the legacy YOUTUBE_STREAM_KEY env
    # var on first run (writes outputs.json in the data dir).
    data_dir = app_config.data_dir()
    data_dir.mkdir(parents=True, exist_ok=True)
    app_config.seed_data_dir()
    feeds_path = data_dir / "outputs.json"
    feed_registry = FeedRegistry(broadcaster, feeds_path)
    await feed_registry.load()

    # Rules registry — substitution rules applied to translated output
    # before any downstream surface. rules.json is the hall's own (gitignored);
    # on first run it is seeded from the tracked rules.starter.json, which
    # holds the bad-word rule.
    rules_path         = data_dir / "rules.json"
    rules_starter_path = app_config.resources_dir() / "rules.starter.json"
    rules_registry = RulesRegistry(broadcaster, rules_path, rules_starter_path)
    await rules_registry.load()

    # Session recorder — one JSONL + sibling SRT per Start→Stop session.
    results_dir = data_dir / "results"
    # `results/` is gitignored, so a fresh clone does not have it, and
    # aiohttp's add_static() below refuses to start against a directory that
    # does not exist. Existing working copies already had one from earlier
    # runs, which is why this never surfaced until the tool was installed
    # somewhere clean. Mirrors the uploads_dir line a few lines down.
    results_dir.mkdir(parents=True, exist_ok=True)
    session_recorder = SessionRecorder(results_dir, APP_NAME)

    # Audio uploads dir — POST /api/upload-audio writes here, the path is
    # then passed to /api/start with source=file. Gitignored.
    uploads_dir = data_dir / "uploads"
    uploads_dir.mkdir(parents=True, exist_ok=True)

    # client_max_size raised so /api/upload-audio can take long audio files.
    # Default aiohttp limit is 1 MiB which would reject anything longer than
    # ~30 seconds of typical MP3. 2 GiB covers a multi-hour session.
    app = web.Application(client_max_size=2 * 1024**3)
    app["broadcaster"]      = broadcaster
    app["use_pp"]           = args.propresenter
    app["feed_registry"]    = feed_registry
    app["rules_registry"]   = rules_registry
    app["session_recorder"] = session_recorder
    app["uploads_dir"]      = uploads_dir
    app["mode"]             = "desktop" if getattr(args, "supervised", False) else "cli"
    app["port"]             = args.port
    app["log_path"]         = getattr(args, "log_path", None)
    # All runtime-mutable fields go in a single nested dict so we mutate the
    # inner dict (which aiohttp doesn't track) rather than the app dict itself
    # — avoids the "Changing state of started or joined application" warning.
    app["state"] = {
        "caption_task":       None,
        "stop_event":         None,
        "monitor_task":       None,
        "monitor_stop_event": None,
        # Language pair — see SARVAM_LANGS + derive_pipeline() at module top.
        # The /api/direction handler mutates source/target and closes the
        # live ws to force a reconnect with the new pipeline.
        "source":             DEFAULT_SOURCE_LANG,
        "target":             DEFAULT_TARGET_LANG,
        "sarvam_ws":          None,
        # FeedRegistry — pulled into state so sarvam_loop's FINAL handler
        # can read enabled() without an aiohttp.app reference.
        "feed_registry":      feed_registry,
        # RulesRegistry — same rationale; FINAL handler applies rules.
        "rules_registry":     rules_registry,
        # SessionRecorder — FINAL handler writes records here; lifecycle
        # owned by handle_start / sarvam_loop's finally block.
        "session_recorder":   session_recorder,
        # Latest audio level (0..1 peak), updated by sarvam_loop's sender so
        # the recorder can stash it on each FINAL record.
        "last_audio_level":   None,
    }

    app.router.add_get("/api/config",      handle_config)
    app.router.add_get("/api/devices",     handle_devices)
    app.router.add_post("/api/start",      handle_start)
    app.router.add_post("/api/stop",       handle_stop)
    app.router.add_post("/api/direction",  handle_direction)
    app.router.add_post("/api/monitor/start", handle_monitor_start)
    app.router.add_post("/api/monitor/stop",  handle_monitor_stop)
    app.router.add_get("/api/feeds",                   handle_feeds_list)
    app.router.add_post("/api/feeds",                  handle_feeds_create_or_update)
    app.router.add_post("/api/feeds/enable-all",       handle_feeds_enable_all)
    app.router.add_post("/api/feeds/disable-all",      handle_feeds_disable_all)
    app.router.add_post("/api/feeds/{fid}/enable",     handle_feeds_enable)
    app.router.add_post("/api/feeds/{fid}/disable",    handle_feeds_disable)
    app.router.add_delete("/api/feeds/{fid}",          handle_feeds_delete)
    app.router.add_get("/api/rules",                   handle_rules_list)
    app.router.add_post("/api/rules",                  handle_rules_create_or_update)
    app.router.add_delete("/api/rules/{rid}",          handle_rules_delete)
    app.router.add_post("/api/test-render",            handle_test_render)
    app.router.add_post("/api/shutdown",              handle_shutdown)
    app.router.add_post("/api/overlay-report",         handle_overlay_report)
    app.router.add_get("/api/overlay-status",          handle_overlay_status)
    app.router.add_get("/api/profiles",                handle_profiles_list)
    app.router.add_get("/api/profiles/{name}",         handle_profile_get)
    app.router.add_put("/api/profiles/{name}",         handle_profile_put)
    app.router.add_delete("/api/profiles/{name}",      handle_profile_delete)
    app.router.add_post("/api/profiles/{name}/apply",  handle_profile_apply)
    app.router.add_get("/api/profile-default",         handle_profile_default_get)
    app.router.add_put("/api/profile-default",         handle_profile_default_put)
    app.router.add_get("/api/backgrounds",             handle_backgrounds_list)
    app.router.add_post("/api/backgrounds",            handle_background_upload)
    app.router.add_delete("/api/backgrounds/{name}",   handle_background_delete)
    app.router.add_get("/backgrounds/{name}",          handle_background_file)
    app.router.add_post("/api/upload-audio",           handle_upload_audio)
    app.router.add_get("/api/sessions",                handle_sessions_list)
    app.router.add_get("/api/sessions/{sid}",          handle_session_get)
    app.router.add_delete("/api/sessions/{sid}",       handle_session_delete)
    _register_app_routes(app)
    app.router.add_get("/ws",              handle_ws)

    # /results/ → results/* (mp4, srt, html previews) for the React UI's
    # video player and download links. Must be registered BEFORE the SPA
    # catch-all below so /results/foo.srt isn't swallowed by index.html.
    app.router.add_static("/results", results_dir, show_index=False)

    # ── React UI mounted at / (SPA) ──────────────────────────────────
    # Static dist is built by `cd web && pnpm build`. Routes are
    # registered LAST so the catch-all `/{tail:.*}` doesn't shadow
    # /api/*, /ws, or /results above.
    _register_spa_routes(app, app_config.resources_dir() / "web" / "dist")

    # The clean way out. A stray Ctrl+C is refused, so there has to
    # be a deliberate one, and it has to run the same teardown a normal exit
    # does rather than abandoning the mDNS advert and the YouTube feeds.
    shutdown_event = asyncio.Event()
    app["shutdown_event"] = shutdown_event
    _install_interrupt_policy(asyncio.get_running_loop(), shutdown_event)

    runner = _make_runner(app)
    await runner.setup()
    site = web.TCPSite(runner, "0.0.0.0", args.port)
    try:
        await site.start()
    except OSError as e:
        # Taken between the check in _cmd_serve and here, or never checked.
        if not _is_addr_in_use(e):
            raise
        await feed_registry.shutdown()
        await runner.cleanup()
        raise PortInUseError(args.port) from e

    # The desktop shell waits for exactly this one line on stdout, and only
    # once the port is really listening.
    if getattr(args, "supervised", False):
        _print_ready_line(args.port)

    # mDNS advert AFTER the socket is actually bound — guarantees a sidecar
    # that resolves the service and immediately connects won't race with
    # the listener coming up.
    mdns_handle = await register_mdns_service(args.port)

    log.info(f"─────────────────────────────────────────")
    log.info(f"Operator UI  → http://localhost:{args.port}/")
    log.info(f"Overlay      → http://localhost:{args.port}/?overlay=1")
    log.info(f"Open in browser, choose audio source, click Start")
    log.info(f"─────────────────────────────────────────")
    # Which service will listen, said before anyone presses Start. The
    # Translator: line (what is really in the path) comes at each capture.
    log.info(f"Speech service: {speech_service_label()}"
             + (" — EXPERIMENTAL, untested on live audio" if SPEECH_SERVICE == "gemini" else ""))
    if args.propresenter:
        log.info(f"ProPresenter push: {PP_HOST}:{PP_PORT}")
    n_feeds = len(feed_registry.feeds)
    if n_feeds:
        log.info(f"YouTube CC: {n_feeds} feed(s) loaded from {feeds_path}")
    else:
        log.info(f"YouTube CC: no feeds yet — add one via the operator UI "
                 f"or paste a key with YOUTUBE_STREAM_KEY in .env then restart")

    try:
        await shutdown_event.wait()   # runs until /api/shutdown or a deliberate Ctrl+C
    except asyncio.CancelledError:
        pass
    finally:
        await unregister_mdns_service(mdns_handle)
        await feed_registry.shutdown()
        await runner.cleanup()


# ─────────────────────────────────────────────────────────────────────────────
# Surviving a stray Ctrl+C
# ─────────────────────────────────────────────────────────────────────────────
#
# The server was killed by a console control event twice on 3 September, not by
# a crash: Task Scheduler recorded 0xC000013A (STATUS_CONTROL_C_EXIT) and the
# log ends in `^C` immediately after healthy lines. Nobody knows who raised it,
# and the most likely explanation needs no malice — `start-captions.bat` runs
# the server in a visible console, and clicking that window and pressing Ctrl+C
# to COPY a line out of it is a console control event.
#
# There is deliberately no attempt to detect whether an operator is watching.
# The check must fail toward STAYING UP, and every available signal
# fails the other way: under `start-captions.bat` the process owns a real
# console, so `isatty()` reports an interactive terminal and hands back exactly
# the behaviour that caused the outage. Counting presses needs no such guess —
# one press is always a stray, and a burst is always someone meaning it.

def _install_interrupt_policy(loop, shutdown_event) -> None:
    """Point SIGINT (and Ctrl+Break on Windows) at the policy.

    The handler never raises. Raising `KeyboardInterrupt` out of a signal
    handler is what used to end the process, and it skips the teardown — so a
    deliberate exit sets the same event `/api/shutdown` sets and leaves through
    the ordinary door.

    ⚠️ **A closed console window cannot be caught here.** Windows delivers
    `CTRL_CLOSE_EVENT` for that, Python does not surface it as a signal, and the
    OS kills the process a few seconds later regardless. Refusing Ctrl+C does
    not make the window safe to close, and `docs/windows.md` says so.
    """
    # ⚠️ Parsed defensively on purpose. This must fail toward STAYING
    # UP, and `int()` on a blank or mistyped .env line raises inside main() —
    # which would mean a stray keystroke in a config file stops the server
    # booting at all. The worst a bad value may cost is the default.
    raw = os.environ.get("CAPTION_INTERRUPT_PRESSES", "3").strip()
    try:
        escape_presses = int(raw)
        if escape_presses < 0:
            raise ValueError("negative")
    except ValueError:
        log.error(
            f"CAPTION_INTERRUPT_PRESSES={raw!r} is not a whole number - "
            f"using the default of 3."
        )
        escape_presses = 3

    policy = InterruptPolicy(escape_presses=escape_presses)

    def _handle(signum, frame):
        decision = policy.on_interrupt()
        if decision.should_exit:
            log.warning(decision.message)
            loop.call_soon_threadsafe(shutdown_event.set)
        else:
            # ERROR, not WARNING: in the hall this line is the trace that an
            # outage was attempted and refused, which is exactly what it is for.
            log.error(decision.message)

    for name in ("SIGINT", "SIGBREAK"):
        sig = getattr(signal, name, None)
        if sig is None:
            continue
        try:
            signal.signal(sig, _handle)
        except (ValueError, OSError) as exc:
            # Not the main thread, or a platform that will not take it. The
            # server still runs; it is just killable the old way.
            log.warning(f"Could not install a {name} handler: {exc}")


@dataclass(frozen=True)
class InterruptDecision:
    """What to do about a console control event, and what to say about it."""

    should_exit: bool
    message: str
    presses_in_window: int


class InterruptPolicy:
    """Refuses a stray interrupt; obeys a deliberate one.

    `escape_presses` interrupts inside `escape_window_sec` mean the person at
    the keyboard meant it. Anything less is ignored and reported. Set
    `escape_presses=0` and no key combination can end the process — the
    documented stop path is `stop-captions` either way, so this is not the same
    as being unkillable.
    """

    def __init__(
        self,
        clock=time.monotonic,
        escape_presses: int = 3,
        escape_window_sec: float = 2.0,
    ):
        self._clock = clock
        self._escape_presses = escape_presses
        self._window = escape_window_sec
        self._presses: list[float] = []

    def on_interrupt(self) -> InterruptDecision:
        now = self._clock()

        # Only presses still inside the window count. An operator copying a
        # line out of the console once an hour must never accumulate their way
        # into stopping the captions.
        self._presses = [t for t in self._presses if now - t < self._window]
        self._presses.append(now)
        n = len(self._presses)

        if self._escape_presses > 0 and n >= self._escape_presses:
            return InterruptDecision(
                should_exit=True,
                message=(
                    f"Ctrl+C {n} times in {self._window:g}s - stopping, as asked."
                ),
                presses_in_window=n,
            )

        stop_hint = (
            "Use stop-captions (or POST /api/shutdown) to stop the server."
        )
        if self._escape_presses <= 0:
            tail = f"{stop_hint} Ctrl+C cannot end it on this machine."
        else:
            remaining = self._escape_presses - n
            tail = (
                f"{stop_hint} Press Ctrl+C {remaining} more "
                f"{'time' if remaining == 1 else 'times'} within "
                f"{self._window:g}s to exit anyway."
            )

        return InterruptDecision(
            should_exit=False,
            message=f"Ctrl+C ignored - captions stay up. {tail}",
            presses_in_window=n,
        )


# ─────────────────────────────────────────────────────────────────────────────
# The command line
# ─────────────────────────────────────────────────────────────────────────────
#
# One program, `live-captions` installed or `uv run live_captions.py` from a
# checkout. Bare, or with only the old flags (--port, --propresenter,
# --log-dir), it is `serve` exactly as before: the mandir PC's logon task runs
# it that way and must not notice this section exists.

SUBCOMMANDS = ("serve", "config", "migrate", "doctor", "devices", "overlay-gate", "version")


def _build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--data-dir", default=None, metavar="DIR",
                        help=f"settings and state folder (default: per OS; "
                             f"${app_config.DATA_DIR_ENV} also works)")

    p = argparse.ArgumentParser(
        prog="live-captions",
        description="Live Captions engine. With no command, the same as `serve`.")
    sub = p.add_subparsers(dest="command", metavar="COMMAND")

    s = sub.add_parser("serve", parents=[common], help="run the captions server (the default)")
    s.add_argument("--port", type=_port_arg, default=DEFAULT_PORT, metavar="N|auto",
                   help=f"port to listen on (default {DEFAULT_PORT}, which the saved overlay URL "
                        f"names). auto: {DEFAULT_PORT}, else the next free port. Exit code "
                        f"{EXIT_PORT_IN_USE} if the port is in use")
    s.add_argument("--propresenter", action="store_true",
                   help="Also push captions to ProPresenter Messages overlay")
    s.add_argument("--log-dir", default=None,
                   help=f"Where to write {LOG_FILENAME} (default: logs/ in a checkout, "
                        f"the per-OS log folder installed; ${LOG_DIR_ENV} also works)")
    s.add_argument("--supervised", action="store_true",
                   help="run under the desktop app: print one JSON ready line on stdout "
                        "once listening")

    c = sub.add_parser("config", help="show or change settings")
    csub = c.add_subparsers(dest="config_command", metavar="ACTION")
    csub.required = True
    csub.add_parser("list", parents=[common], help="every setting, its value and where it comes from")
    g = csub.add_parser("get", parents=[common], help="one setting's value")
    g.add_argument("key")
    st = csub.add_parser("set", parents=[common],
                         help="save a setting; use - as VALUE to read it from stdin "
                              "(required for keys)")
    st.add_argument("key")
    st.add_argument("value")
    u = csub.add_parser("unset", parents=[common], help="reset a setting to its default")
    u.add_argument("key")
    csub.add_parser("path", parents=[common], help="print where the settings file is")

    m = sub.add_parser("migrate", parents=[common],
                       help="import settings and files from an existing install")
    m.add_argument("--from", dest="source", required=True, metavar="FOLDER_OR_ENV",
                   help="the old install's folder, or its .env file")

    d = sub.add_parser("doctor", parents=[common],
                       help="check keys, devices, port, glossary and data folder; exit 1 on a failure")
    d.add_argument("--port", type=int, default=8765)
    d.add_argument("--online", action="store_true",
                   help="also ask Sarvam and Gemini whether the saved keys work")

    sub.add_parser("devices", parents=[common], help="list audio inputs")
    sub.add_parser("overlay-gate", help="run the overlay gate (start and stop captions from the video mixer's overlay button); "
                                        "its own --help lists its options")
    sub.add_parser("version", help="print the version")
    return p


def _show(s: "app_config.Setting", value) -> str:
    if value is None:
        return "(none)"
    return app_config.to_env(s, value)


def _cmd_config(args) -> int:
    action = args.config_command
    if action == "path":
        print(app_config.config_path())
        return 0
    if action == "list":
        resolved = app_config.resolve()
        width = max(len(s.key) for s in app_config.SETTINGS)
        for group in app_config.GROUPS:
            rows = [s for s in app_config.SETTINGS if s.group == group["id"]]
            if not rows:
                continue
            print(f"# {group['title']}")
            for s in rows:
                r = resolved[s.key]
                shown = ("set" if r["is_set"] else "not set") if s.secret else _show(s, r["value"])
                print(f"{s.key:<{width}}  {shown:<36}  {r['source']}")
            print()
        print(f"# settings file: {app_config.config_path()}")
        return 0

    key = args.key
    s = app_config.SETTING.get(key)
    if s is None:
        why = app_config.REMOVED_SETTINGS.get(key, "not a setting; see `live-captions config list`")
        print(f"{key}: {why}", file=sys.stderr)
        return 2

    if action == "get":
        r = app_config.resolve()[key]
        if s.secret:
            print(f"{'set' if r['is_set'] else 'not set'} ({r['source']})")
        else:
            print(_show(s, r["value"]))
        return 0

    if action == "set":
        value = args.value
        if s.secret and value != "-":
            print(f"{key} is a secret and is never taken on the command line, where it "
                  f"would stay in shell history and the process list. Use:\n"
                  f"  live-captions config set {key} -\n"
                  f"and paste it, or pipe it in.", file=sys.stderr)
            return 2
        if value == "-":
            if sys.stdin.isatty():
                import getpass
                value = getpass.getpass(f"{key}: ") if s.secret else input(f"{key}: ")
            else:
                value = sys.stdin.read()
            value = value.strip()
        try:
            result = app_config.update({key: value})
        except app_config.SettingsError as e:
            for k, msg in e.errors.items():
                print(f"{k} {msg}", file=sys.stderr)
            return 2
        except app_config.StoreError as e:
            print(str(e), file=sys.stderr)
            return 1
        if not result["changed"]:
            print(f"{key} unchanged.")
        elif s.applies == "session":
            print(f"Saved {key}. A running engine uses it from the next Start.")
        else:
            print(f"Saved {key}. Restart the engine to apply it.")
        return 0

    if action == "unset":
        try:
            app_config.update({key: None})
        except (app_config.SettingsError, app_config.StoreError) as e:
            print(str(e), file=sys.stderr)
            return 1
        r = app_config.resolve()[key]
        if r["source"] == "environment":
            print(f"Removed the saved {key}, but the environment still sets it, and wins.")
        elif s.secret:
            print(f"Removed {key}.")
        else:
            print(f"{key} reset to the default ({_show(s, s.default)}). "
                  f"Restart the engine to apply it.")
        return 0
    return 2


def _cmd_migrate(args) -> int:
    try:
        result = app_config.import_from(args.source)
    except app_config.SettingsError as e:
        for k, msg in e.errors.items():
            print(f"{k} {msg}", file=sys.stderr)
        return 1
    except app_config.StoreError as e:
        print(str(e), file=sys.stderr)
        return 1
    print(f"Imported settings: {', '.join(result['imported']) or 'none'}")
    print(f"Copied files:      {', '.join(result['copied']) or 'none'}")
    for item in result["skipped"]:
        print(f"Skipped:           {item}")
    if result["imported"] or result["copied"]:
        print("Restart the engine to apply.")
    return 0


# ── When the port is taken ───────────────────────────────────────────────────
#
# vMix's overlay URL names port 8765 (ADR 0002), so a taken port is not a
# detail: it is the difference between captions in the hall and a blank
# screen. "OSError: [Errno 48]" told nobody what to do. This says which program
# holds the port, whether it is a Live Captions already running, and the exact
# command for another port, and `serve` exits with its own code so the desktop
# shell can tell this apart from a crash.

DEFAULT_PORT = 8765
EXIT_PORT_IN_USE = 3
_PORT_LOOKUP_TIMEOUT_SEC = 3.0


class PortInUseError(Exception):
    def __init__(self, port: int):
        super().__init__(f"port {port} is in use")
        self.port = port


def _port_arg(value: str):
    """argparse type for `serve --port`: a port number, or `auto`."""
    if value.strip().lower() == "auto":
        return "auto"
    try:
        port = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError(f"{value!r} is not a port number (or 'auto')")
    if not 1 <= port <= 65535:
        raise argparse.ArgumentTypeError(f"{port} is not between 1 and 65535")
    return port


def _is_addr_in_use(e: OSError) -> bool:
    import errno
    return (e.errno in {errno.EADDRINUSE, 48, 98, 10048}
            or getattr(e, "winerror", None) == 10048)


def _port_is_free(port: int) -> bool:
    """Whether the server could own `port` right now, for the overlay too.

    Two binds, both must succeed. 0.0.0.0 is what the server listens on,
    with SO_REUSEADDR on POSIX as aiohttp does (a socket in TIME_WAIT does
    not count as taken), never on Windows, where it would let us steal the
    port. 127.0.0.1 as well, because macOS lets a wildcard bind succeed over
    a process that holds only 127.0.0.1:port: the new server would start,
    and vMix's http://127.0.0.1:8765 overlay would still reach the old one,
    since the more specific bind wins. Nothing is sent to the holder."""
    import socket
    for host in ("0.0.0.0", "127.0.0.1"):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            if os.name != "nt":
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind((host, port))
            except OSError:
                return False
    return True


def find_free_port(start: int, limit: int = 100) -> "int | None":
    for port in range(start, min(start + limit, 65536)):
        if _port_is_free(port):
            return port
    return None


def _self_command() -> str:
    """How to run this program again, as the person reading would type it."""
    return "live-captions" if app_config.is_frozen() else "uv run live_captions.py"


def _run_quiet(cmd: "list[str]", timeout: float = _PORT_LOOKUP_TIMEOUT_SEC) -> "str | None":
    """stdout of `cmd`, or None if it is missing, fails, or takes too long."""
    import subprocess
    kwargs: dict = {}
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        done = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout,
                              env={**os.environ, "LC_ALL": "C"}, **kwargs)
    except (OSError, subprocess.SubprocessError):
        return None
    if done.returncode != 0 or not done.stdout.strip():
        return None
    return done.stdout


# Each parser takes the tool's text exactly as it prints it; the tests feed
# them captured output from each platform.

def _parse_lsof(text: str) -> "list[dict]":
    """`lsof -nP -iTCP:<port> -sTCP:LISTEN`: COMMAND PID USER FD TYPE ..."""
    out, seen = [], set()
    for line in text.splitlines()[1:]:
        parts = line.split()
        if len(parts) >= 2 and parts[1].isdigit() and int(parts[1]) not in seen:
            seen.add(int(parts[1]))
            out.append({"pid": int(parts[1]), "name": parts[0]})
    return out


_PS_LINE = re.compile(r"^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.*\S)\s*$")


def _parse_ps(text: str) -> "dict | None":
    """`ps -o pid=,lstart=,command= -p <pid>`: pid, a five-word start time, the command."""
    for line in text.splitlines():
        m = _PS_LINE.match(line)
        if m:
            return {"pid": int(m.group(1)), "started": re.sub(r"\s+", " ", m.group(2)),
                    "command": m.group(3)}
    return None


def _parse_ss(text: str, port: int) -> "list[dict]":
    """`ss -ltnpH`: State Recv-Q Send-Q Local Peer Process."""
    out = []
    for line in text.splitlines():
        parts = line.split()
        if len(parts) < 4 or not parts[3].endswith(f":{port}"):
            continue
        m = re.search(r'\("([^"]+)",pid=(\d+)', line)
        out.append({"pid": int(m.group(2)), "name": m.group(1)} if m else {"pid": None, "name": None})
    return out


def _parse_powershell(text: str) -> "dict | None":
    """The JSON the PowerShell lookup below prints."""
    try:
        data = json.loads(text.strip())
    except ValueError:
        return None
    if isinstance(data, list):
        data = data[0] if data else None
    if not isinstance(data, dict) or data.get("pid") in (None, ""):
        return None
    return {"pid": int(data["pid"]), "name": data.get("name"),
            "command": data.get("command"), "started": data.get("started")}


def _parse_netstat(text: str, port: int) -> "int | None":
    """`netstat -ano -p TCP`: Proto Local Foreign State PID."""
    for line in text.splitlines():
        parts = line.split()
        if (len(parts) >= 5 and parts[0].upper() == "TCP" and parts[1].endswith(f":{port}")
                and parts[3].upper() == "LISTENING" and parts[4].isdigit()):
            return int(parts[4])
    return None


def _parse_tasklist(text: str) -> "str | None":
    """`tasklist /FI "PID eq <pid>" /FO CSV /NH`: "name","pid",..."""
    import csv
    for row in csv.reader(text.splitlines()):
        if len(row) >= 2 and row[1].strip().isdigit():
            return row[0]
    return None


_PS_LOOKUP = (
    "$c = Get-NetTCPConnection -LocalPort {port} -State Listen -ErrorAction SilentlyContinue "
    "| Select-Object -First 1; "
    "if ($c) {{ $p = Get-CimInstance Win32_Process -Filter \"ProcessId=$($c.OwningProcess)\"; "
    "[pscustomobject]@{{pid=$c.OwningProcess; name=$p.Name; command=$p.CommandLine; "
    "started=$(if ($p.CreationDate) {{ $p.CreationDate.ToString('yyyy-MM-dd HH:mm:ss') }} "
    "else {{ $null }})}} | ConvertTo-Json -Compress }}"
)


def _os_port_holder(port: int) -> "dict | None":
    """The process listening on `port`, as far as this OS will say:
    {"pid", "name", "command", "started", "via"}, or None."""
    if sys.platform == "win32":
        found = _parse_powershell(_run_quiet(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command",
             _PS_LOOKUP.format(port=port)]) or "")
        if found:
            return {**found, "via": "Get-NetTCPConnection"}
        pid = _parse_netstat(_run_quiet(["netstat", "-ano", "-p", "TCP"]) or "", port)
        if pid is None:
            return None
        name = _parse_tasklist(_run_quiet(
            ["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"]) or "")
        return {"pid": pid, "name": name, "command": None, "started": None, "via": "netstat"}

    listeners = _parse_lsof(_run_quiet(
        ["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN"]) or "")
    via = "lsof"
    if not listeners and sys.platform.startswith("linux"):
        listeners = _parse_ss(_run_quiet(["ss", "-ltnpH"]) or "", port)
        via = "ss"
    if not listeners:
        return None
    first = listeners[0]
    holder = {"pid": first["pid"], "name": first["name"], "command": None,
              "started": None, "via": via}
    if first["pid"] is not None:
        ps = _parse_ps(_run_quiet(
            ["ps", "-o", "pid=,lstart=,command=", "-p", str(first["pid"])]) or "")
        if ps:
            holder["command"], holder["started"] = ps["command"], ps["started"]
    return holder


def _http_json(url: str, timeout: float = 2.0):
    import urllib.request
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def describe_port_holder(port: int) -> dict:
    """Who is on `port`. `kind`: "ours" (this engine, answering /api/app),
    "legacy" (an older Live Captions: /api/config answers, /api/app does not),
    "other" (a process the OS named), or "unknown"."""
    holder = {"port": port, "kind": "unknown", "pid": None, "name": None, "command": None,
              "started": None, "version": None, "app_name": None, "via": None}
    info = _http_json(f"http://127.0.0.1:{port}/api/app")
    if isinstance(info, dict) and info.get("name") == "live-captions":
        holder.update(kind="ours", version=info.get("version"), pid=info.get("pid"))
    else:
        cfg = _http_json(f"http://127.0.0.1:{port}/api/config")
        if isinstance(cfg, dict) and "appName" in cfg and "sarvamLangs" in cfg:
            holder.update(kind="legacy", app_name=cfg.get("appName"))
    found = _os_port_holder(port)
    if found:
        for k in ("name", "command", "started", "via"):
            holder[k] = found.get(k)
        if holder["pid"] is None:
            holder["pid"] = found.get("pid")
        if holder["kind"] == "unknown":
            holder["kind"] = "other"
    return holder


def _process_phrase(h: dict) -> str:
    what = h.get("command") or h.get("name")
    bits = []
    if h.get("pid") is not None:
        bits.append(f"pid {h['pid']}")
    if what:
        bits.append(what)
    phrase = ", ".join(bits)
    if h.get("started"):
        phrase += f", started {h['started']}"
    return phrase


def holder_summary(h: dict) -> str:
    """One line: who holds the port."""
    port = h["port"]
    if h["kind"] == "ours":
        return (f"Live Captions {h.get('version') or '?'} is already running on port {port}"
                + (f" (pid {h['pid']})" if h.get("pid") is not None else ""))
    proc = _process_phrase(h)
    if h["kind"] == "legacy":
        name = f' ("{h["app_name"]}")' if h.get("app_name") else ""
        return (f"an older Live Captions{name} holds port {port}"
                + (f": {proc}" if proc else ""))
    if h["kind"] == "other" and proc:
        return f"port {port} is held by {proc}"
    if h["kind"] == "other":
        return f"port {port} is held by a process this machine would not name"
    return f"port {port} is in use, and this machine could not tell which program holds it"


def port_in_use_message(h: dict, free: "int | None") -> str:
    port = h["port"]
    lines = [f"Port {port} is already in use, so the captions server cannot start."]
    if h["kind"] == "ours":
        lines.append(f"{holder_summary(h)[0].upper()}{holder_summary(h)[1:]}. Open "
                     f"http://127.0.0.1:{port}/ to use it; a second copy is not needed.")
    elif h["kind"] == "legacy":
        lines.append(f"{holder_summary(h)[0].upper()}{holder_summary(h)[1:]}. Stop it first "
                     f"(stop-captions, or end that process), then start this one.")
    else:
        lines.append(f"{holder_summary(h)[0].upper()}{holder_summary(h)[1:]}.")
    if free is not None:
        lead = "To run a second copy anyway" if h["kind"] == "ours" else "To start on another port instead"
        lines.append(f"{lead}:  {_self_command()} serve --port {free}")
        if port == DEFAULT_PORT or free != DEFAULT_PORT:
            lines.append(f"Note: the overlay URL saved in your video mixer is "
                         f"http://127.0.0.1:{DEFAULT_PORT}/?overlay=1. On port {free} the hall "
                         f"screen shows nothing until that URL is changed to match.")
    else:
        lines.append(f"No free port found near {port} either.")
    return "\n".join(lines)


def _report_port_in_use(port: int) -> None:
    """Say it plainly on stderr, and in the log."""
    h = describe_port_holder(port)
    free = find_free_port(port + 1)
    msg = port_in_use_message(h, free)
    try:
        print("\n" + msg + "\n", file=sys.stderr, flush=True)
    except (OSError, ValueError):
        pass
    for line in msg.splitlines():
        log.error(line)


def _resolve_auto_port() -> "int | None":
    """`--port auto`: 8765 if free, else the next free one, said loudly,
    because the overlay URL vMix holds names 8765."""
    if _port_is_free(DEFAULT_PORT):
        log.info(f"--port auto: {DEFAULT_PORT} is free, using it")
        return DEFAULT_PORT
    h = describe_port_holder(DEFAULT_PORT)
    free = find_free_port(DEFAULT_PORT + 1)
    if free is None:
        return None
    msg = "\n".join([
        "!" * 72,
        f"--port auto: {DEFAULT_PORT} is taken ({holder_summary(h)}).",
        f"USING PORT {free} INSTEAD.",
        f"Operator page: http://127.0.0.1:{free}/",
        f"Overlay URL:   http://127.0.0.1:{free}/?overlay=1",
        f"The saved overlay URL names port {DEFAULT_PORT}: the hall screen shows NOTHING until",
        f"the browser input's URL is changed to port {free} in the video mixer.",
        "!" * 72,
    ])
    try:
        print("\n" + msg + "\n", file=sys.stderr, flush=True)
    except (OSError, ValueError):
        pass
    for line in msg.splitlines():
        log.warning(line)
    return free


def _cmd_doctor(args) -> int:
    rows: list[tuple[str, str, str]] = []

    def add(level: str, what: str, detail: str) -> None:
        rows.append((level, what, detail))

    # Data folder and settings file.
    d = app_config.data_dir()
    try:
        d.mkdir(parents=True, exist_ok=True)
        probe = d / f".doctor-{os.getpid()}"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
        add("OK", "Data folder", f"{d} (writable)")
        # What `serve` does first, so a fresh install checked before its first
        # start is judged on the glossary it is about to get. Never overwrites.
        app_config.seed_data_dir()
    except OSError as e:
        add("FAIL", "Data folder", f"{d} is not writable: {e}")
    try:
        app_config.load_store(strict=True)
        cfg = app_config.config_path()
        add("OK", "Settings file", str(cfg) if cfg.exists() else f"none yet at {cfg}; defaults in use")
    except app_config.StoreError as e:
        add("FAIL", "Settings file", str(e))

    # Keys. Present is not the same as working, and the line says which it checked.
    resolved = app_config.resolve()
    needed = "GEMINI_API_KEY" if SPEECH_SERVICE == "gemini" else "SARVAM_API_KEY"
    for key, service in (("SARVAM_API_KEY", "sarvam"), ("GEMINI_API_KEY", "gemini")):
        label = app_config.SETTING[key].label
        r = resolved[key]
        if r["is_set"]:
            if args.online:
                res = asyncio.run(probe_service_key(service, app_config.secret_value(key) or ""))
                add("OK" if res["ok"] else "FAIL", label, res["message"])
            else:
                add("OK", label, f"set ({r['source']}); not checked online, "
                                 f"run `doctor --online` to verify it works")
        elif r["source"] == "config":
            add("FAIL", label, "saved, but could not be read back from the keychain; save it again")
        elif key == needed:
            add("FAIL", label, f"not set, and {speech_service_label()} needs it to listen")
        elif key == "GEMINI_API_KEY" and TRANSLATOR == "gemini":
            add("WARN", label, "not set: every line will come from Mayura, unbriefed")
        else:
            add("WARN", label, "not set: no Mayura rung, so a line Gemini cannot translate "
                               "goes up as the source text")

    # The glossary is the quality margin, so a missing one is a failure.
    gpath = Path(GLOSSARY_PATH)
    if not gpath.is_file():
        add("FAIL", "Glossary", f"no file at {gpath}: the translator would run unbriefed")
    else:
        brief, terms = load_glossary(str(gpath))
        if terms:
            add("OK", "Glossary", f"{gpath}: {len(terms)} terms"
                                  + ("" if brief else ", no brief"))
        else:
            add("FAIL", "Glossary", f"{gpath} has no terms (or did not parse); see the log line above")

    # The operator page and the overlay.
    dist = app_config.resources_dir() / "web" / "dist" / "index.html"
    if dist.is_file():
        add("OK", "Operator page", f"built ({dist.parent})")
    else:
        add("FAIL", "Operator page", f"not built: no {dist}; the overlay would be blank")

    # Audio inputs.
    try:
        devices = list_audio_devices()
        usable = [x for x in devices if x.get("worksAt16k")]
        if not devices:
            add("FAIL", "Audio inputs", "none found")
        elif not usable:
            add("FAIL", "Audio inputs", f"{len(devices)} found, none works at 16 kHz")
        else:
            add("OK", "Audio inputs", f"{len(devices)} found, {len(usable)} work at 16 kHz")
    except Exception as e:
        add("FAIL", "Audio inputs", f"could not list them: {type(e).__name__}: {e}")

    # The port vMix's overlay URL names.
    if _port_is_free(args.port):
        add("OK", "Port", f"{args.port} is free")
    else:
        h = describe_port_holder(args.port)
        if h["kind"] == "ours":
            add("OK", "Port", holder_summary(h))
        else:
            free = find_free_port(args.port + 1)
            hint = f"; free instead: {_self_command()} serve --port {free}" if free else ""
            add("FAIL", "Port", holder_summary(h) + hint)

    # Where the log will go.
    ld = app_config.log_dir()
    try:
        ld.mkdir(parents=True, exist_ok=True)
        probe = ld / f".doctor-{os.getpid()}"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
        add("OK", "Log folder", f"{ld} (writable)")
    except OSError as e:
        add("WARN", "Log folder", f"{ld} is not writable ({e}); the server falls back "
                                  f"to another folder and says which on its first line")

    width = max(len(w) for _, w, _ in rows)
    for level, what, detail in rows:
        print(f"[{level:^4}] {what:<{width}}  {detail}")
    failures = sum(1 for level, _, _ in rows if level == "FAIL")
    print()
    print(f"{failures} failure(s)." if failures else "All checks passed.")
    return 1 if failures else 0


def _cmd_devices(args) -> int:
    try:
        devices = list_audio_devices()
    except Exception as e:
        print(f"Could not list audio inputs: {type(e).__name__}: {e}", file=sys.stderr)
        return 1
    if not devices:
        print("No audio inputs found.")
        return 0
    for x in devices:
        notes = []
        if x.get("default"):
            notes.append("default")
        if not x.get("worksAt16k"):
            notes.append("does NOT work at 16 kHz")
        print(f"{x['id']:>3}  {x['name']}" + (f"  [{', '.join(notes)}]" if notes else ""))
    return 0


def _cmd_overlay_gate(rest: "list[str]") -> None:
    """Delegate to the gate's own main(), pointing it at this install's data and
    log folders unless told otherwise. From a checkout those are the paths it
    always used."""
    argv: list[str] = []
    skip = False
    for i, a in enumerate(rest):
        if skip:
            skip = False
            continue
        if a == "--data-dir":
            skip = True
            continue
        if a.startswith("--data-dir="):
            continue
        argv.append(a)
    if not any(a == "--settings" or a.startswith("--settings=") for a in argv):
        argv += ["--settings", str(app_config.data_dir() / "overlay-gate.json")]
    if not any(a == "--log-dir" or a.startswith("--log-dir=") for a in argv):
        argv += ["--log-dir", str(app_config.log_dir())]
    from tools.vmix import overlay_gate
    overlay_gate.main(argv)


def entry(argv: "list[str] | None" = None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] == "overlay-gate":
        explicit = app_config.data_dir_from_argv(argv[1:])
        if explicit:
            app_config.set_data_dir(explicit)
        return _cmd_overlay_gate(argv[1:])
    if not argv or (argv[0].startswith("-") and argv[0] not in ("-h", "--help")):
        argv = ["serve"] + argv
    args = _build_parser().parse_args(argv)
    if getattr(args, "data_dir", None):
        app_config.set_data_dir(args.data_dir)

    if args.command == "serve":
        return _cmd_serve(args)
    if args.command == "version":
        print(f"live-captions {VERSION} ({build_commit()})")
        return None
    handlers = {"config": _cmd_config, "migrate": _cmd_migrate,
                "doctor": _cmd_doctor, "devices": _cmd_devices}
    code = handlers[args.command](args)
    if code:
        raise SystemExit(code)
    return None


def _quiet_console_under_shell() -> None:
    """Under the desktop app, the console is a file the shell never rotates
    (engine-console.log), and the engine can stay attached for days. Every
    INFO line, captions included, is already in the rotating log file, so the
    console keeps warnings, errors and tracebacks only: what the shell shows
    when the engine fails. The ready line goes straight to stdout and is
    unaffected. Only once the rotating file is known to work, so a logging
    fault never leaves the engine silent."""
    for h in logging.getLogger().handlers:
        if isinstance(h, logging.StreamHandler) and not isinstance(h, logging.FileHandler):
            h.setLevel(logging.WARNING)


def _cmd_serve(args):
    # Under the desktop app the engine outlives its parent: a crashed window
    # must not take the hall's captions with it.
    if getattr(args, "supervised", False) and hasattr(signal, "SIGHUP"):
        signal.signal(signal.SIGHUP, signal.SIG_IGN)

    log_path = configure_logging(args.log_dir)
    args.log_path = str(log_path) if log_path else None
    if getattr(args, "supervised", False) and log_path:
        _quiet_console_under_shell()

    # A banner, so a log covering a fortnight can be cut at the restarts.
    # Reconstructing outage 1 meant reading Task Scheduler for the times
    # this line would have printed for free.
    log.info("=" * 64)
    log.info(f"Live captions starting - pid {os.getpid()}, port {args.port}")
    log.info(f"Version {VERSION} ({build_commit()}), "
             f"{'desktop' if getattr(args, 'supervised', False) else 'cli'} mode, "
             f"data folder {app_config.data_dir()}")
    store = app_config.load_store()
    overridden = [s.key for s in app_config.SETTINGS if app_config.env_locked(s.key)
                  and (s.key in store["values"] or s.key in store["secrets"])]
    if overridden:
        log.warning("Saved in the app but overridden by the environment: "
                    + ", ".join(overridden))
    if log_path:
        log.info(f"Log file: {log_path}")
    else:
        log.warning(
            "NO WRITABLE LOG DIRECTORY - this session logs to the console only, "
            f"and the log dies with the window. Set {LOG_DIR_ENV} to a writable path."
        )

    # The port, before anything else starts: a taken one is said plainly and
    # exits with its own code, never as a traceback.
    if args.port == "auto":
        chosen = _resolve_auto_port()
        if chosen is None:
            _report_port_in_use(DEFAULT_PORT)
            log.info(f"Live captions exiting - pid {os.getpid()} - port in use")
            raise SystemExit(EXIT_PORT_IN_USE)
        args.port = chosen
    elif not _port_is_free(args.port):
        _report_port_in_use(args.port)
        log.info(f"Live captions exiting - pid {os.getpid()} - port in use")
        raise SystemExit(EXIT_PORT_IN_USE)

    # Every way this process can end, named in the log, because the whole
    # point of the file is that the next reader does not have to guess.
    outcome = "unknown"
    try:
        asyncio.run(main(args))
    except PortInUseError as e:
        outcome = "port in use"
        _report_port_in_use(e.port)
    except KeyboardInterrupt:
        # On Windows a console close arrives here too.
        outcome = "Ctrl+C"
        log.warning("Stopped by Ctrl+C or a closed console (KeyboardInterrupt).")
    except Exception:
        # Without this the traceback goes to stderr — which the file handler
        # is not attached to, and which under the logon task's hidden window
        # goes nowhere at all. The `finally` line below would then print, and
        # a crash log would end looking exactly like a clean shutdown. The
        # hand-typed `2> ...err.log` redirect this replaces did catch
        # tracebacks; replacing it with something worse would not be a fix.
        outcome = "CRASHED"
        log.exception("CRASHED - the server loop raised:")
    else:
        outcome = "clean"
        log.info("Stopped: the server loop returned.")
    finally:
        # No logging.shutdown() here — atexit already runs it, and the file
        # handler flushes on every record anyway. That flush is the property
        # that matters: nothing about the 3 September outages exited cleanly.
        log.info(f"Live captions exiting - pid {os.getpid()} - {outcome}")

    # Non-zero so Task Scheduler's LastTaskResult tells the truth as well.
    # A crash that reports success is how a machine ends up believed healthy.
    if outcome == "CRASHED":
        raise SystemExit(1)
    if outcome == "port in use":
        raise SystemExit(EXIT_PORT_IN_USE)


if __name__ == "__main__":
    entry()
