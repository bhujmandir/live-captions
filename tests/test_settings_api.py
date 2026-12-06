"""The desktop app's HTTP API, over real HTTP on the real routes.

docs/desktop-architecture.md is the contract these hold the server to. No
network: the key test is pointed at a local fake of each service.
"""

from __future__ import annotations

import json
import logging

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

import app_config
import live_captions as lc

# The app keys here are the ones live_captions.main() uses; the warning is about
# aiohttp's preferred style, not a fault.
pytestmark = pytest.mark.filterwarnings("ignore::aiohttp.web_exceptions.NotAppKeyWarning")

SECRET = "sk-test-0123456789abcdef"

APP_KEYS = {"version", "commit", "mode", "data_dir", "log_path", "config_path",
            "first_run", "capturing", "restart_pending", "keyring_backend", "port"}
SETTING_KEYS = {"key", "group", "label", "help", "type", "value", "is_set", "default",
                "source", "advanced", "applies", "choices", "min", "max", "step", "unit",
                "visible_when"}


def _app(remote: "str | None" = None) -> web.Application:
    middlewares = []
    if remote is not None:
        # The server sees this peer address, through the whole real stack.
        @web.middleware
        async def as_remote(request, handler):
            return await handler(request.clone(remote=remote))
        middlewares.append(as_remote)
    app = web.Application(middlewares=middlewares)
    app["state"] = {"caption_task": None}
    app["mode"] = "desktop"
    app["port"] = 8765
    app["log_path"] = "/tmp/live-captions.log"
    app["shutdown_event"] = None
    lc._register_app_routes(app)
    app.router.add_post("/api/shutdown", lc.handle_shutdown)
    return app


@pytest.fixture
async def client(config_home):
    app_config.apply_to_environ()
    c = TestClient(TestServer(_app()))
    await c.start_server()
    yield c
    await c.close()


@pytest.fixture
async def remote_client(config_home):
    app_config.apply_to_environ()
    c = TestClient(TestServer(_app(remote="192.168.1.50")))
    await c.start_server()
    yield c
    await c.close()


# ── GET /api/app ────────────────────────────────────────────────────────────

async def test_app_info_has_every_contract_field(client, config_home):
    body = await (await client.get("/api/app")).json()

    assert APP_KEYS <= set(body)
    assert body["version"] == lc.VERSION
    assert body["mode"] == "desktop"
    assert body["capturing"] is False
    assert body["first_run"] is True
    assert body["data_dir"] == str(config_home)
    assert body["config_path"] == str(config_home / "config.json")
    assert body["keyring_backend"] == "file"          # conftest's "fail" keychain
    assert body["name"] == "live-captions"


async def test_onboarding_complete_clears_first_run(client):
    r = await client.post("/api/app/onboarding-complete")
    assert (r.status, await r.json()) == (200, {"ok": True})
    assert (await (await client.get("/api/app")).json())["first_run"] is False


# ── GET / PUT /api/settings ─────────────────────────────────────────────────

async def test_settings_get_describes_every_setting_without_secret_values(client):
    app_config.update({"GEMINI_API_KEY": SECRET})
    r = await client.get("/api/settings")
    text = await r.text()
    body = json.loads(text)

    assert SECRET not in text
    assert {g["id"] for g in body["groups"]} >= {"services", "captions"}
    assert {s["key"] for s in body["settings"]} == set(app_config.SETTING)
    for s in body["settings"]:
        assert SETTING_KEYS <= set(s), s["key"]
    gem = next(s for s in body["settings"] if s["key"] == "GEMINI_API_KEY")
    assert (gem["value"], gem["is_set"], gem["type"]) == (None, True, "secret")
    assert body["restart_pending"] is True


async def test_settings_put_saves_and_reports_a_pending_restart(client, config_home):
    r = await client.put("/api/settings", json={"values": {"CAPTION_SENTENCE_QUIET_SEC": 3.0}})
    body = await r.json()

    assert r.status == 200
    assert body["restart_pending"] is True
    quiet = next(s for s in body["settings"] if s["key"] == "CAPTION_SENTENCE_QUIET_SEC")
    assert (quiet["value"], quiet["source"]) == (3.0, "config")
    assert json.loads((config_home / "config.json").read_text())["values"] == {
        "CAPTION_SENTENCE_QUIET_SEC": 3.0}


