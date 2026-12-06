"""The config store: precedence, validation, secrets, directories, import.

And the part that matters most: that what `app_config` says about a setting
(its default, its range, its choices, how a saved value is written for the
engine) is what live_captions.py actually does with it. A settings screen that
disagrees with the engine is a setting confirmed on screen and not in use,
which is a fault this project has already paid for once.
"""

from __future__ import annotations

import json
import logging
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

import pytest

import app_config
from app_config import SETTING, SETTINGS, SettingsError, StoreError

REPO = Path(__file__).resolve().parent.parent
SECRET = "sk-test-0123456789abcdef"


# ── precedence ──────────────────────────────────────────────────────────────

def test_with_nothing_saved_every_setting_is_its_default(config_home):
    resolved = app_config.resolve()
    for s in SETTINGS:
        assert resolved[s.key]["source"] == "default", s.key
        assert resolved[s.key]["value"] == s.default, s.key


def test_a_saved_value_beats_the_default(config_home):
    app_config.update({"CAPTION_SENTENCE_QUIET_SEC": 3.0})
    r = app_config.resolve()["CAPTION_SENTENCE_QUIET_SEC"]
    assert (r["value"], r["source"]) == (3.0, "config")


def test_the_environment_beats_a_saved_value(config_home, monkeypatch):
    app_config.update({"CAPTION_SENTENCE_QUIET_SEC": 3.0})
    monkeypatch.setenv("CAPTION_SENTENCE_QUIET_SEC", "4.5")
    r = app_config.resolve()["CAPTION_SENTENCE_QUIET_SEC"]
    assert (r["value"], r["source"]) == (4.5, "environment")


def test_an_empty_environment_value_does_not_lock_a_setting(config_home, monkeypatch):
    # .env.template ships `SARVAM_API_KEY=` uncommented. A copied template must
    # not shadow the key the operator saved in the app.
    monkeypatch.setenv("SARVAM_API_KEY", "")
    app_config.update({"SARVAM_API_KEY": SECRET})
    assert app_config.resolve()["SARVAM_API_KEY"]["source"] == "config"


def test_apply_writes_saved_values_and_only_saved_values(config_home):
    app_config.update({"CAPTION_SENTENCE_MAX_WAIT_SEC": 9.0, "SARVAM_KEEPALIVE": False})
    written = app_config.apply_to_environ()

    assert written == {"CAPTION_SENTENCE_MAX_WAIT_SEC": "9.0", "SARVAM_KEEPALIVE": "off"}
    assert os.environ["CAPTION_SENTENCE_MAX_WAIT_SEC"] == "9.0"
    # A default is the engine's own business: nothing is written for one.
    assert "CAPTION_SENTENCE_QUIET_SEC" not in os.environ


def test_what_apply_wrote_is_not_mistaken_for_the_environment_afterwards(config_home):
    app_config.update({"GEMINI_MODEL": "gemini-x"})
    app_config.apply_to_environ()
    r = app_config.resolve()["GEMINI_MODEL"]
    assert r["source"] == "config"
    assert not app_config.env_locked("GEMINI_MODEL")


def test_apply_twice_drops_a_value_that_is_no_longer_saved(config_home):
    app_config.update({"GEMINI_MODEL": "gemini-x"})
    app_config.apply_to_environ()
    app_config.update({"GEMINI_MODEL": None})
    app_config.apply_to_environ()
    assert "GEMINI_MODEL" not in os.environ


# ── validation, all or nothing ──────────────────────────────────────────────

def test_one_bad_value_writes_nothing_at_all(config_home):
    app_config.update({"APP_NAME": "Before"})
    before = app_config.config_path().read_bytes()

    with pytest.raises(SettingsError) as e:
        app_config.update({"APP_NAME": "After", "SARVAM_KEEPALIVE_SEC": 31})

    assert set(e.value.errors) == {"SARVAM_KEEPALIVE_SEC"}
    assert app_config.config_path().read_bytes() == before


def test_one_bad_value_stores_no_secret_either(config_home, memory_keyring):
    with pytest.raises(SettingsError):
        app_config.update({"GEMINI_API_KEY": SECRET, "PP_PORT": 0})
    assert memory_keyring.items == {}
    assert not app_config.config_path().exists()


