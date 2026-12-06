"""Nothing a long event feeds grows without a limit.

An engine runs unattended for a whole katha, and a hall PC is never tidied by
hand. Each test here holds one limit that a leak review found missing:

* an overlay report is read up to a size, and only small scalars of its
  `state` are kept (the app's 2 GB upload limit applies to every route);
* a report that is not a JSON object is a 200 that says so, never a 500;
* audio uploads are capped per file, leave nothing behind when cut off, and
  only the newest few are kept;
* under the desktop shell the console (a file the shell never rotates) keeps
  warnings and errors only, once the rotating log file works.
"""

from __future__ import annotations

import logging
import os
import time

import pytest
from aiohttp import FormData, web
from aiohttp.test_utils import TestClient, TestServer

import live_captions


@pytest.fixture
async def client(tmp_path):
    live_captions._overlay_reports.clear()
    app = web.Application(client_max_size=2 * 1024**3)
    app["uploads_dir"] = tmp_path / "uploads"
    app.router.add_post("/api/overlay-report", live_captions.handle_overlay_report)
    app.router.add_get("/api/overlay-status", live_captions.handle_overlay_status)
    app.router.add_post("/api/upload-audio", live_captions.handle_upload_audio)
    c = TestClient(TestServer(app))
    await c.start_server()
    c.uploads = app["uploads_dir"]
    try:
        yield c
    finally:
        await c.close()
        live_captions._overlay_reports.clear()


# ── overlay reports ──────────────────────────────────────────────────────────

async def test_an_oversized_report_is_refused_and_not_kept(client):
    big = b'{"surface": "overlay-x", "onScreen": "' + b"a" * (live_captions.OVERLAY_REPORT_MAX_BYTES + 10) + b'"}'
    r = await client.post("/api/overlay-report", data=big, headers={"Content-Type": "application/json"})
    assert r.status == 200
    assert (await r.json()) == {"ok": False, "reason": "too large"}
    assert "overlay-x" not in live_captions._overlay_reports


async def test_a_report_that_is_not_an_object_is_a_200_not_a_500(client):
    for body in ("[1, 2, 3]", '"text"', "42", "null"):
        r = await client.post("/api/overlay-report", data=body, headers={"Content-Type": "application/json"})
        assert r.status == 200, body
        assert (await r.json())["ok"] is False


async def test_only_small_scalars_of_the_state_are_kept(client):
    state = {f"k{i}": i for i in range(40)}
    state.update({"nested": {"a": [1] * 1000}, "list": list(range(1000)), "s": "x" * 500})
    r = await client.post("/api/overlay-report", json={"surface": "overlay-y", "state": state})
    assert r.status == 200
    kept = live_captions._overlay_reports["overlay-y"]["state"]
    assert len(kept) <= 24
    assert all(isinstance(v, (bool, int, float, str)) or v is None for v in kept.values())
    assert all(len(v) <= 64 for v in kept.values() if isinstance(v, str))


async def test_a_normal_report_still_keeps_what_the_overlay_sends(client):
    state = {"lines": 2, "visible": 2, "budget": 42, "queue": 0, "building": 0, "dropped": 0,
             "panel": "fixed", "opacity": 0.25, "fontSize": 64}
    await client.post("/api/overlay-report", json={"surface": "overlay-z", "state": state,
                                                   "onScreen": "a line", "shown": ["a line"]})
    assert live_captions._overlay_reports["overlay-z"]["state"] == state


# ── audio uploads ────────────────────────────────────────────────────────────

async def _upload(client, data: bytes, name: str):
    form = FormData()
    form.add_field("file", data, filename=name, content_type="audio/wav")
    return await client.post("/api/upload-audio", data=form)


async def test_an_upload_over_the_cap_is_refused_and_leaves_no_file(client, monkeypatch):
    monkeypatch.setattr(live_captions, "UPLOAD_AUDIO_MAX_BYTES", 1000)
    r = await _upload(client, b"\x00" * 5000, "long.wav")
    assert r.status == 413
    assert list(client.uploads.iterdir()) == []


async def test_only_the_newest_uploads_are_kept(client, monkeypatch):
    monkeypatch.setattr(live_captions, "UPLOAD_AUDIO_KEEP", 3)
    client.uploads.mkdir(parents=True, exist_ok=True)
    now = time.time()
    for i in range(5):  # older uploads, oldest first
        p = client.uploads / f"old-{i}.wav"
        p.write_bytes(b"\x00")
        os.utime(p, (now - 100 + i, now - 100 + i))
    r = await _upload(client, b"\x00" * 10, "new.wav")
    assert r.status == 200
    saved = (await r.json())["path"]
    left = sorted(p.name for p in client.uploads.iterdir())
    assert len(left) == 3
    assert os.path.basename(saved) in left
    assert {"old-4.wav", "old-3.wav"} <= set(left)


def test_pruning_never_removes_the_file_just_saved(tmp_path):
    d = tmp_path / "u"
    d.mkdir()
    keep = d / "just-saved.wav"
    keep.write_bytes(b"\x00")
    os.utime(keep, (1, 1))  # oldest by time, but it is the one just uploaded
    for i in range(3):
        (d / f"n{i}.wav").write_bytes(b"\x00")
    live_captions._prune_uploads(d, keep=keep, limit=1)
    assert keep.exists()


# ── the console under the desktop shell ──────────────────────────────────────

def test_the_supervised_console_keeps_warnings_only():
    root = logging.getLogger()
    console = logging.StreamHandler()
    console.setLevel(logging.NOTSET)
    filer = logging.FileHandler(os.devnull)
    root.addHandler(console)
    root.addHandler(filer)
    try:
        live_captions._quiet_console_under_shell()
        assert console.level == logging.WARNING
        assert filer.level == logging.NOTSET  # the rotating file still gets everything
    finally:
        root.removeHandler(console)
        root.removeHandler(filer)
        filer.close()
