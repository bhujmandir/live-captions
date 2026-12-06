"""Gemini-only mode: Gemini Live listening, with no SARVAM_API_KEY at all.

What this guards is the property the whole project rests on — **no rung of the
ladder returns nothing** — in a configuration where one rung (Mayura) does not
exist. Two faults were waiting in it before this mode was written:

* `_sarvam_session` switched off ALL translation whenever the Sarvam key was
  missing, Gemini included. Gemini-only mode would have put untranslated
  Gujarati on the hall's screen, captions arriving on time, every log line
  looking healthy.
* `translate_line` made a Mayura HTTP call per line with an empty key — a
  doomed request, latency, and a 401 warning per caption — before landing on
  the source text anyway.

The real `GeminiLiveClient` is not used here. It is injected through the same
`client=` seam the Sarvam tests use (a `FakeSarvamClient`), because the adapter
presents the same `speech_to_text_streaming.connect()` surface. No network, no
API key, no audio device: any HTTP the translators attempt lands on a recording
fake session, so "no Mayura request was made" is an observation, not a hope.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import subprocess
import sys

import aiohttp as real_aiohttp
import pytest

import live_captions as lc
from tests.fakes import FakeSarvamClient, FakeSession, scripted_audio, speech

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# A whole sentence: punctuated and over SENTENCE_MIN_WORDS, so the assembler
# releases it as it arrives.
GUJARATI = "પહેલી પંક્તિ અહીં પૂરી થાય છે."
GUJARATI_2 = "બીજી પંક્તિ અહીં પૂરી થાય છે."
ENGLISH = "The first line ends here, said in English by Gemini."


# ── doubles ──────────────────────────────────────────────────────────────

class RecordingHTTP:
    """Stands in for the pooled aiohttp session the translators post on.

    Records every POST by URL. Answers nothing useful: the Gemini rung is
    patched at `_gemini_translate` in these tests, so any request that reaches
    here is one that should not have been made — and a Mayura request shows up
    by its URL.
    """

    def __init__(self):
        self.posts: list[str] = []

    def post(self, url, *, json=None, headers=None, timeout=None):
        self.posts.append(url)
        raise AssertionError(f"unexpected HTTP POST to {url}")

    async def close(self):
        pass

    @property
    def mayura_posts(self) -> list[str]:
        return [u for u in self.posts if u.startswith(lc.SARVAM_TRANSLATE_URL)]


class _AiohttpShim:
    """`aiohttp` with only `ClientSession` replaced (see test_gemini_context)."""

    def __init__(self, session: RecordingHTTP):
        self._session = session

    def ClientSession(self, *a, **kw):
        return self._session

    def __getattr__(self, name):
        return getattr(real_aiohttp, name)


@pytest.fixture
def gemini_only(monkeypatch, tmp_path, documented_defaults, no_api_key):
    """Gemini-only mode as a deployment with just a GEMINI_API_KEY runs it.

    Requests `documented_defaults` and `no_api_key` by name so it runs after
    them: they pin Sarvam as the speech service and strip every key.
    """
    monkeypatch.setattr(lc, "SPEECH_SERVICE", "gemini")
    monkeypatch.setattr(lc, "GEMINI_LIVE_MODE", "transcribe")
    monkeypatch.setattr(lc, "TRANSLATOR", "gemini")
    monkeypatch.setattr(lc, "GEMINI_API_KEY", "test-gemini-key-not-real")
    monkeypatch.delenv("SARVAM_API_KEY", raising=False)
    monkeypatch.setattr(lc, "GLOSSARY_PATH", str(tmp_path / "no-glossary.json"))
    monkeypatch.setattr(lc, "_NO_MAYURA_RUNG_NOTED", False)
    http = RecordingHTTP()
    monkeypatch.setattr(lc, "aiohttp", _AiohttpShim(http))
    return http


@pytest.fixture
def gemini_rung(monkeypatch):
    """The Gemini text translator, patched: records each line, answers `.result`."""
    calls: list[str] = []

    async def fake_gemini(session, api_key, text, **kw):
        calls.append(text)
        return fake_gemini.result

    fake_gemini.result = ENGLISH
    fake_gemini.calls = calls
    monkeypatch.setattr(lc, "_gemini_translate", fake_gemini)
    return fake_gemini


async def run_session(clock, broadcaster, state, finals: list[str],
                      client=None) -> FakeSarvamClient:
    """Drive the real supervisor; the fake speech link hands over `finals`."""
    at_frame = {2 * (i + 1): text for i, text in enumerate(finals)}

    async def talk(n, session):
        if n in at_frame:
            session.emit_transcript(at_frame[n])

    if client is None:
        client = FakeSarvamClient(sessions=[FakeSession(clock, on_frame=talk)])
    frames = [speech()] * (2 * len(finals) + 4)
    await asyncio.wait_for(lc.sarvam_loop(
        scripted_audio(frames, clock, broadcaster), broadcaster, False,
        asyncio.Event(), state, sarvam_cfg={"model": "saaras:v3"}, client=client,
    ), timeout=30.0)
    return client


def caption_texts(broadcaster) -> list[str]:
    return [m["text"] for m in broadcaster.of_type("final")]


# ── 1 · configuration is validated where it is read ──────────────────────

@pytest.mark.parametrize("name, allowed, default", [
    ("CAPTION_SPEECH", lc.SPEECH_SERVICES, "sarvam"),
    ("GEMINI_LIVE_MODE", lc.GEMINI_LIVE_MODES, "transcribe"),
])
def test_a_typo_falls_back_to_the_default_and_says_so_at_error(
        monkeypatch, caplog, name, allowed, default):
    """`gemnii` must not reach three readers as three different answers."""
    monkeypatch.setenv(name, "gemnii")
    with caplog.at_level(logging.ERROR):
        assert lc._env_choice(name, allowed, default) == default
    assert f"{name}='gemnii'" in caplog.text
    assert f"Falling back to {default!r}" in caplog.text


@pytest.mark.parametrize("name, allowed, default, raw, expected", [
    ("CAPTION_SPEECH", lc.SPEECH_SERVICES, "sarvam", " Gemini ", "gemini"),
    ("CAPTION_SPEECH", lc.SPEECH_SERVICES, "sarvam", "", "sarvam"),
    ("GEMINI_LIVE_MODE", lc.GEMINI_LIVE_MODES, "transcribe", "TRANSLATE", "translate"),
])
def test_a_valid_value_is_read_case_and_space_insensitively(
        monkeypatch, caplog, name, allowed, default, raw, expected):
    monkeypatch.setenv(name, raw)
    with caplog.at_level(logging.ERROR):
        assert lc._env_choice(name, allowed, default) == expected
    assert caplog.text == "", "a valid (or empty) value is not an error"


def test_sarvam_and_transcribe_are_the_documented_defaults(monkeypatch):
    monkeypatch.delenv("CAPTION_SPEECH", raising=False)
    monkeypatch.delenv("GEMINI_LIVE_MODE", raising=False)
    assert lc._env_choice("CAPTION_SPEECH", lc.SPEECH_SERVICES, "sarvam") == "sarvam"
    assert lc._env_choice("GEMINI_LIVE_MODE", lc.GEMINI_LIVE_MODES,
                          "transcribe") == "transcribe"


def test_the_module_reads_the_typo_at_import_and_still_starts():
    """The real import path, in a fresh interpreter: a typo in either variable
    lands on the default, is logged at ERROR, and does not stop the import —
    a server that refuses to start is invisible behind the mandir's .bat."""
    # Present-but-empty, not absent: the module loads .env on import and
    # dotenv only fills variables that are missing, so this keeps a real .env
    # (keys, a tuned GEMINI_LIVE_MODEL) out of the child entirely.
    env = dict(os.environ, CAPTION_SPEECH="gemnii", GEMINI_LIVE_MODE="tranlsate",
               GEMINI_LIVE_MODEL="", SARVAM_API_KEY="", GEMINI_API_KEY="")
    proc = subprocess.run(
        [sys.executable, "-c",
         "import json, live_captions as lc; print(json.dumps("
         "[lc.SPEECH_SERVICE, lc.GEMINI_LIVE_MODE, lc.GEMINI_LIVE_MODEL]))"],
        cwd=REPO, env=env, capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    assert json.loads(proc.stdout.strip().splitlines()[-1]) == [
        "sarvam", "transcribe", "gemini-3.5-live-translate-preview"]
    out = proc.stdout + proc.stderr
    assert "CAPTION_SPEECH='gemnii'" in out
    assert "GEMINI_LIVE_MODE='tranlsate'" in out


# ── 2 · the pipeline shape follows the Gemini Live mode ──────────────────

def test_gemini_transcribe_is_two_hop_so_the_briefed_translator_is_in_the_path(
        monkeypatch):
    monkeypatch.setattr(lc, "SPEECH_SERVICE", "gemini")
    monkeypatch.setattr(lc, "GEMINI_LIVE_MODE", "transcribe")
    monkeypatch.setattr(lc, "TRANSLATOR", "sarvam")   # does not change the shape
    assert lc.derive_pipeline("gu-IN", "en-IN") == {
        "sarvam_mode": "transcribe", "sarvam_lang": "gu-IN",
        "saaras_output_lang": "gu-IN", "needs_translation": True}


def test_gemini_translate_is_one_hop_with_nothing_left_to_translate(monkeypatch):
    monkeypatch.setattr(lc, "SPEECH_SERVICE", "gemini")
    monkeypatch.setattr(lc, "GEMINI_LIVE_MODE", "translate")
    monkeypatch.setattr(lc, "TRANSLATOR", "gemini")   # an external translator
    monkeypatch.setattr(lc, "RECORD_SOURCE_TEXT", True)  # and a recording flag
    # ...neither of which can put a source text into a one-hop link.
    assert lc.derive_pipeline("gu-IN", "en-IN") == {
        "sarvam_mode": "translate", "sarvam_lang": "gu-IN",
        "saaras_output_lang": "en-IN", "needs_translation": False}


@pytest.mark.parametrize("mode", ["transcribe", "translate"])
def test_same_language_in_and_out_never_translates_in_either_mode(monkeypatch, mode):
    monkeypatch.setattr(lc, "SPEECH_SERVICE", "gemini")
    monkeypatch.setattr(lc, "GEMINI_LIVE_MODE", mode)
    assert lc.derive_pipeline("gu-IN", "gu-IN")["needs_translation"] is False


# ── 3 · the live path, end to end, with no Sarvam key ────────────────────

async def test_a_gemini_only_final_is_translated_by_gemini_and_broadcast(
        clock, broadcaster, state, gemini_only, gemini_rung, caplog):
    """The headline: GEMINI_API_KEY only, Gujarati in, Gemini's English out.

    Fails if the session switches translation off for want of a Sarvam key —
    the caption would then be the Gujarati, on time and plausible-looking.
    """
    with caplog.at_level(logging.INFO):
        client = await run_session(clock, broadcaster, state, [GUJARATI])

    assert gemini_rung.calls == [GUJARATI], "Gemini was not asked to translate"
    assert caption_texts(broadcaster) == [ENGLISH]
    assert broadcaster.of_type("final")[0]["target_lang"] == "en"
    assert gemini_only.posts == [], "no other translator request was made"

    kw = client.connect_kwargs[0]
    assert kw["mode"] == "transcribe" and kw["language_code"] == "gu-IN"
    assert kw["target_language_code"] == "en-IN", \
        "the adapter needs to be told the target language"

    # The log names what is really in the path — including that Mayura is not.
    assert ("Speech: Gemini Live gemini-3.5-live-translate-preview (transcribe) · "
            "Translator: Gemini " in caplog.text)
    assert "source text underneath (no SARVAM_API_KEY, so no Mayura)" in caplog.text
    assert "Mayura underneath" not in caplog.text
    assert "translation disabled" not in caplog.text
    assert "translate fan-out (gemini)" in caplog.text


async def test_gemini_silent_with_no_sarvam_key_shows_the_source_and_never_calls_mayura(
        clock, broadcaster, state, gemini_only, gemini_rung, caplog):
    """The bottom rung, reached directly: the source text, not a blank — and
    not by way of a Mayura request that cannot succeed."""
    gemini_rung.result = None
    with caplog.at_level(logging.INFO):
        await run_session(clock, broadcaster, state, [GUJARATI, GUJARATI_2])

    assert caption_texts(broadcaster) == [GUJARATI, GUJARATI_2], \
        "a line Gemini could not answer must still reach the screen"
    assert gemini_only.mayura_posts == [], "a doomed Mayura request was made"
    assert gemini_only.posts == []
    # Said once per process, not once per caption.
    assert caplog.text.count("there is no Mayura rung") == 1
    assert "falling back to the source text (no Mayura rung)" in caplog.text
    assert "Mayura: HTTP" not in caplog.text


async def test_gemini_translate_mode_broadcasts_the_final_as_is_and_translates_nothing(
        clock, broadcaster, state, gemini_only, gemini_rung, monkeypatch, caplog):
    """One hop: the speech link already speaks English. A text translator
    called here would be translating English into English, paid per line."""
    monkeypatch.setattr(lc, "GEMINI_LIVE_MODE", "translate")
    with caplog.at_level(logging.INFO):
        client = await run_session(clock, broadcaster, state, [ENGLISH])

    assert caption_texts(broadcaster) == [ENGLISH]
    assert gemini_rung.calls == [], "the text translator was called in one-hop mode"
    assert gemini_only.posts == []
    kw = client.connect_kwargs[0]
    assert kw["mode"] == "translate" and kw["target_language_code"] == "en-IN"
    assert "Gemini Live translates in one hop" in caplog.text
    assert "text translator not used" in caplog.text


async def test_sarvam_translator_with_no_sarvam_key_is_called_out_and_still_captions(
        clock, broadcaster, state, gemini_only, gemini_rung, monkeypatch, caplog):
    """CAPTION_SPEECH=gemini with CAPTION_TRANSLATOR=sarvam and no Sarvam key is
    a misconfiguration: nothing can translate. Say so at ERROR, and still put
    the source text up rather than nothing."""
    monkeypatch.setattr(lc, "TRANSLATOR", "sarvam")
    with caplog.at_level(logging.INFO):
        await run_session(clock, broadcaster, state, [GUJARATI])

    assert caption_texts(broadcaster) == [GUJARATI]
    assert gemini_rung.calls == []
    assert gemini_only.posts == []
    errors = [r.getMessage() for r in caplog.records if r.levelno >= logging.ERROR]
    assert any("SOURCE TEXT" in m and "SARVAM_API_KEY" in m for m in errors), errors


# ── 4 · starting, with and without the right key ─────────────────────────

async def test_gemini_speech_without_a_gemini_key_refuses_and_does_not_ask_for_sarvam(
        clock, broadcaster, state, monkeypatch, caplog):
    monkeypatch.setattr(lc, "SPEECH_SERVICE", "gemini")
    monkeypatch.setattr(lc, "GEMINI_API_KEY", "")
    await lc.sarvam_loop(scripted_audio([], clock, broadcaster), broadcaster,
                         False, asyncio.Event(), state)

    assert "GEMINI_API_KEY not set" in caplog.text
    assert "SARVAM_API_KEY not set" not in caplog.text, \
        "Gemini-only mode must not demand the key it exists to do without"
    assert broadcaster.messages == [], "it bailed before doing anything at all"


async def test_gemini_speech_builds_the_adapter_and_not_the_sarvam_client(
        clock, broadcaster, state, monkeypatch):
    """With no client injected, production builds `GeminiLiveClient` from the
    Gemini key, model and mode — and touches nothing of Sarvam's."""
    import sarvamai

    built: list[tuple] = []
    session = FakeSession(clock)
    session.close()

    def fake_adapter(api_key, **kw):
        built.append((api_key, kw))
        return FakeSarvamClient(sessions=[session])

    def no_sarvam(*a, **kw):
        raise AssertionError("the Sarvam client was built in Gemini-only mode")

    widened: list[bool] = []
    monkeypatch.setattr(lc, "SPEECH_SERVICE", "gemini")
    monkeypatch.setattr(lc, "GEMINI_LIVE_MODE", "translate")
    monkeypatch.setattr(lc, "GEMINI_LIVE_MODEL", "some-live-model")
    monkeypatch.setattr(lc, "GEMINI_API_KEY", "gemini-key-from-the-environment")
    # raising=False: the class arrives from a parallel branch; this test must
    # describe the contract whether or not it is merged yet.
    monkeypatch.setattr(lc, "GeminiLiveClient", fake_adapter, raising=False)
    monkeypatch.setattr(sarvamai, "AsyncSarvamAI", no_sarvam)
    monkeypatch.setattr(lc, "_widen_sarvam_ws_ping_timeout",
                        lambda: widened.append(True))

    await lc.sarvam_loop(scripted_audio([], clock, broadcaster), broadcaster,
                         False, asyncio.Event(), state)

    assert built == [("gemini-key-from-the-environment",
                      {"model": "some-live-model", "mode": "translate"})]
    assert widened == [], "Sarvam's ping patch has no business on this path"


async def test_the_sarvam_default_does_not_send_the_adapter_only_kwarg(
        clock, broadcaster, state):
    """Sarvam's SDK may reject a kwarg it does not know."""
    client = FakeSarvamClient(sessions=[FakeSession(clock)])
    await run_session(clock, broadcaster, state, [], client=client)
    assert "target_language_code" not in client.connect_kwargs[0]


# ── 5 · labels that name what is really in the path ──────────────────────

def test_the_reachable_translator_is_source_text_when_nothing_can_translate(monkeypatch):
    monkeypatch.setattr(lc, "TRANSLATOR", "gemini")
    monkeypatch.setattr(lc, "GEMINI_API_KEY", "")
    assert lc.effective_translator("", "") == "source text"
    assert lc.effective_translator("g", "") == "gemini"
    monkeypatch.setattr(lc, "TRANSLATOR", "sarvam")
    assert lc.effective_translator("g", "") == "source text", \
        "naming Mayura with no key for it is the old lie again"


def test_the_path_line_the_mandir_pc_checks_for_is_unchanged_on_the_sarvam_default(
        monkeypatch):
    """SETUP.md tells the operator to look for exactly this line."""
    monkeypatch.setattr(lc, "TRANSLATOR", "gemini")
    monkeypatch.setattr(lc, "GEMINI_API_KEY", "g")
    pipe = lc.derive_pipeline("gu-IN", "en-IN")
    level, line = lc.describe_translation_path(
        pipe, sarvam_key="s", brief="", glossary={"કથા": "katha"})
    assert level == logging.INFO
    assert line == f"Translator: Gemini {lc.GEMINI_MODEL}, Mayura underneath, 1 glossary terms"


async def test_the_ladder_door_skips_mayura_without_a_key_and_still_returns_words(
        monkeypatch, gemini_rung):
    """`translate_line` on its own: no key, no Mayura call, never nothing."""
    mayura: list[str] = []

    async def fake_mayura(session, api_key, text, **kw):
        mayura.append(text)
        return "from mayura"

    monkeypatch.setattr(lc, "_mayura_translate", fake_mayura)
    monkeypatch.setattr(lc, "TRANSLATOR", "gemini")
    monkeypatch.setattr(lc, "_NO_MAYURA_RUNG_NOTED", False)
    for nothing in (None, "", "   "):
        gemini_rung.result = nothing
        out = await lc.translate_line(object(), "ક", source_lang="gu-IN",
                                      target_lang="en-IN", gemini_key="g",
                                      sarvam_key="")
        assert out == "ક"
    assert mayura == []