@pytest.mark.parametrize("key, raw, message", [
    ("SARVAM_KEEPALIVE_SEC", 0, "more than 0"),
    ("SARVAM_KEEPALIVE_SEC", "30.5", "no more than 30"),
    ("RECONNECT_MIN_INTERVAL_SEC", 0.4, "at least 0.5"),
    ("CAPTION_SENTENCE_MAX_CHARS", 180.5, "whole number"),
    ("CAPTION_SENTENCE_MAX_CHARS", True, "number"),
    ("PP_PORT", "abc", "number"),
    ("CAPTION_TRANSLATOR", "gemeni", "one of"),
    ("DEFAULT_SOURCE_LANG", "xx-IN", "one of"),
    ("ACCENT_COLOR", "orange", "hex"),
    ("SARVAM_KEEPALIVE", "maybe", "on or off"),
    ("APP_NAME", "   ", "cannot be empty"),
    ("GEMINI_API_KEY", "two words", "spaces"),
    ("GEMINI_MODEL", "a\nb", "line breaks"),
])
def test_values_the_engine_would_ignore_are_refused(config_home, key, raw, message):
    _, errors = app_config.validate({key: raw})
    assert message in errors[key]


@pytest.mark.parametrize("key, raw, value", [
    ("SARVAM_KEEPALIVE_SEC", "30", 30.0),
    ("CAPTION_TRANSLATOR", "Sarvam", "sarvam"),
    ("SARVAM_RECORD_SOURCE", "on", True),
    ("SARVAM_KEEPALIVE", False, False),
    ("CAPTION_SENTENCE_MAX_CHARS", "200", 200),
    ("ACCENT_COLOR", "#abc", "#abc"),
])
def test_acceptable_values_are_normalised(config_home, key, raw, value):
    clean, errors = app_config.validate({key: raw})
    assert errors == {}
    assert clean[key] == value


def test_unknown_and_removed_keys_are_named(config_home):
    _, errors = app_config.validate({"NOPE": 1, "GCS_BUCKET": "b"})
    assert errors["NOPE"] == "is not a setting"
    assert "removed" in errors["GCS_BUCKET"]


def test_a_key_the_environment_sets_cannot_be_saved(config_home, monkeypatch):
    # Saving it would have no effect: confirmed on screen, not in use.
    monkeypatch.setenv("GEMINI_MODEL", "from-env")
    _, errors = app_config.validate({"GEMINI_MODEL": "from-ui"})
    assert "environment" in errors["GEMINI_MODEL"]


def test_null_resets_to_the_default(config_home):
    app_config.update({"GEMINI_CONTEXT_LINES": 5})
    app_config.update({"GEMINI_CONTEXT_LINES": None})
    assert app_config.resolve()["GEMINI_CONTEXT_LINES"]["source"] == "default"


def test_a_corrupt_store_is_never_overwritten_by_a_save(config_home):
    app_config.config_path().write_text("{not json", encoding="utf-8")
    with pytest.raises(StoreError):
        app_config.update({"APP_NAME": "x"})
    assert app_config.config_path().read_text(encoding="utf-8") == "{not json"
    # ...and the engine still boots on defaults.
    assert app_config.resolve()["APP_NAME"]["source"] == "default"


def test_a_hand_edited_bad_value_falls_back_to_the_default(config_home, caplog):
    app_config.config_path().write_text(json.dumps(
        {"values": {"PP_PORT": "not-a-port"}}), encoding="utf-8")
    with caplog.at_level(logging.ERROR):
        r = app_config.resolve()["PP_PORT"]
    assert (r["value"], r["source"]) == (49566, "default")
    assert "PP_PORT" in caplog.text


def test_the_store_is_written_atomically_and_leaves_no_temp_files(config_home):
    app_config.update({"APP_NAME": "One"})
    app_config.update({"APP_NAME": "Two"})
    assert json.loads(app_config.config_path().read_text())["values"]["APP_NAME"] == "Two"
    assert [p.name for p in config_home.iterdir() if p.name.endswith(".tmp")] == []


# ── secrets ─────────────────────────────────────────────────────────────────

def test_a_secret_goes_to_the_keychain_and_nowhere_else(config_home, memory_keyring):
    app_config.update({"GEMINI_API_KEY": SECRET})

    assert memory_keyring.items[(app_config.KEYRING_SERVICE, "GEMINI_API_KEY")] == SECRET
    assert SECRET not in app_config.config_path().read_text()
    assert not app_config.secrets_path().exists()
    assert json.loads(app_config.config_path().read_text())["secrets"] == {"GEMINI_API_KEY": "keyring"}


def test_the_probe_item_is_not_left_in_the_keychain(config_home, memory_keyring):
    works, _ = app_config.keyring_status()
    assert works
    assert memory_keyring.items == {}


