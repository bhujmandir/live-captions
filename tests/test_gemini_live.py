"""`GeminiLiveClient` — the speech link over the Gemini Live API.

Driven against a fake Live API server on 127.0.0.1, built from plain
`aiohttp.web`: no network, no API key, no audio device. The fake speaks the
protocol as the Live API docs describe it (setup → setupComplete, realtimeInput
audio, serverContent transcription pieces, goAway, a close frame carrying the
reason for a refusal). What it CANNOT tell us is how the real service paces or
punctuates its pieces, whether this model sends turnComplete at all, or how it
behaves across a real goAway — see the report that came with this file.

Every timing knob is shrunk per test so the suite runs in seconds of wall
clock. The client keeps its timers on the event loop's clock, so the virtual
clock used by the supervisor tests does not reach it.
"""

from __future__ import annotations

import asyncio
import base64
import json

import numpy as np
import pytest
import websockets.exceptions as wse
from aiohttp import WSMsgType, web
from aiohttp.test_utils import TestServer

import live_captions
from live_captions import GeminiLiveClient, GeminiLiveSetupError

from .fakes import FakeBroadcaster, scripted_audio, speech

MODEL = "gemini-3.5-live-translate-preview"
KEY = "test-key-not-real"
CONNECT_KWARGS = dict(model="saaras:v3", sample_rate=16000, input_audio_codec="pcm_s16le",
                      high_vad_sensitivity=True, vad_signals=True, mode="translate",
                      language_code="gu-IN", target_language_code="en-IN")
GLOSSARY = {"કથા": "katha", "ભગવાન": "Bhagvan"}
BRIEF = "A Gujarati katha at the mandir."
WAIT = 5.0     # real-clock ceiling on any wait in this file


# ── the fake Live API ─────────────────────────────────────────────────────

class FakeLiveConn:
    """One client connection as the fake server sees it."""

    def __init__(self, ws: web.WebSocketResponse, request: web.Request):
        self.ws = ws
        self.request = request
        self.setup: dict | None = None
        self.messages: list[dict] = []      # everything after the setup
        self.closed_by_client = asyncio.Event()
        self.release_setup = asyncio.Event()

    # what the client sent
    @property
    def audio_messages(self) -> list[dict]:
        return [m["realtimeInput"]["audio"] for m in self.messages
                if "audio" in m.get("realtimeInput", {})]

    @property
    def audio_bytes(self) -> bytes:
        return b"".join(base64.b64decode(a["data"]) for a in self.audio_messages)

    @property
    def stream_ended(self) -> bool:
        return any(m.get("realtimeInput", {}).get("audioStreamEnd") for m in self.messages)

    # what the server sends
    async def send(self, msg: dict) -> None:
        await self.ws.send_str(json.dumps(msg))

    async def heard(self, text: str) -> None:
        await self.send({"serverContent": {"inputTranscription": {"text": text}}})

    async def said(self, text: str) -> None:
        await self.send({"serverContent": {"outputTranscription": {"text": text}}})

    async def turn_complete(self) -> None:
        await self.send({"serverContent": {"turnComplete": True}})

    async def go_away(self, time_left: str = "30s") -> None:
        await self.send({"goAway": {"timeLeft": time_left}})

    async def close(self, code: int, reason: str) -> None:
        await self.ws.close(code=code, message=reason.encode())

    def abort(self) -> None:
        """Vanish without a close frame, the way a network fault does."""
        self.request.transport.close()


class FakeLiveServer:
    """Scriptable stand-in for the BidiGenerateContent endpoint.

    `setup_reply(conn, n)` decides how connection `n` (1-based) answers its
    setup: return "ok" to send setupComplete, "hold" to wait for
    `conn.release_setup`, or a (code, reason) tuple to refuse with a close.
    """

    def __init__(self):
        self.conns: list[FakeLiveConn] = []
        self.setup_reply = lambda conn, n: "ok"
        self._server: TestServer | None = None

    @property
    def url(self) -> str:
        return f"ws://127.0.0.1:{self._server.port}/ws"

    async def _handler(self, request: web.Request):
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        conn = FakeLiveConn(ws, request)
        self.conns.append(conn)
        first = await ws.receive()
        if first.type != WSMsgType.TEXT:
            return ws
        conn.setup = json.loads(first.data)
        reply = self.setup_reply(conn, len(self.conns))
        if reply == "hold":
            await conn.release_setup.wait()
            reply = "ok"
        if reply == "never":
            await asyncio.sleep(3600)
        if isinstance(reply, tuple):
            await ws.close(code=reply[0], message=reply[1].encode())
            return ws
        await ws.send_str(json.dumps({"setupComplete": {}}))
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                conn.messages.append(json.loads(msg.data))
        conn.closed_by_client.set()
        return ws

    async def __aenter__(self):
        app = web.Application()
        app.router.add_get("/ws", self._handler)
        self._server = TestServer(app, host="127.0.0.1", port=0)
        await self._server.start_server()
        return self

    async def __aexit__(self, *exc):
        await self._server.close()


