"""A taken port is said plainly, never as a traceback.

vMix's overlay URL names port 8765, so a taken port decides whether the hall
gets captions. `serve` says which program holds it, whether that is a Live
Captions already running, and the exact command for another port, and exits
with code 3 so the desktop shell can tell this from a crash.

The parsers are fed captured output in each tool's real format.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import socket
import sys

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer

import live_captions as lc

pytestmark = pytest.mark.filterwarnings("ignore::aiohttp.web_exceptions.NotAppKeyWarning")

# ── fixtures: what each tool prints ─────────────────────────────────────────

LSOF_MACOS = """\
COMMAND     PID     USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
python3.1 81803 operator    3u  IPv4 0x81659acb482f15c8      0t0  TCP *:8798 (LISTEN)
python3.1 81803 operator    4u  IPv6 0x81659acb482f15c9      0t0  TCP *:8798 (LISTEN)
"""

PS_MACOS = "81803 Sun Dec  6 07:58:57 2026     python3 -m http.server 8798 --bind 0.0.0.0\n"

SS_LINUX = """\
LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*    users:(("systemd-resolve",pid=601,fd=14))
LISTEN 0      128          0.0.0.0:18765      0.0.0.0:*    users:(("other",pid=999,fd=3))
LISTEN 0      128          0.0.0.0:8765       0.0.0.0:*    users:(("python3",pid=2211,fd=7))
LISTEN 0      128             [::]:8765          [::]:*    users:(("python3",pid=2211,fd=8))
"""

SS_LINUX_UNPRIVILEGED = "LISTEN 0      128          0.0.0.0:8765       0.0.0.0:*\n"

POWERSHELL_JSON = ('{"pid":5524,"name":"python.exe","command":"\\"C:\\\\live-captions\\\\.venv'
                   '\\\\Scripts\\\\python.exe\\" live_captions.py","started":"2026-12-06 07:58:57"}')

NETSTAT_WINDOWS = """\

Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1012
  TCP    0.0.0.0:18765          0.0.0.0:0              LISTENING       4040
  TCP    127.0.0.1:8765         127.0.0.1:50311        ESTABLISHED     5524
  TCP    0.0.0.0:8765           0.0.0.0:0              LISTENING       5524
  TCP    [::]:8765              [::]:0                 LISTENING       5524