def test_the_public_view_never_carries_a_secret(config_home, memory_keyring, monkeypatch):
    app_config.update({"GEMINI_API_KEY": SECRET, "YOUTUBE_STREAM_KEY": "yt-key-123"})
    monkeypatch.setenv("SARVAM_API_KEY", "env-secret-456")

    view = app_config.public_view()
    text = json.dumps(view)

    for value in (SECRET, "yt-key-123", "env-secret-456"):
        assert value not in text
    by_key = {s["key"]: s for s in view["settings"]}
    assert by_key["GEMINI_API_KEY"]["value"] is None
    assert by_key["GEMINI_API_KEY"]["is_set"] is True
    assert by_key["SARVAM_API_KEY"]["is_set"] is True
    assert by_key["SARVAM_API_KEY"]["source"] == "environment"


def test_no_secret_reaches_the_log(config_home, memory_keyring, caplog):
    with caplog.at_level(logging.DEBUG):
        app_config.update({"GEMINI_API_KEY": SECRET})
        app_config.apply_to_environ()
        app_config.public_view()
        with pytest.raises(SettingsError) as e:
            app_config.update({"SARVAM_API_KEY": SECRET + " x"})
    assert SECRET not in caplog.text
    assert SECRET not in str(e.value)


def test_with_no_working_keychain_secrets_go_to_a_private_file(config_home):
    # conftest installs keyring's "fail" backend for the whole suite.
    app_config.update({"SARVAM_API_KEY": SECRET})

    path = app_config.secrets_path()
    assert json.loads(path.read_text()) == {"SARVAM_API_KEY": SECRET}
    assert SECRET not in app_config.config_path().read_text()
    assert app_config.secrets_backend_label() == "file"
    if sys.platform != "win32":
        assert stat.S_IMODE(path.stat().st_mode) == 0o600


def test_a_keychain_that_accepts_and_loses_a_key_is_not_trusted(config_home, monkeypatch):
    import keyring

    lossy = MemoryKeyringThatForgets()
    old = keyring.get_keyring()
    keyring.set_keyring(lossy)
    try:
        assert app_config.keyring_status(refresh=True) == (False, "file")
        app_config.update({"SARVAM_API_KEY": SECRET})
        assert json.loads(app_config.secrets_path().read_text())["SARVAM_API_KEY"] == SECRET
    finally:
        keyring.set_keyring(old)


def MemoryKeyringThatForgets():
    import keyring.backend

    class _Forgets(keyring.backend.KeyringBackend):
        priority = 1

        def get_password(self, service, username):
            return None

        def set_password(self, service, username, password):
            pass

        def delete_password(self, service, username):
            pass

    return _Forgets()


def test_a_saved_secret_reaches_the_engine(config_home, memory_keyring):
    app_config.update({"GEMINI_API_KEY": SECRET})
    app_config.apply_to_environ()
    assert os.environ["GEMINI_API_KEY"] == SECRET
    assert app_config.secret_value("GEMINI_API_KEY") == SECRET


def test_a_saved_secret_that_cannot_be_read_back_is_reported_not_set(config_home, memory_keyring, caplog):
    app_config.update({"GEMINI_API_KEY": SECRET})
    memory_keyring.items.clear()          # someone deleted it in Keychain Access
    with caplog.at_level(logging.ERROR):
        app_config.apply_to_environ()
    assert "GEMINI_API_KEY" not in os.environ
    assert "NOT in use" in caplog.text
    by_key = {s["key"]: s for s in app_config.public_view()["settings"]}
    assert by_key["GEMINI_API_KEY"]["is_set"] is False


def test_removing_a_secret_removes_it_from_the_keychain(config_home, memory_keyring):
    app_config.update({"GEMINI_API_KEY": SECRET})
    app_config.update({"GEMINI_API_KEY": None})
    assert memory_keyring.items == {}
    assert app_config.resolve()["GEMINI_API_KEY"]["is_set"] is False


# ── what needs a restart ────────────────────────────────────────────────────

def test_a_restart_setting_marks_a_restart_pending(config_home):
    app_config.apply_to_environ()
    assert app_config.restart_pending() is False
    result = app_config.update({"CAPTION_SENTENCE_QUIET_SEC": 3.0})
    assert result["restart_required"] is True
    assert app_config.restart_pending() is True
    app_config.update({"CAPTION_SENTENCE_QUIET_SEC": None})
    assert app_config.restart_pending() is False


