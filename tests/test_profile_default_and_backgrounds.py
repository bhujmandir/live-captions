"""The hall default, applying a profile on air, and the background library.

The hall's vMix preset holds `/?overlay=1` with no `profile=` (ADR 0002), so
until now a profile could only reach the hall by someone retyping that URL.
What these hold the server to:

* the hall default is OFF until set, and while off an overlay URL without
  `profile=` is the file byte for byte, exactly as before. Set, that URL gets
  the default inlined; a default that has gone missing falls back to the
  file, never to a blank or to the defaults by surprise;
* applying on air sends the SAVED profile, never anything else, and counts
  only hall-side surfaces that are live;
* a background is a PNG, JPEG or WebP by its bytes, named by its hash, and a
  profile may only name one from the library: never a URL or a path.
"""

from __future__ import annotations

import json

import warnings

import pytest
from aiohttp import FormData, web
from aiohttp.test_utils import TestClient, TestServer

import live_captions
from tests.test_profiles import BUILTINS, INDEX_HTML, dist, inlined, profiles  # noqa: F401

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
JPG = b"\xff\xd8\xff\xe0" + b"\x00" * 64
WEBP = b"RIFF\x24\x00\x00\x00WEBPVP8 " + b"\x00" * 64


class FakeBroadcaster:
    def __init__(self):
        self.sent: list[dict] = []

    async def send(self, msg: dict):
        self.sent.append(msg)


@pytest.fixture
def backgrounds(tmp_path, monkeypatch):
    d = tmp_path / "data" / "backgrounds"
    monkeypatch.setattr(live_captions, "BACKGROUNDS_DIR", d)
    return d


@pytest.fixture
async def client(profiles, dist, backgrounds):  # noqa: F811
    live_captions._overlay_reports.clear()
    app = web.Application()
    with warnings.catch_warnings():
        # The handler reads request.app["broadcaster"], as main() sets it.
        warnings.simplefilter("ignore")
        app["broadcaster"] = FakeBroadcaster()
    r = app.router
    r.add_post("/api/overlay-report", live_captions.handle_overlay_report)
    r.add_get("/api/overlay-status", live_captions.handle_overlay_status)
    r.add_get("/api/profiles", live_captions.handle_profiles_list)
    r.add_get("/api/profiles/{name}", live_captions.handle_profile_get)
    r.add_put("/api/profiles/{name}", live_captions.handle_profile_put)
    r.add_delete("/api/profiles/{name}", live_captions.handle_profile_delete)
    r.add_post("/api/profiles/{name}/apply", live_captions.handle_profile_apply)
    r.add_get("/api/profile-default", live_captions.handle_profile_default_get)
    r.add_put("/api/profile-default", live_captions.handle_profile_default_put)
    r.add_get("/api/backgrounds", live_captions.handle_backgrounds_list)
    r.add_post("/api/backgrounds", live_captions.handle_background_upload)
    r.add_delete("/api/backgrounds/{name}", live_captions.handle_background_delete)
    r.add_get("/backgrounds/{name}", live_captions.handle_background_file)
    live_captions._register_spa_routes(app, dist)
    c = TestClient(TestServer(app))
    await c.start_server()
    c.sent = app["broadcaster"].sent
    try:
        yield c
    finally:
        await c.close()
        live_captions._overlay_reports.clear()


async def upload(client, data: bytes, filename: str = "pic.png"):
    form = FormData()
    form.add_field("file", data, filename=filename, content_type="application/octet-stream")
    return await client.post("/api/backgrounds", data=form)


async def report(client, surface: str, profile):
    await client.post("/api/overlay-report", json={"surface": surface, "profile": profile})


# ── the hall default ─────────────────────────────────────────────────────────

async def test_no_default_until_set_and_the_plain_url_is_the_file(client):
    assert (await (await client.get("/api/profile-default")).json()) == {"name": None}
    assert (await (await client.get("/api/profiles")).json())["default"] is None
    for url in ("/?overlay=1", "/?overlay=1&lines=3", "/"):
        r = await client.get(url)
        assert await r.text() == INDEX_HTML


