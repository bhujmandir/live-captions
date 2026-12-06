"""Caption profiles: `/?overlay=1&profile=hall` instead of a long overlay URL.

The overlay URL lives in a vMix preset on the mandir PC (docs/adr/0002), so
changing a setting in it costs a person at that PC re-saving the preset. A
profile moves the settings here, to a file the operator page can rewrite.

What these hold the server to:

* the API: list, get, save, delete — built-ins merged with saved profiles,
  a saved one of a built-in's name winning as "modified", and every bad key
  refused BY NAME, because "invalid profile" tells the operator nothing;
* the page: the profile is inlined into the served index.html so the overlay
  has it at first paint, and nothing in a profile can break out of the
  script tag it is inlined into;
* the hall: an unknown or malformed profile is never a blank or an error on
  the hall screen. The page is served with `found: false` (the overlay
  renders its defaults) and the desk is told on /api/overlay-status.

Everything runs over the real routes on a real aiohttp test server, with the
profile directory and the built-in file pointed at tmp_path. No network.
"""

from __future__ import annotations

import json
import re

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

import live_captions


BUILTINS = {
    "hall": {"lines": 2, "fontSize": 64, "fontWeight": 600, "textBgOpacity": 0.25,
             "panelFixed": True, "aiLabel": True, "blockEnabled": False},
    "fullscreen": {"lines": 8, "areaX": 80, "areaY": 60, "areaW": 1760,
                   "areaH": 940, "fontSize": 72},
}

FULL = {
    "lines": 3, "areaX": 320, "areaY": 780, "areaW": 1280, "areaH": 240,
    "blockEnabled": True, "blockX": 1500, "blockY": 900, "blockW": 300,
    "blockH": 120, "fontSize": 56, "fontWeight": 500, "fontFamily": "Inter",
    "bg": "transparent", "overlayFitWidth": False, "textBgOpacity": 0.4,
    "panelFixed": True, "aiLabel": False, "lineMinDwellSec": 1.5,
    "captionMaxDwellSec": 12,
}

INDEX_HTML = ("<!doctype html>\n<html lang=\"en\">\n  <head>\n"
              "    <meta charset=\"UTF-8\" />\n"
              "    <script type=\"module\" src=\"/assets/index.js\"></script>\n"
              "  </head>\n  <body><div id=\"root\"></div></body>\n</html>\n")


@pytest.fixture
def profiles(tmp_path, monkeypatch):
    """The built-in file and the saved-profile directory, under tmp_path."""
    builtin = tmp_path / "profiles.builtin.json"
    builtin.write_text(json.dumps(BUILTINS))
    pdir = tmp_path / "data" / "profiles"
    monkeypatch.setattr(live_captions, "PROFILES_BUILTIN_PATH", builtin)
    monkeypatch.setattr(live_captions, "PROFILES_DIR", pdir)
    monkeypatch.setattr(live_captions, "_builtin_profiles_cache", None)
    return {"builtin": builtin, "dir": pdir}


@pytest.fixture
def dist(tmp_path):
    d = tmp_path / "dist"
    (d / "assets").mkdir(parents=True)
    (d / "index.html").write_text(INDEX_HTML)
    (d / "assets" / "index.js").write_text("console.log(1)")
    return d


@pytest.fixture
async def client(profiles, dist):
    """The profile routes and the real SPA routes, in main()'s order."""
    live_captions._overlay_reports.clear()
    app = web.Application()
    app.router.add_post("/api/overlay-report", live_captions.handle_overlay_report)
    app.router.add_get("/api/overlay-status", live_captions.handle_overlay_status)
    app.router.add_get("/api/profiles", live_captions.handle_profiles_list)
    app.router.add_get("/api/profiles/{name}", live_captions.handle_profile_get)
    app.router.add_put("/api/profiles/{name}", live_captions.handle_profile_put)
    app.router.add_delete("/api/profiles/{name}", live_captions.handle_profile_delete)
    live_captions._register_spa_routes(app, dist)
    c = TestClient(TestServer(app))
    await c.start_server()
    try:
        yield c
    finally:
        await c.close()
        live_captions._overlay_reports.clear()


def inlined(html: str) -> dict | None:
    """The object the page assigns to window.__CAPTION_PROFILE__, or None."""
    m = re.search(r"<script>window\.__CAPTION_PROFILE__=(.*?);</script>", html)
    return None if m is None else json.loads(m.group(1))


# ── the API ──────────────────────────────────────────────────────────────────

async def test_list_has_the_builtins_sorted_by_name(client):
    body = await (await client.get("/api/profiles")).json()
    assert [p["name"] for p in body["profiles"]] == ["fullscreen", "hall"]
    hall = body["profiles"][1]
    assert hall == {"name": "hall", "source": "builtin",
                    "settings": BUILTINS["hall"], "saved_at": None}