def test_the_sarvam_key_applies_at_the_next_start_without_a_restart(config_home):
    # sarvam_loop reads SARVAM_API_KEY from os.environ at every Start.
    app_config.apply_to_environ()
    result = app_config.update({"SARVAM_API_KEY": SECRET})
    assert result["restart_required"] is False
    assert app_config.restart_pending() is False
    assert os.environ["SARVAM_API_KEY"] == SECRET


def test_a_new_gemini_key_needs_a_restart(config_home):
    # GEMINI_API_KEY is a module constant, read once at import.
    app_config.apply_to_environ()
    app_config.update({"GEMINI_API_KEY": SECRET})
    assert app_config.restart_pending() is True


# ── first run ───────────────────────────────────────────────────────────────

def test_first_run_until_onboarding_completes(config_home):
    assert app_config.first_run() is True
    app_config.mark_onboarding_complete()
    assert app_config.first_run() is False


def test_an_install_with_a_key_in_its_env_is_not_a_first_run(config_home, monkeypatch):
    monkeypatch.setenv("SARVAM_API_KEY", "from-dotenv")
    assert app_config.first_run() is False


# ── directories ─────────────────────────────────────────────────────────────

def test_a_checkout_with_no_override_keeps_everything_where_it_always_was(monkeypatch):
    monkeypatch.delenv(app_config.DATA_DIR_ENV, raising=False)
    monkeypatch.setattr(app_config, "_data_dir_override", None)
    assert app_config.data_dir() == REPO
    assert app_config.resources_dir() == REPO
    assert app_config.log_dir() == REPO / "logs"
    assert app_config.profiles_dir() == REPO / "data" / "profiles"


def test_data_dir_override_order(monkeypatch, tmp_path):
    monkeypatch.setattr(app_config, "_data_dir_override", None)
    monkeypatch.setenv(app_config.DATA_DIR_ENV, str(tmp_path / "env"))
    assert app_config.data_dir() == tmp_path / "env"
    app_config.set_data_dir(tmp_path / "flag")
    assert app_config.data_dir() == (tmp_path / "flag").resolve()
    assert app_config.log_dir() == (tmp_path / "flag").resolve() / "logs"
    assert app_config.profiles_dir() == (tmp_path / "flag").resolve() / "profiles"


def test_a_frozen_build_uses_the_per_os_folders(monkeypatch, tmp_path):
    import platformdirs
    monkeypatch.setattr(app_config, "_data_dir_override", None)
    monkeypatch.delenv(app_config.DATA_DIR_ENV, raising=False)
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "_MEIPASS", str(tmp_path), raising=False)

    assert app_config.resources_dir() == tmp_path
    assert app_config.data_dir() == Path(platformdirs.user_data_dir("Live Captions", appauthor=False))
    assert app_config.log_dir() == Path(platformdirs.user_log_dir("Live Captions", appauthor=False))
    assert app_config.profiles_dir() == app_config.data_dir() / "profiles"


@pytest.mark.parametrize("argv, expected", [
    (["--port", "1", "--data-dir", "/x"], "/x"),
    (["serve", "--data-dir=/y"], "/y"),
    (["--port", "1"], None),
    (["--data-dir"], None),
])
def test_the_data_dir_flag_is_found_before_argparse_runs(argv, expected):
    assert app_config.data_dir_from_argv(argv) == expected


def test_a_relative_glossary_path_is_read_from_the_data_dir(config_home):
    assert app_config.resolve_data_path("g.json") == config_home / "g.json"
    assert app_config.resolve_data_path(str(config_home / "abs.json")) == config_home / "abs.json"


def test_first_run_seeds_the_glossary_once_and_never_overwrites_it(config_home):
    assert app_config.seed_data_dir() == ["glossary.json"]
    shipped = (REPO / "glossary.json").read_bytes()
    assert (config_home / "glossary.json").read_bytes() == shipped
    (config_home / "glossary.json").write_text("{}", encoding="utf-8")
    assert app_config.seed_data_dir() == []
    assert (config_home / "glossary.json").read_text() == "{}"


# ── import from an existing install ─────────────────────────────────────────

def _old_install(root: Path) -> Path:
    root.mkdir()
    (root / ".env").write_text(
        f"SARVAM_API_KEY={SECRET}\n"
        "GEMINI_API_KEY=\n"
        "CAPTION_SENTENCE_QUIET_SEC=3.0\n"
        "GCS_BUCKET=old-bucket\n"
        "CAPTION_TRANSLATOR=gemeni\n"
        "SOMETHING_ELSE=1\n", encoding="utf-8")
    (root / "rules.json").write_text(json.dumps({"version": 1, "rules": [
        {"id": "a", "pattern": "x", "replacement": "y"}]}), encoding="utf-8")
    (root / "outputs.json").write_text(json.dumps({"version": 1, "feeds": [
        {"id": "f", "label": "YT", "stream_key": "k", "target_lang": "en-IN"}]}), encoding="utf-8")
    (root / "data" / "profiles").mkdir(parents=True)
    (root / "data" / "profiles" / "hall.json").write_text("{}", encoding="utf-8")
    return root