# ── helpers ───────────────────────────────────────────────────────────────

async def until(cond, what: str = "condition", timeout: float = WAIT) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while not cond():
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError(f"timed out waiting for {what}")
        await asyncio.sleep(0.005)


class Consumer:
    """Iterates a session in the background, as `_sarvam_session` does."""

    def __init__(self, session):
        self.session = session
        self.messages: list[dict] = []
        self.ended_with: BaseException | str | None = None
        self.task = asyncio.create_task(self._run())

    async def _run(self):
        try:
            async for msg in self.session:
                self.messages.append(msg)
            self.ended_with = "StopAsyncIteration"
        except BaseException as e:   # noqa: BLE001 - recorded for the assertion
            self.ended_with = e

    @property
    def finals(self) -> list[str]:
        return [m["data"]["transcript"] for m in self.messages if m["type"] == "data"]

    @property
    def signals(self) -> list[str]:
        return [m["data"]["signal_type"] for m in self.messages if m["type"] == "events"]

    async def wait_finals(self, n: int):
        await until(lambda: len(self.finals) >= n, f"{n} final(s), have {self.finals}")
        return self.finals


def pcm(seconds: float = 0.5, start: int = 0) -> bytes:
    """Distinct, ramping samples, so a lost or reordered chunk is visible."""
    n = int(16000 * seconds)
    return (np.arange(start, start + n) % 30000).astype(np.int16).tobytes()


async def send(session, audio: bytes) -> None:
    await session.transcribe(audio=base64.b64encode(audio).decode(),
                             encoding="audio/wav", sample_rate=16000)


@pytest.fixture
def knobs(monkeypatch):
    """Shrink every timer so the tests take wall-clock milliseconds."""
    for name, value in [
        ("_GEMINI_LIVE_IDLE_CUT_SEC", 0.15),
        ("_GEMINI_LIVE_ROTATE_SEC", 0.0),
        ("_GEMINI_LIVE_ROTATE_GRACE_SEC", 0.5),
        ("_GEMINI_LIVE_GOAWAY_MARGIN_SEC", 0.0),
        ("_GEMINI_LIVE_DRAIN_SEC", 0.4),
        ("_GEMINI_LIVE_SETUP_TIMEOUT_SEC", 2.0),
        ("_GEMINI_LIVE_FLUSH_MIN_SEC", 0.0),
        ("_GEMINI_LIVE_FLUSH_MAX_SEC", 1.0),
        ("_GEMINI_LIVE_ROTATE_RETRY_SEC", 60.0),
        ("_GEMINI_LIVE_COMPRESSION", True),
        ("_GEMINI_LIVE_ECHO_TARGET", True),
    ]:
        monkeypatch.setattr(live_captions, name, value)
    monkeypatch.setattr(live_captions, "_GEMINI_LIVE_NO_COMPRESSION", set())


@pytest.fixture
async def server():
    async with FakeLiveServer() as s:
        yield s


def client(server, mode="transcribe", **kw) -> GeminiLiveClient:
    kw.setdefault("brief", BRIEF)
    kw.setdefault("glossary", GLOSSARY)
    return GeminiLiveClient(KEY, model=MODEL, mode=mode, url=server.url, **kw)


# ── setup ─────────────────────────────────────────────────────────────────