async def test_a_set_default_is_inlined_into_the_plain_overlay_url_only(client):
    r = await client.put("/api/profile-default", json={"name": "hall"})
    assert r.status == 200
    assert (await (await client.get("/api/profiles")).json())["default"] == "hall"

    r = await client.get("/?overlay=1")
    assert r.headers["Cache-Control"] == "no-store"
    got = inlined(await r.text())
    assert got == {"name": "hall", "found": True, "source": "builtin",
                   "settings": BUILTINS["hall"], "via": "default"}
    # A URL that names a profile still gets the one it names.
    got = inlined(await (await client.get("/?overlay=1&profile=fullscreen")).text())
    assert got["name"] == "fullscreen" and "via" not in got
    # The operator page is never touched.
    assert await (await client.get("/")).text() == INDEX_HTML


async def test_a_default_must_name_a_profile_that_exists(client, profiles):  # noqa: F811
    r = await client.put("/api/profile-default", json={"name": "nope"})
    assert r.status == 404
    r = await client.put("/api/profile-default", json={"name": "Bad Name"})
    assert r.status == 400
    r = await client.put("/api/profile-default", json={})
    assert r.status == 400
    assert not (profiles["dir"] / "_default.json").exists()


async def test_clearing_the_default_puts_the_plain_url_back(client):
    await client.put("/api/profile-default", json={"name": "hall"})
    r = await client.put("/api/profile-default", json={"name": None})
    assert (await r.json()) == {"name": None}
    assert await (await client.get("/?overlay=1")).text() == INDEX_HTML


async def test_the_default_file_is_never_listed_as_a_profile(client):
    await client.put("/api/profile-default", json={"name": "hall"})
    names = [p["name"] for p in (await (await client.get("/api/profiles")).json())["profiles"]]
    assert names == ["fullscreen", "hall"]


async def test_deleting_the_default_clears_it(client):
    await client.put("/api/profiles/stage", json={"settings": {"lines": 3}})
    await client.put("/api/profile-default", json={"name": "stage"})
    body = await (await client.delete("/api/profiles/stage")).json()
    assert body["cleared_default"] is True
    assert (await (await client.get("/api/profile-default")).json()) == {"name": None}
    assert await (await client.get("/?overlay=1")).text() == INDEX_HTML


async def test_reverting_a_modified_default_keeps_it(client):
    await client.put("/api/profiles/hall", json={"settings": {"lines": 4}})
    await client.put("/api/profile-default", json={"name": "hall"})
    body = await (await client.delete("/api/profiles/hall")).json()
    assert body == {"deleted": "hall", "reverted_to_builtin": True, "cleared_default": False}
    assert inlined(await (await client.get("/?overlay=1")).text())["source"] == "builtin"


async def test_a_default_gone_missing_serves_the_file_and_warns_the_desk(client, profiles):  # noqa: F811
    profiles["dir"].mkdir(parents=True, exist_ok=True)
    (profiles["dir"] / "_default.json").write_text(json.dumps({"name": "gone"}))
    assert await (await client.get("/?overlay=1")).text() == INDEX_HTML
    status = await (await client.get("/api/overlay-status")).json()
    assert any("'gone'" in w for w in status["profile_warnings"])


async def test_an_unreadable_default_is_no_default(client, profiles):  # noqa: F811
    profiles["dir"].mkdir(parents=True, exist_ok=True)
    (profiles["dir"] / "_default.json").write_text("{not json")
    assert (await (await client.get("/api/profile-default")).json()) == {"name": None}
    assert await (await client.get("/?overlay=1")).text() == INDEX_HTML


# ── apply on air ─────────────────────────────────────────────────────────────

async def test_apply_sends_the_saved_profile_and_counts_live_overlays(client):
    await client.put("/api/profiles/stage", json={"settings": {"lines": 3, "fontSize": 70}})
    await report(client, "overlay-a", {"name": "stage", "found": True})
    await report(client, "overlay-b", {"name": "hall", "found": True})
    await report(client, "overlay-c", None)
    await report(client, "operator-x", {"name": "stage", "found": True})

    r = await client.post("/api/profiles/stage/apply")
    assert r.status == 200
    assert (await r.json()) == {"name": "stage", "default": False, "surfaces": 1}
    assert client.sent == [{"type": "profile_apply", "name": "stage", "source": "saved",
                            "settings": {"lines": 3, "fontSize": 70}, "default": False}]