def test_import_brings_settings_and_files_over(config_home, tmp_path):
    old = _old_install(tmp_path / "old")
    result = app_config.import_from(old)

    assert result["imported"] == ["CAPTION_SENTENCE_QUIET_SEC", "SARVAM_API_KEY"]
    assert sorted(result["copied"]) == ["outputs.json", "profiles/hall.json", "rules.json"]
    assert any(s.startswith("GCS_BUCKET") and "removed" in s for s in result["skipped"])
    assert any(s.startswith("CAPTION_TRANSLATOR") for s in result["skipped"])
    assert not any(SECRET in s for s in result["skipped"])
    assert app_config.resolve()["SARVAM_API_KEY"]["is_set"]
    assert (app_config.profiles_dir() / "hall.json").exists()
    assert app_config.restart_pending() is True


def test_import_never_overwrites_what_this_install_already_has(config_home, tmp_path):
    old = _old_install(tmp_path / "old")
    app_config.update({"CAPTION_SENTENCE_QUIET_SEC": 2.0})
    (config_home / "rules.json").write_text(json.dumps({"version": 1, "rules": [
        {"id": "mine", "pattern": "edited", "replacement": "here"}]}), encoding="utf-8")

    result = app_config.import_from(old)

    assert "CAPTION_SENTENCE_QUIET_SEC" not in result["imported"]
    assert "CAPTION_SENTENCE_QUIET_SEC (already set here)" in result["skipped"]
    assert "rules.json (already present here)" in result["skipped"]
    assert "edited" in (config_home / "rules.json").read_text()


def test_import_replaces_a_first_run_seed_nobody_has_touched(config_home, tmp_path):
    # The desktop app seeds a glossary and the starter rules on first launch,
    # BEFORE anyone imports; "only when absent" alone would always skip them.
    app_config.seed_data_dir()
    (config_home / "rules.json").write_text(
        (REPO / "rules.starter.json").read_text(encoding="utf-8"), encoding="utf-8")
    old = tmp_path / "old"
    old.mkdir()
    (old / "glossary.json").write_text('{"terms": {"a": "b"}}', encoding="utf-8")
    (old / "rules.json").write_text(json.dumps({"version": 1, "rules": [
        {"id": "a", "pattern": "x", "replacement": "y"}]}), encoding="utf-8")

    result = app_config.import_from(old)

    assert sorted(result["copied"]) == ["glossary.json", "rules.json"]
    assert json.loads((config_home / "glossary.json").read_text()) == {"terms": {"a": "b"}}


def test_import_from_a_dotenv_file(config_home, tmp_path):
    env = tmp_path / "x.env"
    env.write_text("GEMINI_MODEL=gemini-y\n", encoding="utf-8")
    assert app_config.import_from(env) == {"imported": ["GEMINI_MODEL"], "copied": [], "skipped": []}


def test_import_from_nowhere_says_so(config_home, tmp_path):
    with pytest.raises(StoreError):
        app_config.import_from(tmp_path / "missing")
    with pytest.raises(StoreError):
        app_config.import_from(config_home)