async def test_settings_put_with_one_bad_value_writes_nothing(client, config_home):
    r = await client.put("/api/settings", json={"values": {
        "CAPTION_SENTENCE_QUIET_SEC": 3.0, "SARVAM_KEEPALIVE_SEC": 45, "NOPE": 1}})

    assert r.status == 400
    assert set((await r.json())["errors"]) == {"SARVAM_KEEPALIVE_SEC", "NOPE"}
    assert not (config_home / "config.json").exists()


async def test_settings_put_never_echoes_a_secret(client, caplog):
    with caplog.at_level(logging.DEBUG):
        r = await client.put("/api/settings", json={"values": {"SARVAM_API_KEY": SECRET}})
        text = await r.text()
        bad = await client.put("/api/settings", json={"values": {"SARVAM_API_KEY": SECRET + " x"}})
        bad_text = await bad.text()
    assert r.status == 200 and bad.status == 400
    assert SECRET not in text and SECRET not in bad_text
    assert SECRET not in caplog.text


async def test_settings_put_null_resets(client):
    await client.put("/api/settings", json={"values": {"APP_NAME": "Hall"}})
    r = await client.put("/api/settings", json={"values": {"APP_NAME": None}})
    name = next(s for s in (await r.json())["settings"] if s["key"] == "APP_NAME")
    assert (name["value"], name["source"]) == ("Live Captions", "default")


async def test_settings_put_needs_a_values_object(client):
    r = await client.put("/api/settings", json={"APP_NAME": "x"})
    assert r.status == 400


async def test_a_text_plain_body_is_refused(client):
    # A cross-site <form> can send text/plain that happens to be JSON.
    r = await client.post("/api/settings/import", data='{"path": "/"}',
                          headers={"Content-Type": "text/plain"})
    assert r.status == 415


# ── writes only from this machine ───────────────────────────────────────────

WRITES = [
    ("PUT", "/api/settings", {"values": {"APP_NAME": "x"}}),
    ("POST", "/api/settings/test", {"service": "gemini", "key": "k"}),
    ("POST", "/api/settings/import", {"path": "/nonexistent"}),
    ("POST", "/api/app/onboarding-complete", None),
    ("POST", "/api/shutdown", None),
]


@pytest.mark.parametrize("method, path, body", WRITES)
async def test_writes_are_refused_from_the_network(remote_client, config_home, method, path, body):
    r = await remote_client.request(method, path, json=body,
                                    headers={lc.SHUTDOWN_HEADER: lc.SHUTDOWN_HEADER_VALUE})
    assert r.status == 403
    assert not (config_home / "config.json").exists()


@pytest.mark.parametrize("method, path, body", WRITES[:4])
async def test_writes_are_refused_for_a_rebound_host_name(client, method, path, body):
    r = await client.request(method, path, json=body, headers={"Host": "evil.example:8765"})
    assert r.status == 403


async def test_reads_are_open_to_the_network(remote_client):
    assert (await remote_client.get("/api/app")).status == 200
    assert (await remote_client.get("/api/settings")).status == 200


async def test_remote_admin_opens_writes_to_the_network(remote_client, monkeypatch):
    monkeypatch.setenv("ALLOW_REMOTE_ADMIN", "on")
    r = await remote_client.put("/api/settings", json={"values": {"APP_NAME": "x"}})
    assert r.status == 200


# ── POST /api/settings/test ─────────────────────────────────────────────────

@pytest.fixture
def fake_probe(monkeypatch):
    calls = []

    async def probe(service, key):
        calls.append((service, key))
        return {"ok": True, "message": "fine", "latency_ms": 7}

    monkeypatch.setattr(lc, "probe_service_key", probe)
    return calls


async def test_key_test_uses_the_key_given(client, fake_probe):
    r = await client.post("/api/settings/test", json={"service": "gemini", "key": "typed-key"})
    assert await r.json() == {"ok": True, "message": "fine", "latency_ms": 7}
    assert fake_probe == [("gemini", "typed-key")]


async def test_key_test_falls_back_to_the_saved_key(client, fake_probe):
    app_config.update({"SARVAM_API_KEY": SECRET})
    await client.post("/api/settings/test", json={"service": "sarvam"})
    assert fake_probe == [("sarvam", SECRET)]


async def test_key_test_with_nothing_saved_says_so_without_calling_out(client, fake_probe):
    body = await (await client.post("/api/settings/test", json={"service": "gemini"})).json()
    assert body["ok"] is False and "No Gemini key" in body["message"]
    assert fake_probe == []


async def test_key_test_rejects_an_unknown_service(client, fake_probe):
    r = await client.post("/api/settings/test", json={"service": "azure", "key": "k"})
    assert r.status == 400


