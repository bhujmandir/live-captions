"""A slow translation costs its own caption time, never the captions behind it.

6 December: Gemini answered "HTTP 503, high demand" or nothing within its 5 s
timeout on 12 of 25 lines. Each of those took 6-7 s (the timeout, then Mayura),
captions came every ~4-6 s, and one lock around translate-and-deliver made
every line wait for the one before it to be TRANSLATED. The lag snowballed.

What these hold:

* translation runs as soon as a sentence is released, alongside any still in
  flight; only delivery waits, so captions still arrive in spoken order;
* a Gemini that has not answered by GEMINI_HEDGE_SEC has Mayura asked
  alongside it: its answer still wins if it comes, and if it does not, the
  line costs the timeout, not timeout + Mayura;
* while Gemini is overloaded, lines skip it for a while (GEMINI_BACKOFF),
  then try it again; a refusal is not overload;
* each caption logs where its time went, with no caption text;
* all of the above sit behind one switch, TRANSLATE_KEEP_UP, OFF by default,
  and off is the behaviour before them: one caption at a time, Mayura only
  after Gemini gives up, every line offered to Gemini.
"""
from __future__ import annotations

import asyncio
import logging
import time

import pytest

import live_captions as lc
from tests.test_speech_service import (  # noqa: F401  (fixtures by name)
    caption_texts, gemini_only, run_session,
)


class FakeHTTP:
    async def close(self):
        pass


@pytest.fixture(autouse=True)
def fresh_backoff(monkeypatch):
    monkeypatch.setattr(lc, "GEMINI_BACKOFF", lc.GeminiBackoff(3, 30.0))


@pytest.fixture(autouse=True)
def keep_up(monkeypatch):
    """Most tests here are of the switch ON; the last section turns it off."""
    monkeypatch.setattr(lc, "KEEP_UP", True)


# ── the pipeline ─────────────────────────────────────────────────────────────

LINES = [f"line {n} is said here in full." for n in (1, 2, 3)]


async def test_a_slow_line_does_not_hold_up_the_translation_of_the_next(
        clock, broadcaster, state, gemini_only, monkeypatch, caplog):  # noqa: F811
    started: dict[str, float] = {}
    finished: dict[str, float] = {}
    delay = {LINES[0]: 0.6, LINES[1]: 0.05, LINES[2]: 0.05}

    async def fake_gemini(session, api_key, text, **kw):
        started[text] = time.monotonic()
        await asyncio.sleep(delay[text])
        finished[text] = time.monotonic()
        return "EN " + text

    monkeypatch.setattr(lc, "_gemini_translate", fake_gemini)
    t0 = time.monotonic()
    with caplog.at_level(logging.INFO):
        await run_session(clock, broadcaster, state, LINES)
    elapsed = time.monotonic() - t0

    assert started[LINES[1]] < finished[LINES[0]], \
        "line 2 waited for line 1's translation to finish before starting its own"
    assert caption_texts(broadcaster) == ["EN " + t for t in LINES], \
        "captions must still arrive in the order they were spoken"
    # Serialised, the three would take at least 0.7 s of translation alone.
    assert elapsed < 0.6 + 0.05 + 0.05 + 0.5
    assert "caption timing:" in caplog.text
    assert "waited" in caplog.text and "translated" in caplog.text and "held" in caplog.text
    timing = [r.getMessage() for r in caplog.records if r.getMessage().startswith("caption timing:")]
    assert len(timing) == 3
    assert not any(t in m for m in timing for t in LINES), "the timing line carries no caption text"


async def test_a_failed_caption_does_not_stop_the_ones_after_it(
        clock, broadcaster, state, gemini_only, monkeypatch, caplog):  # noqa: F811
    """Delivery waits for the caption before it to finish, not to succeed."""
    async def fake_gemini(session, api_key, text, **kw):
        return "EN " + text

    real_deliver_rules = lc.apply_caption_rules
    calls = {"n": 0}

    def rules_that_fail_once(text, rules):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("a fault in delivery")
        return real_deliver_rules(text, rules)

    monkeypatch.setattr(lc, "_gemini_translate", fake_gemini)
    monkeypatch.setattr(lc, "apply_caption_rules", rules_that_fail_once)
    with caplog.at_level(logging.ERROR):
        await run_session(clock, broadcaster, state, LINES)
    assert caption_texts(broadcaster) == ["EN " + t for t in LINES[1:]]
    assert "publishing a caption raised RuntimeError" in caplog.text


# ── the hedge ────────────────────────────────────────────────────────────────