"""

TASKLIST_CSV = '"python.exe","5524","Console","1","48,212 K"\n'


# ── the parsers ─────────────────────────────────────────────────────────────

def test_lsof():
    assert lc._parse_lsof(LSOF_MACOS) == [{"pid": 81803, "name": "python3.1"}]
    assert lc._parse_lsof("") == []


def test_ps():
    assert lc._parse_ps(PS_MACOS) == {
        "pid": 81803, "started": "Sun Dec 6 07:58:57 2026",
        "command": "python3 -m http.server 8798 --bind 0.0.0.0"}
    assert lc._parse_ps("garbage") is None


def test_ss_matches_the_port_exactly():
    assert lc._parse_ss(SS_LINUX, 8765)[0] == {"pid": 2211, "name": "python3"}
    assert lc._parse_ss(SS_LINUX, 765) == []


def test_ss_without_privilege_still_knows_something_listens():
    assert lc._parse_ss(SS_LINUX_UNPRIVILEGED, 8765) == [{"pid": None, "name": None}]


def test_powershell():
    found = lc._parse_powershell(POWERSHELL_JSON)
    assert found["pid"] == 5524 and found["name"] == "python.exe"
    assert "live_captions.py" in found["command"]
    assert found["started"] == "2026-12-06 07:58:57"
    assert lc._parse_powershell("") is None
    assert lc._parse_powershell('{"pid": null}') is None


def test_netstat_takes_the_listener_not_a_connection_or_a_longer_port():
    assert lc._parse_netstat(NETSTAT_WINDOWS, 8765) == 5524
    assert lc._parse_netstat(NETSTAT_WINDOWS, 9999) is None


def test_tasklist():
    assert lc._parse_tasklist(TASKLIST_CSV) == "python.exe"
    assert lc._parse_tasklist("INFO: No tasks are running which match the specified criteria.") is None


# ── which tool each OS asks, and the fallbacks ──────────────────────────────

def _tools(monkeypatch, platform, answers):
    """Pretend to be `platform`, where each tool prints answers[tool] (None = missing/failed)."""
    calls = []
    monkeypatch.setattr(sys, "platform", platform)

    def run(cmd, timeout=3.0):
        calls.append(cmd[0])
        return answers.get(cmd[0])
    monkeypatch.setattr(lc, "_run_quiet", run)
    return calls


def test_macos_asks_lsof_then_ps(monkeypatch):
    calls = _tools(monkeypatch, "darwin", {"lsof": LSOF_MACOS, "ps": PS_MACOS})
    h = lc._os_port_holder(8798)
    assert calls == ["lsof", "ps"]
    assert (h["pid"], h["via"], h["started"]) == (81803, "lsof", "Sun Dec 6 07:58:57 2026")
    assert h["command"].startswith("python3 -m http.server")


def test_linux_falls_back_to_ss(monkeypatch):
    calls = _tools(monkeypatch, "linux", {"lsof": None, "ss": SS_LINUX, "ps": None})
    h = lc._os_port_holder(8765)
    assert calls == ["lsof", "ss", "ps"]
    assert (h["pid"], h["name"], h["via"]) == (2211, "python3", "ss")


def test_windows_asks_powershell(monkeypatch):
    calls = _tools(monkeypatch, "win32", {"powershell": POWERSHELL_JSON})
    h = lc._os_port_holder(8765)
    assert calls == ["powershell"]
    assert (h["pid"], h["name"]) == (5524, "python.exe")


def test_windows_falls_back_to_netstat_and_tasklist(monkeypatch):
    calls = _tools(monkeypatch, "win32", {"powershell": None, "netstat": NETSTAT_WINDOWS,
                                          "tasklist": TASKLIST_CSV})
    h = lc._os_port_holder(8765)
    assert calls == ["powershell", "netstat", "tasklist"]
    assert (h["pid"], h["name"], h["via"]) == (5524, "python.exe", "netstat")


@pytest.mark.parametrize("platform", ["darwin", "linux", "win32"])
def test_nothing_answers_means_none_not_a_guess(monkeypatch, platform):
    _tools(monkeypatch, platform, {})
    assert lc._os_port_holder(8765) is None


def test_a_tool_that_hangs_is_cut_off():
    out = lc._run_quiet([sys.executable, "-c", "import time; time.sleep(10)"], timeout=0.5)
    assert out is None


def test_a_missing_tool_is_none():
    assert lc._run_quiet(["definitely-not-a-real-tool-xyz"]) is None


# ── telling ours, an older Live Captions and anything else apart ────────────

async def _serve(routes: dict) -> TestServer:
    app = web.Application()
    for path, body in routes.items():
        async def handler(request, b=body):
            return web.json_response(b)
        app.router.add_get(path, handler)
    server = TestServer(app, host="127.0.0.1")
    await server.start_server()
    return server


@pytest.fixture
def no_os_lookup(monkeypatch):
    monkeypatch.setattr(lc, "_os_port_holder", lambda port: None)


async def test_one_of_ours_is_named_with_version_and_pid(no_os_lookup):
    server = await _serve({"/api/app": {"name": "live-captions", "version": "1.0.0", "pid": 4242}})
    try:
        h = await asyncio.to_thread(lc.describe_port_holder, server.port)
    finally:
        await server.close()
    assert (h["kind"], h["version"], h["pid"]) == ("ours", "1.0.0", 4242)
    assert "Live Captions 1.0.0 is already running" in lc.holder_summary(h)


async def test_an_older_live_captions_is_recognised_by_its_config(no_os_lookup):
    server = await _serve({"/api/config": {"appName": "Katha Captions", "sarvamLangs": [["gu-IN", "Gujarati"]]}})
    try:
        h = await asyncio.to_thread(lc.describe_port_holder, server.port)
    finally:
        await server.close()
    assert (h["kind"], h["app_name"]) == ("legacy", "Katha Captions")
    assert "older Live Captions" in lc.holder_summary(h)


async def test_some_other_web_server_is_not_mistaken_for_us(monkeypatch):
    monkeypatch.setattr(lc, "_os_port_holder", lambda port: {
        "pid": 77, "name": "node", "command": "node server.js", "started": "today", "via": "lsof"})
    server = await _serve({"/api/config": {"something": "else"}})
    port = server.port
    try:
        h = await asyncio.to_thread(lc.describe_port_holder, port)
    finally:
        await server.close()
    assert h["kind"] == "other"
    assert lc.holder_summary(h) == f"port {port} is held by pid 77, node server.js, started today"


def test_nobody_answering_is_an_honest_dont_know(no_os_lookup):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        s.listen()
        h = lc.describe_port_holder(s.getsockname()[1])
    assert h["kind"] == "unknown"
    assert "could not tell" in lc.holder_summary(h)


@pytest.mark.skipif(sys.platform == "win32" or shutil.which("lsof") is None,
                    reason="needs lsof")
def test_the_real_lsof_names_this_very_process():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        s.listen()
        h = lc._os_port_holder(s.getsockname()[1])
    assert h is not None and h["pid"] == os.getpid()


# ── the message ─────────────────────────────────────────────────────────────

def _holder(kind, **kw):
    return {"port": 8765, "kind": kind, "pid": None, "name": None, "command": None,
            "started": None, "version": None, "app_name": None, "via": None, **kw}


def test_the_message_names_the_holder_the_command_and_the_overlay_cost():
    msg = lc.port_in_use_message(_holder("other", pid=12, command="obs --studio"), 8766)
    assert "Port 8765 is already in use" in msg
    assert "pid 12, obs --studio" in msg
    assert f"{lc._self_command()} serve --port 8766" in msg
    assert "http://127.0.0.1:8765/?overlay=1" in msg and "On port 8766" in msg


def test_for_one_of_ours_it_says_use_the_running_one():
    msg = lc.port_in_use_message(_holder("ours", version="1.0.0", pid=9), 8766)
    assert "Live Captions 1.0.0 is already running on port 8765 (pid 9)" in msg
    assert "a second copy is not needed" in msg


def test_for_an_older_one_it_says_stop_it_first():
    msg = lc.port_in_use_message(_holder("legacy", app_name="Live Captions", pid=3), 8766)
    assert "older Live Captions" in msg and "Stop it first" in msg


# ── serve ───────────────────────────────────────────────────────────────────

@pytest.fixture
def taken_port():
    with socket.socket() as s:
        s.bind(("0.0.0.0", 0))
        s.listen()
        yield s.getsockname()[1]


def _never_run(coro):
    coro.close()
    raise AssertionError("the server must not start on a taken port")


def test_serve_on_a_taken_port_exits_3_with_a_plain_message(taken_port, tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(lc.asyncio, "run", _never_run)
    with pytest.raises(SystemExit) as e:
        lc.entry(["--port", str(taken_port), "--log-dir", str(tmp_path)])
    assert e.value.code == lc.EXIT_PORT_IN_USE == 3
    err = capsys.readouterr().err
    assert f"Port {taken_port} is already in use" in err
    assert "serve --port" in err
    assert "Traceback" not in err
    log_text = (tmp_path / lc.LOG_FILENAME).read_text(encoding="utf-8")
    assert f"Port {taken_port} is already in use" in log_text
    assert "port in use" in log_text


def test_a_port_taken_after_the_check_still_exits_3(tmp_path, monkeypatch, capsys):
    port = lc.find_free_port(20000)

    def lost_the_race(coro):
        coro.close()
        raise lc.PortInUseError(port)
    monkeypatch.setattr(lc.asyncio, "run", lost_the_race)
    monkeypatch.setattr(lc, "describe_port_holder", lambda p: _holder("unknown", port=p))
    with pytest.raises(SystemExit) as e:
        lc.entry(["--port", str(port), "--log-dir", str(tmp_path)])
    assert e.value.code == 3
    assert "CRASHED" not in (tmp_path / lc.LOG_FILENAME).read_text(encoding="utf-8")


@pytest.fixture
def ran_on(monkeypatch):
    seen = []

    async def fake_main(args):
        seen.append(args.port)
    monkeypatch.setattr(lc, "main", fake_main)
    return seen


def test_port_auto_takes_8765_when_it_is_free(monkeypatch, tmp_path, ran_on):
    monkeypatch.setattr(lc, "_port_is_free", lambda p: True)
    lc.entry(["--port", "auto", "--log-dir", str(tmp_path)])
    assert ran_on == [8765]


def test_port_auto_moves_on_and_says_so_loudly(monkeypatch, tmp_path, ran_on, capsys):
    monkeypatch.setattr(lc, "_port_is_free", lambda p: p not in (8765, 8766))
    monkeypatch.setattr(lc, "describe_port_holder",
                        lambda p: _holder("legacy", port=p, app_name="Live Captions", pid=44))
    lc.entry(["--port", "auto", "--log-dir", str(tmp_path)])
    assert ran_on == [8767]
    err = capsys.readouterr().err
    assert "USING PORT 8767 INSTEAD" in err
    assert "http://127.0.0.1:8767/?overlay=1" in err
    assert "The saved overlay URL names port 8765" in err
    assert "older Live Captions" in err


@pytest.mark.parametrize("bad", ["abc", "0", "70000"])
def test_a_bad_port_is_refused_by_the_parser(bad, capsys):
    with pytest.raises(SystemExit) as e:
        lc.entry(["serve", "--port", bad])
    assert e.value.code == 2


def test_find_free_port_skips_taken_ones(taken_port):
    assert lc.find_free_port(taken_port) != taken_port


# ── doctor ──────────────────────────────────────────────────────────────────

def test_doctor_names_the_holder(monkeypatch, capsys, config_home):
    monkeypatch.setattr(lc, "_port_is_free", lambda p: p != 8765)
    monkeypatch.setattr(lc, "describe_port_holder",
                        lambda p: _holder("other", port=p, pid=12, command="obs --studio"))
    try:
        lc.entry(["doctor", "--port", "8765"])
    except SystemExit:
        pass
    out = capsys.readouterr().out
    assert "[FAIL] Port" in out
    assert "port 8765 is held by pid 12, obs --studio" in out
    assert "serve --port 8766" in out


def test_a_loopback_only_holder_counts_as_taken():
    """macOS lets 0.0.0.0 bind over a 127.0.0.1-only listener; the overlay
    URL would still reach the old process, so the port is not free."""
    import socket
    held = socket.socket()
    held.bind(("127.0.0.1", 0))
    held.listen()
    try:
        assert lc._port_is_free(held.getsockname()[1]) is False
    finally:
        held.close()


def test_a_wildcard_holder_counts_as_taken():
    import socket
    held = socket.socket()
    held.bind(("0.0.0.0", 0))
    held.listen()
    try:
        assert lc._port_is_free(held.getsockname()[1]) is False
    finally:
        held.close()


def test_time_wait_leftovers_do_not_count_as_taken():
    import socket
    srv = socket.socket()
    if os.name != "nt":
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("0.0.0.0", 0))
    port = srv.getsockname()[1]
    srv.listen()
    client = socket.create_connection(("127.0.0.1", port))
    accepted, _ = srv.accept()
    accepted.close()
    client.close()
    srv.close()
    if os.name == "nt":
        pytest.skip("no SO_REUSEADDR on Windows, by design")
    assert lc._port_is_free(port) is True