async def test_setup_asks_for_translation_both_transcripts_and_the_glossary(knobs, server):
    server.setup_reply = lambda conn, n: "hold"
    cm = client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS)
    entering = asyncio.create_task(cm.__aenter__())
    await until(lambda: server.conns and server.conns[0].setup, "the setup message")

    # Not returned until the server has said setupComplete.
    await asyncio.sleep(0.1)
    assert not entering.done()
    server.conns[0].release_setup.set()
    session = await asyncio.wait_for(entering, WAIT)

    conn = server.conns[0]
    setup = conn.setup["setup"]
    assert setup["model"] == f"models/{MODEL}"
    assert setup["generationConfig"]["responseModalities"] == ["AUDIO"]
    assert setup["generationConfig"]["translationConfig"]["targetLanguageCode"] == "en"
    assert setup["inputAudioTranscription"] == {}
    assert setup["outputAudioTranscription"] == {}
    assert setup["contextWindowCompression"] == {"slidingWindow": {}}
    instruction = setup["systemInstruction"]["parts"][0]["text"]
    assert BRIEF in instruction
    for term, rendering in GLOSSARY.items():
        assert f"{term} = {rendering}" in instruction
    assert "Gujarati" in instruction and "English" in instruction

    # The key travels in a header, never in the URL where a log could show it.
    assert conn.request.headers["x-goog-api-key"] == KEY
    assert KEY not in str(conn.request.url)
    await cm.__aexit__(None, None, None)
    assert session  # used


async def test_the_glossary_is_read_at_connect_time_not_construction(knobs, server, monkeypatch):
    calls = []

    def fake_load():
        calls.append(1)
        return "Edited brief.", {"સંત": "sant"}

    monkeypatch.setattr(live_captions, "load_glossary", fake_load)
    c = GeminiLiveClient(KEY, model=MODEL, url=server.url)
    assert calls == []
    async with c.speech_to_text_streaming.connect(**CONNECT_KWARGS):
        pass
    assert calls == [1]
    text = server.conns[0].setup["setup"]["systemInstruction"]["parts"][0]["text"]
    assert "Edited brief." in text and "સંત = sant" in text


async def test_a_refused_setup_names_the_servers_reason(knobs, server):
    server.setup_reply = lambda conn, n: (1008, "API key not valid. Please pass a valid API key.")
    with pytest.raises(GeminiLiveSetupError, match="API key not valid"):
        async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS):
            pass


async def test_no_setup_complete_is_a_timeout_that_says_so(knobs, server, monkeypatch):
    monkeypatch.setattr(live_captions, "_GEMINI_LIVE_SETUP_TIMEOUT_SEC", 0.3)
    server.setup_reply = lambda conn, n: "never"
    with pytest.raises(GeminiLiveSetupError, match="setupComplete"):
        async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS):
            pass


async def test_a_refused_handshake_names_the_http_status(knobs):
    async def forbidden(request):
        return web.Response(status=403, text="nope")
    app = web.Application()
    app.router.add_get("/ws", forbidden)
    srv = TestServer(app, host="127.0.0.1", port=0)
    await srv.start_server()
    try:
        c = GeminiLiveClient(KEY, model=MODEL, url=f"ws://127.0.0.1:{srv.port}/ws")
        with pytest.raises(GeminiLiveSetupError, match="403") as info:
            async with c.speech_to_text_streaming.connect(**CONNECT_KWARGS):
                pass
        assert KEY not in str(info.value)
    finally:
        await srv.close()


async def test_a_model_that_refuses_compression_is_retried_without_it(knobs, server):
    def reply(conn, n):
        if "contextWindowCompression" in conn.setup["setup"]:
            return (1007, "Invalid JSON payload: unknown field contextWindowCompression")
        return "ok"
    server.setup_reply = reply
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS):
        pass
    assert len(server.conns) == 2
    assert "contextWindowCompression" not in server.conns[1].setup["setup"]
    # Remembered: the next session does not ask again.
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS):
        pass
    assert len(server.conns) == 3


# ── audio ─────────────────────────────────────────────────────────────────

async def test_audio_goes_out_as_100ms_pcm_chunks_with_nothing_lost(knobs, server):
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS) as session:
        frames = [pcm(0.5, start=0), pcm(0.5, start=8000)]
        for f in frames:
            await send(session, f)
        conn = server.conns[0]
        await until(lambda: len(conn.audio_messages) >= 10, "ten audio chunks")
    assert {a["mimeType"] for a in conn.audio_messages} == {"audio/pcm;rate=16000"}
    # 500 ms frames, split into 100 ms (3200-byte) chunks.
    assert [len(base64.b64decode(a["data"])) for a in conn.audio_messages] == [3200] * 10
    assert conn.audio_bytes == b"".join(frames)