async def test_applying_the_default_counts_overlays_on_no_profile_too(client):
    await client.put("/api/profile-default", json={"name": "hall"})
    await report(client, "overlay-a", {"name": "hall", "found": True})
    await report(client, "overlay-c", None)
    body = await (await client.post("/api/profiles/hall/apply")).json()
    assert body == {"name": "hall", "default": True, "surfaces": 2}
    assert client.sent[-1]["default"] is True


async def test_stale_overlays_are_not_counted(client):
    await report(client, "overlay-a", {"name": "hall", "found": True})
    live_captions._overlay_reports["overlay-a"]["at"] -= live_captions.OVERLAY_STALE_AFTER_SEC + 5
    assert (await (await client.post("/api/profiles/hall/apply")).json())["surfaces"] == 0


async def test_applying_a_missing_profile_sends_nothing(client):
    r = await client.post("/api/profiles/nope/apply")
    assert r.status == 404
    assert client.sent == []
    assert (await client.post("/api/profiles/Bad!/apply")).status == 400


# ── backgrounds ──────────────────────────────────────────────────────────────

@pytest.mark.parametrize("data,ext", [(PNG, "png"), (JPG, "jpg"), (WEBP, "webp")])
async def test_an_upload_is_named_by_its_hash_and_served(client, data, ext):
    r = await upload(client, data, filename="../../evil name.exe")
    assert r.status == 200
    entry = await r.json()
    assert live_captions.BACKGROUND_NAME_RE.match(entry["name"])
    assert entry["name"].endswith("." + ext)
    assert entry["url"] == f"/backgrounds/{entry['name']}"
    got = await client.get(entry["url"])
    assert got.status == 200
    assert await got.read() == data
    assert "immutable" in got.headers["Cache-Control"]


async def test_the_same_picture_twice_is_one_file(client, backgrounds):
    a = await (await upload(client, PNG)).json()
    b = await (await upload(client, PNG)).json()
    assert a["name"] == b["name"]
    assert len(list(backgrounds.iterdir())) == 1
    listed = (await (await client.get("/api/backgrounds")).json())["backgrounds"]
    assert [e["name"] for e in listed] == [a["name"]]


async def test_anything_but_a_picture_is_refused(client, backgrounds):
    r = await upload(client, b"<svg xmlns='http://www.w3.org/2000/svg'/>", "x.png")
    assert r.status == 415
    assert not backgrounds.exists() or not any(backgrounds.iterdir())


async def test_an_oversized_picture_is_refused(client, monkeypatch):
    monkeypatch.setattr(live_captions, "BACKGROUND_MAX_BYTES", 32)
    assert (await upload(client, PNG)).status == 413


async def test_only_library_names_are_served(client):
    for url in ("/backgrounds/..%2F..%2Fsecrets.json", "/backgrounds/notahash.png",
                "/backgrounds/0123456789abcdef.svg"):
        assert (await client.get(url)).status == 404


async def test_a_profile_may_name_a_library_picture_and_nothing_else(client):
    name = (await (await upload(client, PNG)).json())["name"]
    ok = await client.put("/api/profiles/stage",
                          json={"settings": {"bgImage": name, "bgImageFit": "contain"}})
    assert ok.status == 200
    assert (await client.put("/api/profiles/stage", json={"settings": {"bgImage": ""}})).status == 200
    for bad in ("http://example.com/a.png", "../secrets.json", "/backgrounds/x.png", 5):
        r = await client.put("/api/profiles/stage", json={"settings": {"bgImage": bad}})
        assert r.status == 400, bad
        assert "bgImage" in (await r.json())["error"]
    r = await client.put("/api/profiles/stage", json={"settings": {"bgImageFit": "stretch"}})
    assert r.status == 400


async def test_a_picture_in_use_cannot_be_deleted(client, backgrounds):
    name = (await (await upload(client, PNG)).json())["name"]
    await client.put("/api/profiles/stage", json={"settings": {"bgImage": name}})
    r = await client.delete(f"/api/backgrounds/{name}")
    assert r.status == 409
    assert (await r.json())["profiles"] == ["stage"]
    await client.put("/api/profiles/stage", json={"settings": {"bgImage": ""}})
    assert (await client.delete(f"/api/backgrounds/{name}")).status == 200
    assert not (backgrounds / name).exists()
    assert (await client.delete(f"/api/backgrounds/{name}")).status == 404
    assert (await client.delete("/api/backgrounds/nope.png")).status == 400
