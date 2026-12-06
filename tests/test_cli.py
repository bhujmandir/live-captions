"""The command line: the subcommands, and that the old invocation still works.

The mandir PC's logon task runs `live_captions.py` bare or with the old flags
(--port, --propresenter, --log-dir). That has to keep meaning `serve`, exactly.
"""

from __future__ import annotations

import io
import json
import os
import socket

import pytest

import app_config
import live_captions as lc

SECRET = "sk-test-0123456789abcdef"


@pytest.fixture
def served(monkeypatch):
    """Capture what `serve` would have been run with, without running it."""
    seen = []
    monkeypatch.setattr(lc, "_cmd_serve", lambda args: seen.append(args))
    return seen


def _run(argv, capsys):
    try:
        lc.entry(argv)
        code = 0
    except SystemExit as e:
        code = e.code or 0
    out, err = capsys.readouterr()
    return code, out, err


# ── back-compat ─────────────────────────────────────────────────────────────

def test_bare_invocation_is_serve_on_the_old_defaults(served):
    lc.entry([])
    (args,) = served
    assert args.command == "serve"
    assert (args.port, args.propresenter, args.log_dir, args.supervised) == (8765, False, None, False)


def test_the_old_top_level_flags_still_mean_serve(served):
    lc.entry(["--port", "9000", "--propresenter", "--log-dir", "/tmp/x"])
    (args,) = served
    assert (args.command, args.port, args.propresenter, args.log_dir) == ("serve", 9000, True, "/tmp/x")


def test_entry_reads_sys_argv_when_called_bare(served, monkeypatch):
    # if __name__ == "__main__": entry()
    monkeypatch.setattr("sys.argv", ["live_captions.py", "--port", "8799"])
    lc.entry()
    assert served[0].port == 8799


def test_serve_takes_the_new_flags(served, tmp_path, monkeypatch):
    monkeypatch.setattr(app_config, "_data_dir_override", None)   # restored afterwards
    lc.entry(["serve", "--supervised", "--data-dir", str(tmp_path), "--port", "8791"])
    (args,) = served
    assert args.supervised and args.port == 8791
    assert app_config.data_dir() == tmp_path.resolve()


def test_help_lists_every_subcommand(capsys):
    code, out, _ = _run(["--help"], capsys)
    assert code == 0
    for name in lc.SUBCOMMANDS:
        assert name in out


# ── version ─────────────────────────────────────────────────────────────────

def test_version(capsys):
    code, out, _ = _run(["version"], capsys)
    assert code == 0
    assert out.startswith(f"live-captions {lc.VERSION} (")


# ── config ──────────────────────────────────────────────────────────────────

def test_config_set_get_unset(config_home, capsys):
    assert _run(["config", "set", "CAPTION_SENTENCE_QUIET_SEC", "3"], capsys)[0] == 0
    code, out, _ = _run(["config", "get", "CAPTION_SENTENCE_QUIET_SEC"], capsys)
    assert (code, out.strip()) == (0, "3.0")
    assert _run(["config", "unset", "CAPTION_SENTENCE_QUIET_SEC"], capsys)[0] == 0
    assert _run(["config", "get", "CAPTION_SENTENCE_QUIET_SEC"], capsys)[1].strip() == "2.5"


def test_config_set_refuses_a_bad_value_and_saves_nothing(config_home, capsys):
    code, _, err = _run(["config", "set", "SARVAM_KEEPALIVE_SEC", "45"], capsys)
    assert code == 2
    assert "no more than 30" in err
    assert not app_config.config_path().exists()


def test_config_set_refuses_an_unknown_key(config_home, capsys):
    code, _, err = _run(["config", "set", "GCS_BUCKET", "x"], capsys)
    assert code == 2 and "removed" in err


def test_a_secret_is_never_taken_on_the_command_line(config_home, capsys):
    code, out, err = _run(["config", "set", "GEMINI_API_KEY", SECRET], capsys)
    assert code == 2
    assert "config set GEMINI_API_KEY -" in err
    assert app_config.resolve()["GEMINI_API_KEY"]["is_set"] is False


