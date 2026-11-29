"""CAPTION_INPUT_CHANNELS: which inputs of a multi-input device a capture
listens to.

At Stanmore the desk's live mix reaches a Scarlett 4i4 on inputs 3/4 and
input 1 is empty, so a capture that only ever read the first channel heard
silence. These tests hold the parsing, the fallback when a device has fewer
inputs than asked for, the mono mix, and that the default still opens one
channel exactly as before.
"""

from __future__ import annotations

import logging
import types

import numpy as np
import pytest

import live_captions as lc


# ── parsing ──────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("raw, want", [
    ("", [1]),
    (None, [1]),
    ("   ", [1]),
    ("3,4", [3, 4]),
    ("3, 4", [3, 4]),
    ("3 4", [3, 4]),
    ("2", [2]),
    ("4,3", [4, 3]),
    ("3,3,4", [3, 4]),
])
def test_parse(raw, want):
    assert lc.parse_input_channels(raw) == want


@pytest.mark.parametrize("raw", ["0", "-1", "a", "3,x", "3.5", "L,R"])
def test_parse_rejects(raw):
    with pytest.raises(ValueError):
        lc.parse_input_channels(raw)


def test_bad_env_value_falls_back_to_input_1_and_says_so(monkeypatch, caplog):
    monkeypatch.setenv(lc.INPUT_CHANNELS_ENV, "three,four")
    with caplog.at_level(logging.ERROR, logger=lc.log.name):
        assert lc.requested_input_channels() == [1]
    assert lc.INPUT_CHANNELS_ENV in caplog.text


# ── planning against the device ─────────────────────────────────────────────

def test_plan_opens_wide_enough_for_the_highest_input():
    assert lc.input_channel_plan([3, 4], 6) == (4, [2, 3])


def test_plan_trusts_the_request_when_the_driver_will_not_say():
    assert lc.input_channel_plan([3, 4], None) == (4, [2, 3])


def test_plan_drops_inputs_the_device_lacks(caplog):
    with caplog.at_level(logging.ERROR, logger=lc.log.name):
        assert lc.input_channel_plan([2, 3], 2) == (2, [1])
    assert "no input 3" in caplog.text


def test_plan_falls_back_to_input_1_when_none_exist(caplog):
    # A stereo USB dongle with the Scarlett's setting left in .env: open it
    # on input 1 rather than fail to open at all.
    with caplog.at_level(logging.ERROR, logger=lc.log.name):
        assert lc.input_channel_plan([3, 4], 2) == (1, [0])
    assert "input 1 instead" in caplog.text


# ── what the stream is opened with ──────────────────────────────────────────

class _Sd:
    def __init__(self, inputs):
        self.inputs, self.asked = inputs, 0

    def query_devices(self, dev=None, kind=None):
        self.asked += 1
        return {"max_input_channels": self.inputs}


def test_default_opens_one_channel_and_asks_the_driver_nothing(monkeypatch):
    monkeypatch.delenv(lc.INPUT_CHANNELS_ENV, raising=False)
    sd = _Sd(6)
    assert lc.capture_channels(sd, 0) == (1, [0])
    assert sd.asked == 0


def test_configured_inputs_on_a_scarlett(monkeypatch):
    monkeypatch.setenv(lc.INPUT_CHANNELS_ENV, "3,4")
    assert lc.capture_channels(_Sd(6), 0) == (4, [2, 3])


def test_a_driver_that_errors_is_treated_as_unknown(monkeypatch):
    monkeypatch.setenv(lc.INPUT_CHANNELS_ENV, "3,4")
    sd = types.SimpleNamespace(query_devices=lambda *a, **k: (_ for _ in ()).throw(RuntimeError()))
    assert lc.capture_channels(sd, 0) == (4, [2, 3])


# ── the mono mix ─────────────────────────────────────────────────────────────

def test_mono_of_one_column_is_that_column():
    block = np.array([[0.1, 0.2, 0.3, 0.4]] * 3, dtype="float32")
    assert np.allclose(lc.mono_of(block, [2]), 0.3)


def test_mono_of_two_columns_is_their_average():
    block = np.array([[0.0, 0.9, 0.2, 0.4],
                      [0.0, 0.9, -0.2, -0.4]], dtype="float32")
    out = lc.mono_of(block, [2, 3])
    assert out.dtype == np.float32
    assert np.allclose(out, [0.3, -0.3])


def test_empty_inputs_1_and_2_do_not_dilute_the_mix():
    # The fault this exists for: input 1 silent, the mix on 3/4.
    block = np.zeros((800, 4), dtype="float32")
    block[:, 2] = block[:, 3] = 0.5
    assert float(np.abs(lc.mono_of(block, [0])).max()) == 0.0
    assert float(np.abs(lc.mono_of(block, [2, 3])).max()) == pytest.approx(0.5)