async def test_saving_a_new_name_is_saved_and_a_builtin_name_is_modified(client):
    r = await client.put("/api/profiles/side", json={"settings": FULL})
    assert r.status == 200
    side = await r.json()
    assert side["source"] == "saved" and side["settings"] == FULL
    assert re.match(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$", side["saved_at"])

    r = await client.put("/api/profiles/hall", json={"settings": {"lines": 3}})
    assert (await r.json())["source"] == "modified"

    body = await (await client.get("/api/profiles")).json()
    by = {p["name"]: p for p in body["profiles"]}
    assert [p["name"] for p in body["profiles"]] == ["fullscreen", "hall", "side"]
    assert by["hall"]["source"] == "modified"
    # The saved one WINS — it is not merged over the built-in.
    assert by["hall"]["settings"] == {"lines": 3}
    assert by["fullscreen"]["source"] == "builtin"


async def test_get_one_and_404_for_none(client):
    r = await client.get("/api/profiles/hall")
    assert r.status == 200 and (await r.json())["source"] == "builtin"
    r = await client.get("/api/profiles/nope")
    assert r.status == 404 and "error" in await r.json()


@pytest.mark.parametrize("name", ["Hall", "-hall", "hall_1", "a" * 33, "h%20all", "h.all"])
async def test_a_malformed_name_is_400_on_every_route(client, name):
    for method in ("get", "put", "delete"):
        kw = {"json": {"settings": {}}} if method == "put" else {}
        r = await getattr(client, method)(f"/api/profiles/{name}", **kw)
        assert r.status == 400, (method, name, r.status)
        assert "error" in await r.json()


@pytest.mark.parametrize("settings, names", [
    ({"lines": 2, "colour": "red"}, "colour"),
    ({"aiLabel": 1}, "aiLabel"),          # an int is not a bool
    ({"panelFixed": 0}, "panelFixed"),
    ({"lines": True}, "lines"),           # and a bool is not a number
    ({"lines": 11}, "lines"),
    ({"lines": 0}, "lines"),
    ({"lines": 2.5}, "lines"),
    ({"fontSize": 7}, "fontSize"),
    ({"fontWeight": 901}, "fontWeight"),
    ({"textBgOpacity": 1.5}, "textBgOpacity"),
    ({"lineMinDwellSec": 0.1}, "lineMinDwellSec"),
    ({"captionMaxDwellSec": 121}, "captionMaxDwellSec"),
    ({"areaX": "80"}, "areaX"),
    # A zero-width area is a blank bar in the hall; the overlay ignores one.
    ({"areaW": 0}, "areaW"),
    ({"areaH": -10}, "areaH"),
    ({"blockW": 0.0}, "blockW"),
    ({"blockH": -1}, "blockH"),
    ({"fontFamily": "x" * 65}, "fontFamily"),
    ({"bg": 3}, "bg"),
])
async def test_a_bad_setting_is_400_naming_the_key_and_writes_nothing(client, profiles, settings, names):
    r = await client.put("/api/profiles/side", json={"settings": settings})
    assert r.status == 400
    assert f"'{names}'" in (await r.json())["error"]
    assert not (profiles["dir"] / "side.json").exists()


@pytest.mark.parametrize("body", [[], {"lines": 2}, {"settings": [1]}, "nope"])
async def test_a_body_of_the_wrong_shape_is_400(client, body):
    r = await client.put("/api/profiles/side", json=body)
    assert r.status == 400


async def test_an_integral_float_is_accepted_as_an_int(client):
    r = await client.put("/api/profiles/side", json={"settings": {"lines": 2.0}})
    assert r.status == 200
    assert (await r.json())["settings"] == {"lines": 2}


async def test_a_save_is_one_readable_file_and_leaves_no_temporaries(client, profiles):
    await client.put("/api/profiles/side", json={"settings": FULL})
    await client.put("/api/profiles/side", json={"settings": {"lines": 4}})
    files = sorted(p.name for p in profiles["dir"].iterdir())
    assert files == ["side.json"]
    on_disk = json.loads((profiles["dir"] / "side.json").read_text())
    assert on_disk["settings"] == {"lines": 4}
    assert isinstance(on_disk["saved_at"], str)


async def test_delete_a_saved_profile(client, profiles):
    await client.put("/api/profiles/side", json={"settings": FULL})
    r = await client.delete("/api/profiles/side")
    assert r.status == 200
    assert await r.json() == {"deleted": "side", "reverted_to_builtin": False,
                              "cleared_default": False}
    assert (await client.get("/api/profiles/side")).status == 404


async def test_delete_a_modified_builtin_reverts_it(client):
    await client.put("/api/profiles/hall", json={"settings": {"lines": 5}})
    r = await client.delete("/api/profiles/hall")
    assert await r.json() == {"deleted": "hall", "reverted_to_builtin": True,
                              "cleared_default": False}
    hall = await (await client.get("/api/profiles/hall")).json()
    assert hall["source"] == "builtin" and hall["settings"] == BUILTINS["hall"]


async def test_a_builtin_cannot_be_deleted_and_nothing_is_404(client):
    assert (await client.delete("/api/profiles/hall")).status == 409
    assert (await client.delete("/api/profiles/nope")).status == 404


async def test_a_bad_builtin_is_skipped_not_fatal(client, profiles, caplog):
    profiles["builtin"].write_text(json.dumps({
        "hall": BUILTINS["hall"],
        "broken": {"lines": 99},
        "flat": {"areaW": 0},
        "Bad Name": {"lines": 2},
    }))
    body = await (await client.get("/api/profiles")).json()
    assert [p["name"] for p in body["profiles"]] == ["hall"]
    assert "broken" in caplog.text and "Bad Name" in caplog.text
    assert "'flat'" in caplog.text and "areaW" in caplog.text


async def test_an_unparseable_builtin_file_means_no_builtins(client, profiles):
    profiles["builtin"].write_text("{not json")
    r = await client.get("/api/profiles")
    assert r.status == 200 and (await r.json())["profiles"] == []
    # And the overlay page still loads.
    r = await client.get("/?overlay=1&profile=hall")
    assert r.status == 200 and inlined(await r.text())["found"] is False


async def test_a_corrupt_saved_file_lets_the_builtin_show_through(client, profiles):
    profiles["dir"].mkdir(parents=True)
    (profiles["dir"] / "hall.json").write_text("{half a fi")
    hall = await (await client.get("/api/profiles/hall")).json()
    assert hall["source"] == "builtin"


async def test_the_shipped_builtin_file_is_valid(monkeypatch):
    """The tracked profiles.builtin.json loads whole: a typo in it would
    silently drop a profile the hall's preset names."""
    monkeypatch.setattr(live_captions, "_builtin_profiles_cache", None)
    raw = json.loads(live_captions.PROFILES_BUILTIN_PATH.read_text())
    loaded = live_captions._load_builtin_profiles()
    assert set(loaded) == set(raw) >= {"hall", "fullscreen"}


# ── the page ────────────────────────────────────────────────────────────────

async def test_the_page_without_a_profile_is_served_exactly_as_before(client):
    for url in ("/?overlay=1", "/", "/some/client/route?overlay=1&lines=2"):
        r = await client.get(url)
        assert r.status == 200
        assert await r.text() == INDEX_HTML
        assert r.headers.get("Cache-Control") != "no-store"


async def test_profile_without_overlay_is_not_inlined(client):
    r = await client.get("/?profile=hall")
    assert await r.text() == INDEX_HTML


async def test_the_named_profile_is_inlined_before_any_script(client):
    r = await client.get("/?overlay=1&profile=hall&fs=80")
    assert r.status == 200
    assert r.headers["Cache-Control"] == "no-store"
    html = await r.text()
    assert inlined(html) == {"name": "hall", "found": True, "source": "builtin",
                             "settings": BUILTINS["hall"]}
    assert html.index("__CAPTION_PROFILE__") < html.index("<script type=\"module\"")
    assert html.index("<head>") < html.index("__CAPTION_PROFILE__")


async def test_a_resaved_profile_is_what_the_next_load_gets(client):
    await client.put("/api/profiles/hall", json={"settings": {"lines": 4}})
    html = await (await client.get("/?overlay=1&profile=hall")).text()
    assert inlined(html)["source"] == "modified"
    assert inlined(html)["settings"] == {"lines": 4}


async def test_index_html_by_name_and_client_routes_are_inlined_too(client):
    for url in ("/index.html?overlay=1&profile=hall", "/x?overlay=1&profile=hall"):
        assert inlined(await (await client.get(url)).text())["found"] is True
    # A real asset is still the asset.
    assert await (await client.get("/assets/index.js")).text() == "console.log(1)"


async def test_a_missing_profile_serves_the_page_with_found_false(client, caplog):
    r = await client.get("/?overlay=1&profile=hal")
    assert r.status == 200
    assert inlined(await r.text()) == {"name": "hal", "found": False,
                                       "source": None, "settings": None}
    assert "'hal'" in caplog.text and "does not exist" in caplog.text


@pytest.mark.parametrize("raw", ["", "Hall", "../etc/passwd", "a" * 80])
async def test_a_malformed_profile_name_serves_the_page_with_found_false(client, caplog, raw):
    r = await client.get("/", params={"overlay": "1", "profile": raw})
    assert r.status == 200
    p = inlined(await r.text())
    assert p["found"] is False and p["settings"] is None
    assert "not a valid profile name" in caplog.text


async def test_nothing_in_a_profile_can_break_out_of_the_script_tag(client):
    nasty = "</script><script>alert(1)</script><!--"
    r = await client.put("/api/profiles/side",
                         json={"settings": {"fontFamily": nasty[:64], "bg": "a&b>\u2028"}})
    assert r.status == 200
    html = await (await client.get("/?overlay=1&profile=side")).text()
    # One script tag of ours, the bundle's, and nothing else.
    assert html.count("<script") == 2
    assert "alert" not in html.split("</script>")[0].split("__CAPTION_PROFILE__")[0]
    tag = re.search(r"<script>window\.__CAPTION_PROFILE__=.*?</script>", html).group(0)
    body = tag[len("<script>"):-len("</script>")]
    for ch in "<>&\u2028":
        assert ch not in body
    # ... and it still decodes to exactly what was saved.
    assert inlined(html)["settings"]["fontFamily"] == nasty[:64]
    assert inlined(html)["settings"]["bg"] == "a&b>\u2028"


def test_inline_falls_back_to_before_the_first_script_then_to_the_front():
    p = {"name": "x", "found": False, "source": None, "settings": None}
    no_head = "<html><script src=a></script></html>"
    out = live_captions._inline_caption_profile(no_head, p)
    assert out.startswith("<html><script>window.__CAPTION_PROFILE__=")
    bare = "<p>hi</p>"
    assert live_captions._inline_caption_profile(bare, p).endswith("</script><p>hi</p>")
    with_attrs = "<HTML><HEAD lang=en><title>t</title></HEAD>"
    out = live_captions._inline_caption_profile(with_attrs, p)
    assert out.startswith("<HTML><HEAD lang=en><script>window.__CAPTION_PROFILE__=")


async def test_a_profile_read_that_raises_still_serves_the_page(client, monkeypatch, caplog):
    def boom(*a, **k):
        raise RuntimeError("disk on fire")
    monkeypatch.setattr(live_captions, "_profile_entry", boom)
    r = await client.get("/?overlay=1&profile=hall")
    assert r.status == 200
    assert inlined(await r.text())["found"] is False
    assert "disk on fire" in caplog.text


# ── the desk ────────────────────────────────────────────────────────────────

async def test_overlay_status_names_a_surface_on_a_missing_profile(client):
    await client.post("/api/overlay-report", json={
        "surface": "overlay-ab12cd", "profile": {"name": "hal", "found": False}})
    await client.post("/api/overlay-report", json={
        "surface": "overlay-ok", "profile": {"name": "hall", "found": True}})
    await client.post("/api/overlay-report", json={"surface": "operator-1", "profile": None})
    await client.post("/api/overlay-report", json={"surface": "old-client"})

    body = await (await client.get("/api/overlay-status")).json()
    by = {s["surface"]: s for s in body["surfaces"]}
    assert by["overlay-ab12cd"]["profile"] == {"name": "hal", "found": False}
    assert by["overlay-ok"]["profile"] == {"name": "hall", "found": True}
    assert by["operator-1"]["profile"] is None
    assert by["old-client"]["profile"] is None
    assert body["profile_warnings"] == [
        "overlay-ab12cd asked for profile 'hal', which does not exist — it is "
        "showing the default layout."]
    # The verdict is about capture, and a profile does not change it.
    assert body["verdict"] == "not running"


async def test_a_malformed_profile_field_in_a_report_is_dropped_not_fatal(client):
    for junk in ("hall", 3, {"name": "x"}, {"name": "x", "found": "no"}, []):
        r = await client.post("/api/overlay-report",
                              json={"surface": "overlay-x", "profile": junk})
        assert r.status == 200
        body = await (await client.get("/api/overlay-status")).json()
        assert body["surfaces"][0]["profile"] is None
        assert body["profile_warnings"] == []


async def test_a_stale_surface_is_not_warned_about(client):
    await client.post("/api/overlay-report", json={
        "surface": "overlay-gone", "profile": {"name": "hal", "found": False}})
    live_captions._overlay_reports["overlay-gone"]["at"] -= (
        live_captions.OVERLAY_STALE_AFTER_SEC + 1)
    body = await (await client.get("/api/overlay-status")).json()
    assert body["surfaces"][0]["stale"] is True
    assert body["profile_warnings"] == []


async def test_a_surface_state_cannot_overwrite_the_checked_profile(client):
    await client.post("/api/overlay-report", json={
        "surface": "overlay-x", "state": {"profile": "spoofed"},
        "profile": {"name": "hal", "found": False}})
    body = await (await client.get("/api/overlay-status")).json()
    assert body["surfaces"][0]["profile"] == {"name": "hal", "found": False}