def test_a_secret_from_stdin_is_saved_and_never_printed(config_home, capsys, monkeypatch):
    monkeypatch.setattr("sys.stdin", io.StringIO(SECRET + "\n"))
    code, out, err = _run(["config", "set", "GEMINI_API_KEY", "-"], capsys)
    assert code == 0
    assert app_config.secret_value("GEMINI_API_KEY") == SECRET

    code, out, err = _run(["config", "get", "GEMINI_API_KEY"], capsys)
    assert out.strip() == "set (config)"
    code, out, err = _run(["config", "list"], capsys)
    assert SECRET not in out + err
    assert "GEMINI_API_KEY" in out


def test_config_list_names_the_source(config_home, capsys, monkeypatch):
    monkeypatch.setenv("GEMINI_MODEL", "from-env")
    _run(["config", "set", "APP_NAME", "Hall"], capsys)
    _, out, _ = _run(["config", "list"], capsys)
    lines = {line.split()[0]: line for line in out.splitlines() if line and not line.startswith("#")}
    assert lines["GEMINI_MODEL"].rstrip().endswith("environment")
    assert lines["APP_NAME"].rstrip().endswith("config")
    assert lines["PP_PORT"].rstrip().endswith("default")


def test_config_path(config_home, capsys):
    assert _run(["config", "path"], capsys)[1].strip() == str(config_home / "config.json")


def test_config_takes_a_data_dir_flag(tmp_path, capsys, config_home):
    # config_home restores the override afterwards.
    other = tmp_path / "other"
    _run(["config", "set", "APP_NAME", "Elsewhere", "--data-dir", str(other)], capsys)
    assert json.loads((other / "config.json").read_text())["values"]["APP_NAME"] == "Elsewhere"


# ── migrate ─────────────────────────────────────────────────────────────────

def test_migrate(config_home, tmp_path, capsys):
    old = tmp_path / "old"
    old.mkdir()
    (old / ".env").write_text(f"SARVAM_API_KEY={SECRET}\n", encoding="utf-8")
    code, out, err = _run(["migrate", "--from", str(old)], capsys)
    assert code == 0
    assert "SARVAM_API_KEY" in out
    assert SECRET not in out + err


def test_migrate_from_nowhere_fails(config_home, tmp_path, capsys):
    assert _run(["migrate", "--from", str(tmp_path / "gone")], capsys)[0] == 1


# ── doctor ──────────────────────────────────────────────────────────────────

def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture
def healthy(config_home, monkeypatch, tmp_path):
    """Everything doctor checks, in order."""
    resources = tmp_path / "resources"
    (resources / "web" / "dist").mkdir(parents=True)
    (resources / "web" / "dist" / "index.html").write_text("<html></html>")
    monkeypatch.setattr(app_config, "resources_dir", lambda: resources)
    glossary = config_home / "glossary.json"
    glossary.write_text(json.dumps({"brief": "b", "terms": {"katha": "katha"}}), encoding="utf-8")
    monkeypatch.setattr(lc, "GLOSSARY_PATH", str(glossary))
    monkeypatch.setattr(lc, "list_audio_devices", lambda: [
        {"id": "0", "name": "Line In", "worksAt16k": True, "default": True}])
    monkeypatch.setenv("SARVAM_API_KEY", "present")
    monkeypatch.setenv("GEMINI_API_KEY", "present")
    return config_home


def test_doctor_passes_when_everything_is_there(healthy, capsys):
    code, out, _ = _run(["doctor", "--port", str(_free_port())], capsys)
    assert code == 0, out
    assert "All checks passed." in out
    assert "not checked online" in out


def test_doctor_fails_without_the_key_the_speech_service_needs(healthy, capsys, monkeypatch):
    monkeypatch.delenv("SARVAM_API_KEY")
    code, out, _ = _run(["doctor", "--port", str(_free_port())], capsys)
    assert code == 1
    assert "[FAIL] Sarvam API key" in out