# ── the settings and the engine agree ───────────────────────────────────────
#
# Each key's module constant in live_captions.py. A setting with no constant
# is read where it is used, and is checked separately below.
CONSTANT = {
    "ACCENT_COLOR": "ACCENT_COLOR", "APP_NAME": "APP_NAME",
    "CAPTION_SENTENCE_DRAIN_SEC": "SENTENCE_DRAIN_SEC",
    "CAPTION_SENTENCE_MAX_CHARS": "SENTENCE_MAX_CHARS",
    "CAPTION_SENTENCE_MAX_WAIT_SEC": "SENTENCE_MAX_WAIT_SEC",
    "CAPTION_SENTENCE_MIN_WORDS": "SENTENCE_MIN_WORDS",
    "CAPTION_SENTENCE_MODE": "SENTENCE_MODE",
    "CAPTION_SENTENCE_QUIET_SEC": "SENTENCE_QUIET_SEC",
    "CAPTION_SOCKET_DRAIN_MAX_SEC": "SOCKET_DRAIN_MAX_SEC",
    "CAPTION_SOCKET_DRAIN_SEC": "SOCKET_DRAIN_SEC",
    "CAPTION_SPEECH": "SPEECH_SERVICE", "CAPTION_TRANSLATOR": "TRANSLATOR",
    "DEFAULT_SOURCE_LANG": "DEFAULT_SOURCE_LANG", "DEFAULT_TARGET_LANG": "DEFAULT_TARGET_LANG",
    "GEMINI_CONTEXT_LINES": "GEMINI_CONTEXT_LINES",
    "GEMINI_HEDGE_SEC": "GEMINI_HEDGE_SEC",
    "TRANSLATE_KEEP_UP": "KEEP_UP",
    "GEMINI_BACKOFF_AFTER": "GEMINI_BACKOFF_AFTER", "GEMINI_BACKOFF_SEC": "GEMINI_BACKOFF_SEC",
    "GEMINI_LIVE_COMPRESSION": "_GEMINI_LIVE_COMPRESSION",
    "GEMINI_LIVE_DRAIN_SEC": "_GEMINI_LIVE_DRAIN_SEC",
    "GEMINI_LIVE_ECHO_TARGET": "_GEMINI_LIVE_ECHO_TARGET",
    "GEMINI_LIVE_FLUSH_MAX_SEC": "_GEMINI_LIVE_FLUSH_MAX_SEC",
    "GEMINI_LIVE_FLUSH_MIN_SEC": "_GEMINI_LIVE_FLUSH_MIN_SEC",
    "GEMINI_LIVE_GOAWAY_MARGIN_SEC": "_GEMINI_LIVE_GOAWAY_MARGIN_SEC",
    "GEMINI_LIVE_HEARTBEAT_SEC": "_GEMINI_LIVE_HEARTBEAT_SEC",
    "GEMINI_LIVE_IDLE_CUT_SEC": "_GEMINI_LIVE_IDLE_CUT_SEC",
    "GEMINI_LIVE_MODE": "GEMINI_LIVE_MODE", "GEMINI_LIVE_MODEL": "GEMINI_LIVE_MODEL",
    "GEMINI_LIVE_ROTATE_GRACE_SEC": "_GEMINI_LIVE_ROTATE_GRACE_SEC",
    "GEMINI_LIVE_ROTATE_RETRY_SEC": "_GEMINI_LIVE_ROTATE_RETRY_SEC",
    "GEMINI_LIVE_ROTATE_SEC": "_GEMINI_LIVE_ROTATE_SEC",
    "GEMINI_LIVE_SETUP_TIMEOUT_SEC": "_GEMINI_LIVE_SETUP_TIMEOUT_SEC",
    "GEMINI_MAX_OUTPUT_TOKENS": "GEMINI_MAX_OUTPUT_TOKENS",
    "GEMINI_MODEL": "GEMINI_MODEL", "GEMINI_TIMEOUT_SEC": "GEMINI_TIMEOUT_SEC",
    "HEALTHY_SESSION_SEC": "HEALTHY_SESSION_SEC",
    "PP_HOST": "PP_HOST", "PP_PORT": "PP_PORT",
    "RECONNECT_MIN_INTERVAL_SEC": "RECONNECT_MIN_INTERVAL_SEC",
    "SARVAM_KEEPALIVE": "KEEPALIVE_ENABLED", "SARVAM_KEEPALIVE_SEC": "KEEPALIVE_SEC",
    "SARVAM_RECORD_SOURCE": "RECORD_SOURCE_TEXT",
    "SARVAM_WS_PING_INTERVAL_SEC": "WS_PING_INTERVAL_SEC",
    "SARVAM_WS_PING_TIMEOUT_SEC": "WS_PING_TIMEOUT_SEC",
}
# Read where they are used rather than into a constant.
NOT_CONSTANTS = {"SARVAM_API_KEY", "GEMINI_API_KEY", "YOUTUBE_STREAM_KEY",
                 "CAPTION_INTERRUPT_PRESSES", "CAPTION_GLOSSARY", "ALLOW_REMOTE_ADMIN"}
# Read by the engine but not settings: the OS's, or the ones that locate the
# store and the log themselves.
NOT_SETTINGS = {"LOCALAPPDATA"}