@pytest.fixture
def rungs(monkeypatch):
    monkeypatch.setattr(lc, "TRANSLATOR", "gemini")
    calls: list[tuple[str, float]] = []

    async def gemini(session, api_key, text, **kw):
        calls.append(("gemini", time.monotonic()))
        await asyncio.sleep(gemini.delay)
        return gemini.result

    async def mayura(session, api_key, text, **kw):
        calls.append(("mayura", time.monotonic()))
        await asyncio.sleep(mayura.delay)
        return "from mayura"

    gemini.delay, gemini.result = 0.0, "from gemini"
    mayura.delay = 0.0
    monkeypatch.setattr(lc, "_gemini_translate", gemini)
    monkeypatch.setattr(lc, "_mayura_translate", mayura)
    return calls, gemini, mayura


async def translate():
    return await lc.translate_line(FakeHTTP(), "ક", source_lang="gu-IN", target_lang="en-IN",
                                   gemini_key="k", sarvam_key="k")


async def test_a_quick_gemini_never_asks_mayura(rungs, monkeypatch):
    calls, g, _ = rungs
    monkeypatch.setattr(lc, "GEMINI_HEDGE_SEC", 0.2)
    g.delay = 0.02
    assert await translate() == "from gemini"
    assert [c[0] for c in calls] == ["gemini"]


async def test_a_slow_gemini_that_answers_still_wins(rungs, monkeypatch):
    calls, g, m = rungs
    monkeypatch.setattr(lc, "GEMINI_HEDGE_SEC", 0.05)
    g.delay, m.delay = 0.2, 0.01
    assert await translate() == "from gemini", "the briefed answer is used when it comes"
    assert [c[0] for c in calls] == ["gemini", "mayura"]


async def test_a_gemini_that_never_answers_costs_its_timeout_not_timeout_plus_mayura(rungs, monkeypatch):
    calls, g, m = rungs
    monkeypatch.setattr(lc, "GEMINI_HEDGE_SEC", 0.05)
    g.delay, g.result = 0.3, None      # stands in for the 5 s timeout
    m.delay = 0.2
    t0 = time.monotonic()
    assert await translate() == "from mayura"
    took = time.monotonic() - t0
    assert took < 0.3 + 0.2, f"Mayura was asked only after Gemini gave up ({took:.2f}s)"
    mayura_at = [t for name, t in calls if name == "mayura"][0]
    assert mayura_at - t0 == pytest.approx(0.05, abs=0.04)


async def test_with_the_hedge_off_mayura_waits_for_gemini(rungs, monkeypatch):
    calls, g, _ = rungs
    monkeypatch.setattr(lc, "GEMINI_HEDGE_SEC", 0.0)
    g.delay, g.result = 0.1, None
    assert await translate() == "from mayura"
    assert [c[0] for c in calls] == ["gemini", "mayura"]
    assert calls[1][1] - calls[0][1] >= 0.09


# ── backing off while Gemini is overloaded ───────────────────────────────────

def test_three_overloads_in_a_row_skip_gemini_for_the_cool_off_then_try_again(caplog):
    b = lc.GeminiBackoff(3, 30.0)
    with caplog.at_level(logging.WARNING):
        b.overloaded(100.0, "HTTP 503")
        b.overloaded(101.0, "HTTP 503")
        assert not b.skipping(101.5)
        b.overloaded(102.0, "no answer within 5.0s")
    assert b.skipping(102.1) and b.skipping(131.9)
    assert not b.skipping(132.1), "after the cool-off, a line tries Gemini again"
    assert "Sending lines straight to the next translator for 30s" in caplog.text


def test_an_answer_resets_the_count():
    b = lc.GeminiBackoff(3, 30.0)
    b.overloaded(1.0, "x")
    b.overloaded(2.0, "x")
    b.answered()
    b.overloaded(3.0, "x")
    assert not b.skipping(3.1)


def test_zero_never_skips():
    b = lc.GeminiBackoff(0, 30.0)
    for t in range(10):
        b.overloaded(float(t), "x")
    assert not b.skipping(5.0)


async def test_while_skipping_lines_go_straight_to_mayura(rungs, monkeypatch):
    calls, _, _ = rungs
    backoff = lc.GeminiBackoff(1, 30.0)
    backoff.overloaded(time.time(), "HTTP 503")
    monkeypatch.setattr(lc, "GEMINI_BACKOFF", backoff)
    assert await translate() == "from mayura"
    assert [c[0] for c in calls] == ["mayura"]


class _Resp:
    def __init__(self, status, payload=None):
        self.status, self._payload = status, payload or {}

    async def text(self):
        return "{}"

    async def json(self):
        return self._payload

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False