def test_doctor_only_warns_without_gemini_because_the_ladder_still_captions(healthy, capsys, monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY")
    code, out, _ = _run(["doctor", "--port", str(_free_port())], capsys)
    assert code == 0
    assert "[WARN] Gemini API key" in out


@pytest.mark.parametrize("breakage, line", [
    ("no_glossary", "[FAIL] Glossary"),
    ("no_devices", "[FAIL] Audio inputs"),
    ("no_ui", "[FAIL] Operator page"),
])
def test_doctor_fails_on_each_missing_piece(healthy, capsys, monkeypatch, breakage, line):
    if breakage == "no_glossary":
        monkeypatch.setattr(lc, "GLOSSARY_PATH", str(healthy / "missing.json"))
    elif breakage == "no_devices":
        monkeypatch.setattr(lc, "list_audio_devices", lambda: [])
    else:
        monkeypatch.setattr(app_config, "resources_dir", lambda: healthy / "nowhere")
    code, out, _ = _run(["doctor", "--port", str(_free_port())], capsys)
    assert code == 1
    assert line in out


def test_doctor_fails_on_a_port_held_by_something_else(healthy, capsys):
    with socket.socket() as s:
        s.bind(("0.0.0.0", 0))
        s.listen()
        port = s.getsockname()[1]
        code, out, _ = _run(["doctor", "--port", str(port)], capsys)
    assert code == 1
    assert "[FAIL] Port" in out
    assert f"port {port} is held by" in out or "could not tell" in out


# ── devices, overlay-gate ───────────────────────────────────────────────────

def test_devices_lists_inputs_and_flags_the_dead_ones(monkeypatch, capsys):
    monkeypatch.setattr(lc, "list_audio_devices", lambda: [
        {"id": "1", "name": "Line In — MME", "worksAt16k": True, "default": True},
        {"id": "2", "name": "Line In — WASAPI", "worksAt16k": False, "default": False}])
    code, out, _ = _run(["devices"], capsys)
    assert code == 0
    assert "[default]" in out and "does NOT work at 16 kHz" in out


def test_overlay_gate_is_pointed_at_this_installs_folders(config_home, monkeypatch):
    from tools.vmix import overlay_gate
    seen = []
    monkeypatch.setattr(overlay_gate, "main", lambda argv: seen.append(argv))
    lc.entry(["overlay-gate", "--poll", "x"])
    (argv,) = seen
    assert argv[:2] == ["--poll", "x"]
    assert argv[argv.index("--settings") + 1] == str(config_home / "overlay-gate.json")
    assert argv[argv.index("--log-dir") + 1] == str(config_home / "logs")


def test_overlay_gate_passes_the_captions_port_through(config_home, monkeypatch):
    from tools.vmix import overlay_gate
    seen = []
    monkeypatch.setattr(overlay_gate, "main", lambda argv: seen.append(argv))
    lc.entry(["overlay-gate", "--captions-port", "8766", "--data-dir", str(config_home)])
    [argv] = seen
    assert argv[argv.index("--captions-port") + 1] == "8766"
    assert "--data-dir" not in argv


def test_overlay_gate_keeps_explicit_paths(config_home, monkeypatch):
    from tools.vmix import overlay_gate
    seen = []
    monkeypatch.setattr(overlay_gate, "main", lambda argv: seen.append(argv))
    lc.entry(["overlay-gate", "--settings", "/a.json", "--log-dir", "/logs"])
    assert seen == [["--settings", "/a.json", "--log-dir", "/logs"]]


# ── --supervised ────────────────────────────────────────────────────────────

def test_the_ready_line_is_one_line_of_the_contracted_json(capsys):
    lc._print_ready_line(8765)
    out = capsys.readouterr().out
    assert out.count("\n") == 1
    assert json.loads(out) == {"event": "ready", "port": 8765, "pid": os.getpid(),
                               "version": lc.VERSION}