_PROBE = r"""
import importlib, json, os, sys
import dotenv
dotenv.load_dotenv = lambda *a, **k: False   # a developer's .env is not the engine's default
sys.path.insert(0, {repo!r})
import live_captions as lc
CONSTANT = {constant!r}
cases = {cases!r}
for name, env in cases:
    for k in {keys!r}:
        os.environ.pop(k, None)
    os.environ.update(env)
    importlib.reload(lc)
    out = {{k: getattr(lc, attr) for k, attr in CONSTANT.items()}}
    out["GEMINI_API_KEY"] = lc.GEMINI_API_KEY
    out["GLOSSARY_PATH"] = lc.GLOSSARY_PATH
    out["SARVAM_API_KEY"] = os.environ.get("SARVAM_API_KEY")
    print("RESULT " + name + " " + json.dumps(out))
"""


def _probe_engine(tmp_path, cases, data_dir=None) -> dict:
    """Import live_captions in a clean process once per case and return each
    constant it read. A clean process because the constants are read at import
    and this suite's own process has them pinned by conftest."""
    env = {k: v for k, v in os.environ.items() if k not in SETTING}
    env[app_config.DATA_DIR_ENV] = str(data_dir or tmp_path / "empty-data")
    env["PYTHON_KEYRING_BACKEND"] = "keyring.backends.fail.Keyring"
    script = _PROBE.format(repo=str(REPO), constant=CONSTANT, cases=cases, keys=list(SETTING))
    done = subprocess.run([sys.executable, "-c", script], cwd=tmp_path, env=env,
                          capture_output=True, text=True, timeout=300)
    assert done.returncode == 0, done.stderr[-3000:]
    results = {}
    for line in done.stdout.splitlines():
        if line.startswith("RESULT "):
            _, name, payload = line.split(" ", 2)
            results[name] = json.loads(payload)
    return results


def test_every_env_var_the_engine_reads_is_a_setting_and_vice_versa():
    source = (REPO / "live_captions.py").read_text(encoding="utf-8")
    read = set(re.findall(
        r'(?:os\.environ\.get|os\.getenv|_env_float|_env_choice)\(\s*"([A-Z][A-Z0-9_]+)"', source))
    read |= set(re.findall(r'os\.environ\[\s*"([A-Z][A-Z0-9_]+)"\s*\]', source))
    read -= NOT_SETTINGS
    assert read == set(SETTING), (
        f"read by live_captions.py but not in app_config.SETTINGS: {sorted(read - set(SETTING))}; "
        f"in SETTINGS but never read: {sorted(set(SETTING) - read)}")
    assert set(CONSTANT) | NOT_CONSTANTS == set(SETTING)


def test_every_default_is_what_the_engine_does_with_nothing_set(tmp_path):
    engine = _probe_engine(tmp_path, [("defaults", {})])["defaults"]
    for key, attr in CONSTANT.items():
        assert engine[key] == SETTING[key].default, f"{key}: engine {engine[key]!r}, settings {SETTING[key].default!r}"
    assert engine["GEMINI_API_KEY"] == ""
    assert Path(engine["GLOSSARY_PATH"]).name == SETTING["CAPTION_GLOSSARY"].default


def test_the_bounds_are_the_engines_bounds(tmp_path):
    cases = [
        ("keepalive_at_max", {"SARVAM_KEEPALIVE_SEC": "30"}),
        ("keepalive_past_max", {"SARVAM_KEEPALIVE_SEC": "30.5"}),
        ("keepalive_zero", {"SARVAM_KEEPALIVE_SEC": "0"}),
        ("reconnect_under_floor", {"RECONNECT_MIN_INTERVAL_SEC": "0.4"}),
        ("translator_typo", {"CAPTION_TRANSLATOR": "gemeni"}),
        ("speech_typo", {"CAPTION_SPEECH": "gemnii"}),
        ("lang_typo", {"DEFAULT_SOURCE_LANG": "xx-IN"}),
    ]
    engine = _probe_engine(tmp_path, cases)

    def accepted(key, raw):
        return app_config.coerce(SETTING[key], raw)[1] is None

    # Accepted by both...
    assert engine["keepalive_at_max"]["SARVAM_KEEPALIVE_SEC"] == 30.0
    assert accepted("SARVAM_KEEPALIVE_SEC", "30")
    # ...and where the engine falls back, the settings refuse.
    assert engine["keepalive_past_max"]["SARVAM_KEEPALIVE_SEC"] == 20.0
    assert not accepted("SARVAM_KEEPALIVE_SEC", "30.5")
    assert engine["keepalive_zero"]["SARVAM_KEEPALIVE_SEC"] == 20.0
    assert not accepted("SARVAM_KEEPALIVE_SEC", "0")
    assert engine["reconnect_under_floor"]["RECONNECT_MIN_INTERVAL_SEC"] == 0.5
    assert not accepted("RECONNECT_MIN_INTERVAL_SEC", "0.4")
    assert engine["translator_typo"]["CAPTION_TRANSLATOR"] == "gemini"
    assert not accepted("CAPTION_TRANSLATOR", "gemeni")
    assert engine["speech_typo"]["CAPTION_SPEECH"] == "sarvam"
    assert not accepted("CAPTION_SPEECH", "gemnii")
    assert engine["lang_typo"]["DEFAULT_SOURCE_LANG"] == "en-IN"
    assert not accepted("DEFAULT_SOURCE_LANG", "xx-IN")