async def test_a_wav_header_is_not_sent_as_audio(knobs, server):
    import io
    import wave
    raw = pcm(0.1)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(raw)
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS) as session:
        await send(session, buf.getvalue())
        await until(lambda: server.conns[0].audio_messages, "audio")
    assert server.conns[0].audio_bytes == raw


# ── pieces into finals ────────────────────────────────────────────────────

async def test_pieces_are_joined_raw_and_cut_after_an_idle_gap(knobs, server):
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS) as session:
        reader = Consumer(session)
        conn = server.conns[0]
        await send(session, pcm(0.5))
        # A word split across pieces, and the next piece's own leading space.
        for piece in ["નમ", "સ્તે", " બધા", " ભક્તો"]:
            await conn.heard(piece)
        await conn.said("Greetings to all devotees")     # the other side: not a final
        assert await reader.wait_finals(1) == ["નમસ્તે બધા ભક્તો"]
        final = next(m for m in reader.messages if m["type"] == "data")
        assert final["data"]["metrics"]["audio_duration"] == 0.5
        assert reader.signals == ["START_SPEECH", "END_SPEECH"]
        assert [m["type"] for m in reader.messages] == ["events", "data", "events"]


async def test_terminal_punctuation_cuts_without_waiting(knobs, server, monkeypatch):
    monkeypatch.setattr(live_captions, "_GEMINI_LIVE_IDLE_CUT_SEC", 30.0)
    async with client(server, mode="translate").speech_to_text_streaming.connect(
            **CONNECT_KWARGS) as session:
        reader = Consumer(session)
        conn = server.conns[0]
        await conn.said("This is the kat")
        await conn.said("ha. And then")
        # Cut at the stop; the rest waits for its own ending.
        assert await reader.wait_finals(1) == ["This is the katha."]
        await conn.said(" the swami spoke। ")
        assert await reader.wait_finals(2) == ["This is the katha.", "And then the swami spoke।"]
        # A decimal point is not a sentence end.
        await conn.said("It costs 3.5")
        await asyncio.sleep(0.1)
        assert len(reader.finals) == 2
        await conn.said(" rupees!")
        assert (await reader.wait_finals(3))[-1] == "It costs 3.5 rupees!"


async def test_turn_complete_cuts_and_empty_text_never_becomes_a_final(knobs, server, monkeypatch):
    monkeypatch.setattr(live_captions, "_GEMINI_LIVE_IDLE_CUT_SEC", 30.0)
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS) as session:
        reader = Consumer(session)
        conn = server.conns[0]
        await conn.heard("  ")
        await conn.heard("")
        await conn.turn_complete()
        await conn.heard("ભગવાન")
        await conn.turn_complete()
        assert await reader.wait_finals(1) == ["ભગવાન"]
        await conn.turn_complete()
        await asyncio.sleep(0.1)
    assert reader.finals == ["ભગવાન"]
    assert all(m["data"]["transcript"].strip() for m in reader.messages if m["type"] == "data")


async def test_whitespace_alone_is_dropped_by_the_idle_cut(knobs, server):
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS) as session:
        reader = Consumer(session)
        await server.conns[0].heard("   ")
        await asyncio.sleep(0.4)
    assert reader.finals == []
    assert reader.signals == []


async def test_translate_mode_captions_the_output_transcript(knobs, server):
    async with client(server, mode="translate").speech_to_text_streaming.connect(
            **CONNECT_KWARGS) as session:
        reader = Consumer(session)
        conn = server.conns[0]
        await conn.heard("ભગવાન સર્વત્ર છે")
        await conn.said("Bhagvan is everywhere")
        assert await reader.wait_finals(1) == ["Bhagvan is everywhere"]


# ── flush and close ───────────────────────────────────────────────────────

async def test_flush_hands_over_the_tail_then_ends_cleanly(knobs, server):
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS) as session:
        reader = Consumer(session)
        conn = server.conns[0]
        await conn.heard("છેલ્લા શબ્દો")
        await until(lambda: reader.signals, "speech start")
        await session.flush()
        await until(lambda: conn.stream_ended, "audioStreamEnd")
        # A trailing piece the service sends after being told the audio ended.
        await conn.heard("અને અંત")
        await asyncio.wait_for(reader.task, WAIT)
    assert reader.finals == ["છેલ્લા શબ્દો", "અને અંત"]
    assert reader.ended_with == "StopAsyncIteration"