class _Session:
    def __init__(self, status, payload=None):
        self.status, self.payload = status, payload

    def post(self, *a, **kw):
        return _Resp(self.status, self.payload)


@pytest.mark.parametrize("status, counts", [(503, True), (429, True), (500, True), (400, False), (403, False)])
async def test_only_overload_statuses_count_towards_backing_off(monkeypatch, status, counts):
    backoff = lc.GeminiBackoff(1, 30.0)
    monkeypatch.setattr(lc, "GEMINI_BACKOFF", backoff)
    monkeypatch.setattr(lc, "_NO_THINKING_CONFIG", {lc.GEMINI_MODEL})  # no 400 retry dance
    out = await lc._gemini_translate(_Session(status), "k", "ક", source_lang="gu-IN", target_lang="en-IN")
    assert out is None
    assert backoff.skipping(time.time()) is counts


async def test_a_refusal_is_an_answer_not_overload(monkeypatch):
    """A 200 with a blocked candidate says the service is up."""
    backoff = lc.GeminiBackoff(1, 30.0)
    backoff.failures = 5
    monkeypatch.setattr(lc, "GEMINI_BACKOFF", backoff)
    monkeypatch.setattr(lc, "_NO_THINKING_CONFIG", {lc.GEMINI_MODEL})
    blocked = {"candidates": [{"finishReason": "SAFETY"}]}
    out = await lc._gemini_translate(_Session(200, blocked), "k", "ક", source_lang="gu-IN", target_lang="en-IN")
    assert out is None
    assert backoff.failures == 0


# ── the switch: off by default, and off is the old behaviour ─────────────────

def test_the_switch_is_off_unless_turned_on():
    import os
    import subprocess
    import sys
    code = ("import live_captions as lc; "
            "print(lc.KEEP_UP, lc.GEMINI_BACKOFF.after)")
    env = {k: v for k, v in os.environ.items() if k != "TRANSLATE_KEEP_UP"}
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    off = subprocess.run([sys.executable, "-c", code], env=env, cwd=root,
                         capture_output=True, text=True, check=True).stdout.split()
    on = subprocess.run([sys.executable, "-c", code], env={**env, "TRANSLATE_KEEP_UP": "on"},
                        cwd=root, capture_output=True, text=True, check=True).stdout.split()
    assert off == ["False", "0"], "off by default, and the back-off never trips"
    assert on == ["True", "3"]
    import app_config
    assert app_config.SETTING["TRANSLATE_KEEP_UP"].default is False


async def test_off_one_caption_is_translated_and_delivered_at_a_time(
        clock, broadcaster, state, gemini_only, monkeypatch):  # noqa: F811
    monkeypatch.setattr(lc, "KEEP_UP", False)
    started: dict[str, float] = {}
    finished: dict[str, float] = {}
    contexts: dict[str, list] = {}
    delay = {LINES[0]: 0.3, LINES[1]: 0.05, LINES[2]: 0.05}

    async def fake_gemini(session, api_key, text, *, context=None, **kw):
        started[text] = time.monotonic()
        contexts[text] = list(context or [])
        await asyncio.sleep(delay[text])
        finished[text] = time.monotonic()
        return "EN " + text

    monkeypatch.setattr(lc, "_gemini_translate", fake_gemini)
    await run_session(clock, broadcaster, state, LINES)
    assert started[LINES[1]] >= finished[LINES[0]], "off, line 2 waits for line 1"
    assert started[LINES[2]] >= finished[LINES[1]]
    assert caption_texts(broadcaster) == ["EN " + t for t in LINES]
    assert contexts[LINES[1]], "off, every line has the one before it as context"


async def test_off_mayura_is_asked_only_after_gemini_gives_up(rungs, monkeypatch):
    calls, g, _ = rungs
    monkeypatch.setattr(lc, "KEEP_UP", False)
    monkeypatch.setattr(lc, "GEMINI_HEDGE_SEC", 0.02)
    g.delay, g.result = 0.1, None
    assert await translate() == "from mayura"
    assert [c[0] for c in calls] == ["gemini", "mayura"]
    assert calls[1][1] - calls[0][1] >= 0.09


async def test_off_every_line_is_offered_to_gemini_even_after_failures(rungs, monkeypatch):
    calls, _, _ = rungs
    monkeypatch.setattr(lc, "KEEP_UP", False)
    backoff = lc.GeminiBackoff(1, 30.0)
    backoff.overloaded(time.time(), "HTTP 503")
    monkeypatch.setattr(lc, "GEMINI_BACKOFF", backoff)
    assert await translate() == "from gemini"
    assert [c[0] for c in calls] == ["gemini"]