def _a_non_default(s) -> object:
    if s.type == "bool":
        return not s.default
    if s.type == "enum":
        return next(c for c, _ in s.choices if c != s.default)
    if s.type == "int":
        return s.default + 1
    if s.type == "float":
        return s.default + 1.5
    if s.type == "color":
        return "#123456"
    if s.type == "path":
        return "elsewhere.json"
    return f"test-{s.key.lower()}"


def test_every_saved_value_reaches_the_engine_as_saved(tmp_path):
    """The round trip the desktop app depends on: save in the store, start the
    engine, read the constant. Catches a value written in a form the engine
    cannot parse, which would otherwise read as saved and do nothing."""
    data = tmp_path / "data"
    data.mkdir()
    values = {s.key: _a_non_default(s) for s in SETTINGS
              if not s.secret and s.key not in NOT_CONSTANTS}
    (data / "config.json").write_text(json.dumps({
        "values": {**values, "CAPTION_GLOSSARY": "elsewhere.json"},
        "secrets": {"GEMINI_API_KEY": "file", "SARVAM_API_KEY": "file"}}), encoding="utf-8")
    (data / "secrets.json").write_text(json.dumps(
        {"GEMINI_API_KEY": "gem-secret", "SARVAM_API_KEY": "sarvam-secret"}), encoding="utf-8")

    engine = _probe_engine(tmp_path, [("saved", {})], data_dir=data)["saved"]

    for key, value in values.items():
        assert engine[key] == value, f"{key}: saved {value!r}, engine read {engine[key]!r}"
    assert engine["GEMINI_API_KEY"] == "gem-secret"
    assert engine["SARVAM_API_KEY"] == "sarvam-secret"
    assert engine["GLOSSARY_PATH"] == str(data / "elsewhere.json")


def test_the_language_list_matches_the_engines():
    import live_captions as lc
    assert [c for c, _ in app_config.LANGUAGES] == [c for c, _ in lc.SARVAM_LANGS]


def test_the_settings_read_where_they_are_used_have_matching_defaults(monkeypatch):
    import live_captions as lc
    source = (REPO / "live_captions.py").read_text(encoding="utf-8")
    assert f'os.environ.get("CAPTION_INTERRUPT_PRESSES", "{SETTING["CAPTION_INTERRUPT_PRESSES"].default}")' in source
    monkeypatch.delenv("ALLOW_REMOTE_ADMIN", raising=False)
    assert lc._remote_admin_allowed() is SETTING["ALLOW_REMOTE_ADMIN"].default
    for raw in ("on", "yes", "1"):
        monkeypatch.setenv("ALLOW_REMOTE_ADMIN", raw)
        assert lc._remote_admin_allowed() is True
        assert app_config.coerce(SETTING["ALLOW_REMOTE_ADMIN"], raw)[0] is True


def test_every_setting_is_described_for_the_ui():
    groups = {g["id"] for g in app_config.GROUPS}
    for s in SETTINGS:
        assert s.type in app_config.TYPES, s.key
        assert s.group in groups, s.key
        assert s.label and s.help, s.key
        assert s.applies in ("restart", "session"), s.key
        if s.type == "enum":
            assert s.default in [c for c, _ in s.choices], s.key
        if s.default is not None and not s.secret:
            assert app_config.coerce(s, s.default)[1] is None, f"{s.key}: default fails its own validation"


def test_the_warnings_that_matter_survive_in_the_help():
    assert "re-opens a live fault" in SETTING["CAPTION_SENTENCE_MAX_CHARS"].help
    assert "untested" in SETTING["CAPTION_SPEECH"].help.lower()
    for s in SETTINGS:
        if s.key.startswith("GEMINI_LIVE_"):
            assert "untested" in s.help, s.key
    assert "free tier" in SETTING["GEMINI_API_KEY"].help