async def test_a_forced_flush_cuts_but_keeps_the_session(knobs, server, monkeypatch):
    monkeypatch.setattr(live_captions, "_GEMINI_LIVE_IDLE_CUT_SEC", 30.0)
    kwargs = dict(CONNECT_KWARGS, flush_signal=True)
    async with client(server).speech_to_text_streaming.connect(**kwargs) as session:
        reader = Consumer(session)
        conn = server.conns[0]
        await conn.heard("અડધું વાક્ય")
        await until(lambda: reader.signals, "speech start")
        await session.flush()
        assert await reader.wait_finals(1) == ["અડધું વાક્ય"]
        await asyncio.sleep(0.1)
        assert not reader.task.done()
        assert not conn.stream_ended
        await send(session, pcm(0.1))
        await until(lambda: conn.audio_messages, "audio after the forced flush")


async def test_close_ends_iteration_cleanly(knobs, server):
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS) as session:
        reader = Consumer(session)
        await session.close()
        await asyncio.wait_for(reader.task, WAIT)
        assert reader.ended_with == "StopAsyncIteration"
        await until(lambda: server.conns[0].closed_by_client.is_set(), "socket closed")


# ── a dropped link ────────────────────────────────────────────────────────

@pytest.mark.parametrize("how", ["close frame 1011", "no close frame"])
async def test_a_dropped_link_raises_connection_closed_from_both_sides(knobs, server, how):
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS) as session:
        reader = Consumer(session)
        conn = server.conns[0]
        await conn.heard("કહેલું")
        await until(lambda: reader.signals, "speech start")
        if how == "no close frame":
            conn.abort()
        else:
            await conn.close(1011, "Internal error encountered.")
        await asyncio.wait_for(reader.task, WAIT)
        # What had been heard is handed over before the error.
        assert reader.finals == ["કહેલું"]
        assert isinstance(reader.ended_with, wse.ConnectionClosedError)
        with pytest.raises(wse.ConnectionClosedError):
            await send(session, pcm(0.1))


# ── rotation ──────────────────────────────────────────────────────────────

async def test_go_away_rotates_without_the_consumer_noticing(knobs, server):
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS) as session:
        reader = Consumer(session)
        old = server.conns[0]
        await send(session, pcm(0.5, start=0))
        await old.heard("પહેલો ભાગ")
        await old.go_away("10s")
        await until(lambda: len(server.conns) == 2 and server.conns[1].setup, "a replacement")
        new = server.conns[1]
        # The switch waits for a quiet moment: the idle cut hands over the
        # old connection's words first.
        assert await reader.wait_finals(1) == ["પહેલો ભાગ"]
        await until(lambda: old.stream_ended, "audioStreamEnd on the old socket")

        await send(session, pcm(0.5, start=8000))
        await until(lambda: new.audio_messages, "audio on the new socket")
        assert len(old.audio_messages) == 5            # nothing after the switch
        assert new.audio_bytes == pcm(0.5, start=8000)

        # The old socket's trailing words still arrive while it drains...
        await old.heard("પાછળનો શબ્દ.")
        assert (await reader.wait_finals(2))[-1] == "પાછળનો શબ્દ."
        # ...and then it is closed, which the consumer never sees.
        await asyncio.wait_for(old.closed_by_client.wait(), WAIT)
        await new.heard("બીજો ભાગ.")
        assert await reader.wait_finals(3) == ["પહેલો ભાગ", "પાછળનો શબ્દ.", "બીજો ભાગ."]
        assert not reader.task.done()
        assert reader.ended_with is None
    assert reader.ended_with == "StopAsyncIteration"


async def test_go_away_mid_sentence_switches_at_the_deadline_without_losing_words(
        knobs, server, monkeypatch):
    monkeypatch.setattr(live_captions, "_GEMINI_LIVE_IDLE_CUT_SEC", 30.0)
    async with client(server, mode="translate").speech_to_text_streaming.connect(
            **CONNECT_KWARGS) as session:
        reader = Consumer(session)
        old = server.conns[0]
        await old.said("the swami was saying")
        await old.go_away("0.3s")
        await until(lambda: old.stream_ended, "the switch")
        new = server.conns[1]
        assert reader.finals == ["the swami was saying"]
        await new.said(" that Bhagvan is near.")
        assert await reader.wait_finals(2) == ["the swami was saying", "that Bhagvan is near."]
        assert not reader.task.done()