# The real probe, against a local stand-in for each service.

async def _fake_service(status: int, payload: dict, seen: list):
    async def handler(request):
        seen.append(dict(request.headers))
        return web.json_response(payload, status=status)
    app = web.Application()
    app.router.add_get("/{tail:.*}", handler)
    server = TestServer(app)
    await server.start_server()
    return server


@pytest.mark.parametrize("service, header, url_attr", [
    ("gemini", "x-goog-api-key", "_GEMINI_MODELS_URL"),
    ("sarvam", "api-subscription-key", "_SARVAM_PROBE_URL"),
])
async def test_the_probe_sends_the_key_in_a_header_and_reads_a_yes(monkeypatch, service, header, url_attr):
    seen: list = []
    server = await _fake_service(200, {"models": []}, seen)
    try:
        monkeypatch.setattr(lc, url_attr, str(server.make_url("/probe")))
        result = await lc.probe_service_key(service, SECRET)
    finally:
        await server.close()
    assert result["ok"] is True
    assert seen[0][header] == SECRET
    assert isinstance(result["latency_ms"], int)


@pytest.mark.parametrize("service, status, payload", [
    # The shapes each service really answers a bad key with (checked 2026-12-06).
    ("gemini", 400, {"error": {"code": 400, "status": "INVALID_ARGUMENT",
                               "message": f"API key not valid: {SECRET}"}}),
    ("sarvam", 403, {"error": {"code": "invalid_api_key_error",
                               "message": "Invalid or missing authentication credentials"}}),
])
async def test_the_probe_reads_a_refusal_and_never_repeats_the_key(monkeypatch, service, status, payload):
    seen: list = []
    server = await _fake_service(status, payload, seen)
    attr = "_GEMINI_MODELS_URL" if service == "gemini" else "_SARVAM_PROBE_URL"
    try:
        monkeypatch.setattr(lc, attr, str(server.make_url("/probe")))
        result = await lc.probe_service_key(service, SECRET)
    finally:
        await server.close()
    assert result["ok"] is False
    assert "refused the key" in result["message"]
    assert SECRET not in result["message"]


async def test_the_probe_reports_an_unreachable_service_plainly(monkeypatch):
    monkeypatch.setattr(lc, "_GEMINI_MODELS_URL", "http://127.0.0.1:9/nothing")
    result = await lc.probe_service_key("gemini", SECRET)
    assert result["ok"] is False
    assert "internet connection" in result["message"]


# ── POST /api/settings/import ───────────────────────────────────────────────

async def test_import_over_http(client, tmp_path):
    old = tmp_path / "old"
    old.mkdir()
    (old / ".env").write_text("GEMINI_MODEL=gemini-z\n", encoding="utf-8")
    (old / "outputs.json").write_text('{"version": 1, "feeds": []}', encoding="utf-8")

    body = await (await client.post("/api/settings/import", json={"path": str(old)})).json()

    assert body["imported"] == ["GEMINI_MODEL"]
    assert body["copied"] == ["outputs.json"]
    assert body["restart_pending"] is True


async def test_import_of_a_missing_path_is_a_plain_400(client, tmp_path):
    r = await client.post("/api/settings/import", json={"path": str(tmp_path / "gone")})
    assert r.status == 400
    assert "does not exist" in (await r.json())["error"]


# ── the glossary, in /api/app ───────────────────────────────────────────────

async def test_app_info_says_what_the_translator_will_be_briefed_with(client, config_home, monkeypatch):
    g = config_home / "glossary.json"
    g.write_text(json.dumps({"brief": "A katha.", "terms": {"a": "b", "c": "d"}}), encoding="utf-8")
    monkeypatch.setattr(lc, "GLOSSARY_PATH", str(g))
    body = await (await client.get("/api/app")).json()
    assert body["glossary"] == {"path": str(g), "loaded": True, "terms": 2,
                                "has_brief": True, "error": None}


@pytest.mark.parametrize("content, error", [
    (None, "No glossary file"),
    ("{not json", "not valid JSON"),
    ('{"brief": "b", "terms": {}}', "has no terms"),
    ('{"terms": ["a"]}', "not an object"),
])
def test_glossary_status_names_what_is_wrong(tmp_path, content, error):
    g = tmp_path / "glossary.json"
    if content is not None:
        g.write_text(content, encoding="utf-8")
    status = lc.glossary_status(str(g))
    assert error in status["error"]
    assert status["terms"] == 0