async def test_old_trailing_words_are_handed_over_before_the_new_connections(
        knobs, server, monkeypatch):
    monkeypatch.setattr(live_captions, "_GEMINI_LIVE_IDLE_CUT_SEC", 30.0)
    monkeypatch.setattr(live_captions, "_GEMINI_LIVE_DRAIN_SEC", 5.0)
    async with client(server, mode="translate").speech_to_text_streaming.connect(
            **CONNECT_KWARGS) as session:
        reader = Consumer(session)
        old = server.conns[0]
        await old.go_away("0s")
        await until(lambda: old.stream_ended, "the switch")
        new = server.conns[1]
        await old.said("old tail")
        await asyncio.sleep(0.05)
        await new.said("New sentence.")
        assert await reader.wait_finals(2) == ["old tail", "New sentence."]


async def test_proactive_rotation_by_age(knobs, server, monkeypatch):
    monkeypatch.setattr(live_captions, "_GEMINI_LIVE_ROTATE_SEC", 0.3)
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS) as session:
        reader = Consumer(session)
        await until(lambda: len(server.conns) >= 2 and server.conns[0].stream_ended,
                    "a rotation by age")
        await send(session, pcm(0.1))
        await until(lambda: server.conns[1].audio_messages, "audio on the new socket")
        assert not reader.task.done()


async def test_the_old_socket_dying_before_the_replacement_is_ready_holds_the_audio(
        knobs, server):
    server.setup_reply = lambda conn, n: "hold" if n == 2 else "ok"
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS) as session:
        reader = Consumer(session)
        old = server.conns[0]
        await old.go_away("5s")
        await until(lambda: len(server.conns) == 2 and server.conns[1].setup, "a replacement")
        await old.close(1001, "going away")
        await until(lambda: old.closed_by_client.is_set(), "the old socket gone")
        await asyncio.sleep(0.05)
        held = pcm(0.5, start=123)
        await send(session, held)                     # nowhere to go yet: held
        server.conns[1].release_setup.set()
        await asyncio.sleep(0.1)
        await send(session, pcm(0.1, start=999))
        await until(lambda: len(server.conns[1].audio_messages) >= 6, "held + new audio")
        assert server.conns[1].audio_bytes == held + pcm(0.1, start=999)
        assert not reader.task.done()


async def test_no_replacement_keeps_the_old_socket_until_it_dies(knobs, server):
    server.setup_reply = lambda conn, n: (1011, "overloaded") if n == 2 else "ok"
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS) as session:
        reader = Consumer(session)
        old = server.conns[0]
        await old.go_away("5s")
        await until(lambda: len(server.conns) == 2, "a replacement attempt")
        await asyncio.sleep(0.2)
        # Still carrying audio and transcripts.
        await send(session, pcm(0.1))
        await until(lambda: old.audio_messages, "audio on the old socket")
        await old.heard("હજી ચાલુ.")
        assert await reader.wait_finals(1) == ["હજી ચાલુ."]
        # Then it dies, and only now does the supervisor hear about it.
        await old.close(1011, "deadline exceeded")
        await asyncio.wait_for(reader.task, WAIT)
        assert isinstance(reader.ended_with, wse.ConnectionClosedError)


async def test_a_replacement_that_hangs_up_after_setup_is_not_retried_at_once(
        knobs, server, monkeypatch):
    """A service that accepts the setup and then closes (a session or quota
    limit) must not be asked again in a tight loop — the retry spacing applies
    exactly as it does to a setup that fails outright."""
    monkeypatch.setattr(live_captions, "_GEMINI_LIVE_ROTATE_SEC", 0.1)
    monkeypatch.setattr(live_captions, "_GEMINI_LIVE_ROTATE_GRACE_SEC", 60.0)
    monkeypatch.setattr(live_captions, "_GEMINI_LIVE_IDLE_CUT_SEC", 30.0)

    def reply(conn, n):
        if n >= 2:
            asyncio.get_running_loop().call_later(
                0.05, lambda: asyncio.ensure_future(conn.close(1011, "quota")))
        return "ok"
    server.setup_reply = reply
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS) as session:
        reader = Consumer(session)
        # Mid-sentence, so the replacement is never switched to before it dies.
        await server.conns[0].heard("વાક્ય ચાલુ છે")
        await until(lambda: len(server.conns) >= 2, "a replacement attempt")
        await asyncio.sleep(0.6)
        assert len(server.conns) == 2, f"{len(server.conns)} connections in 0.6s"
        assert not reader.task.done()


async def test_flush_waits_for_a_tail_that_starts_late(knobs, server, monkeypatch):
    """The model's answer to the last audio can begin after more than the idle
    window. Ending on the idle window alone swallowed it."""
    monkeypatch.setattr(live_captions, "_GEMINI_LIVE_FLUSH_MIN_SEC", 0.8)
    monkeypatch.setattr(live_captions, "_GEMINI_LIVE_FLUSH_MAX_SEC", 2.0)
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS) as session:
        reader = Consumer(session)
        conn = server.conns[0]
        await session.flush()
        await until(lambda: conn.stream_ended, "audioStreamEnd")
        await asyncio.sleep(0.3)            # longer than the 0.15s idle window
        # A non-transcript message wakes the session, as a real stream's
        # usage reports do. The unfixed code took that wake-up as its cue to
        # end, the model's answer still on its way.
        await conn.send({"usageMetadata": {"totalTokenCount": 1}})
        await asyncio.sleep(0.1)
        assert not reader.task.done()
        await conn.heard("છેલ્લું વાક્ય")
        await asyncio.wait_for(reader.task, WAIT)
    assert reader.finals == ["છેલ્લું વાક્ય"]
    assert reader.ended_with == "StopAsyncIteration"


async def test_a_punctuation_only_piece_never_becomes_a_final(knobs, server):
    async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS) as session:
        reader = Consumer(session)
        conn = server.conns[0]
        await conn.heard("પહેલું.")
        await reader.wait_finals(1)
        await conn.heard(" ।")
        await asyncio.sleep(0.3)            # past the idle cut
        await conn.heard(" બીજું વાક્ય.")
        assert await reader.wait_finals(2) == ["પહેલું.", "બીજું વાક્ય."]


async def test_compression_is_not_blamed_when_the_retry_fails_too(knobs, server):
    server.setup_reply = lambda conn, n: (1007, "invalid translationConfig")
    with pytest.raises(live_captions.GeminiLiveSetupError):
        async with client(server).speech_to_text_streaming.connect(**CONNECT_KWARGS):
            pass
    assert len(server.conns) == 2                       # it did retry once
    assert MODEL not in live_captions._GEMINI_LIVE_NO_COMPRESSION


# ── end to end, through the real supervisor ───────────────────────────────

async def test_sarvam_loop_captions_through_gemini_live(knobs, server, clock, monkeypatch):
    """Audio in through `sarvam_loop`, a caption out on the bus.

    Translate mode, so the English comes from the Live model itself and the
    pipeline's gu-IN → en-IN direction needs no text-translation step — no
    SARVAM_API_KEY is needed for that path, even before the integration change
    that stops `_sarvam_session` disabling translation without one. The
    translator is stubbed anyway, so nothing here can reach a network.
    """
    async def no_network(*a, **kw):
        raise AssertionError("the text translator was called")
    monkeypatch.setattr(live_captions, "translate_line", no_network)

    answered = False

    async def answer_when_audio_arrives():
        nonlocal answered
        await until(lambda: server.conns and server.conns[0].audio_messages, "audio")
        conn = server.conns[0]
        for piece in ["Welcome", " back to", " today's", " katha, every", "one."]:
            await conn.said(piece)
        answered = True

    broadcaster = FakeBroadcaster()
    answering = asyncio.create_task(answer_when_audio_arrives())
    c = client(server, mode="translate")
    await asyncio.wait_for(
        live_captions.sarvam_loop(
            scripted_audio([speech(), speech(), speech()], clock, broadcaster),
            broadcaster, False, asyncio.Event(), {"source": "gu-IN", "target": "en-IN"},
            sarvam_cfg={"model": "saaras:v3"}, client=c),
        timeout=WAIT * 2)
    await answering
    assert answered
    finals = broadcaster.of_type("final")
    assert [f["text"] for f in finals] == ["Welcome back to today's katha, everyone."]
    assert server.conns[0].stream_ended         # the sender's flush reached the service
    assert len(server.conns) == 1
