"""The mDNS advert is optional: it must never take the server down.

The first CI run on a macOS runner crashed the engine right after its ready
line. The runner's hostname made the instance name 70 bytes, zeroconf refused
it, and the exception escaped main(). A hall PC with a long name would have
done the same in front of the congregation.
"""
import socket

import pytest
from zeroconf import ServiceInfo

import live_captions as lc

LONG_HOST = "iad20-gt1019-6088f9a4-85e6-40f4-a487-4e0d0827b747-0E6134EADA69"


@pytest.mark.parametrize("hostname", [
    LONG_HOST,
    LONG_HOST + ".example.internal",
    "HALL-PC",
    "HALL-PC.local",
    "मंदिर-पीसी-" + "x" * 80,
    "under_score host",
    "",
])
def test_names_are_within_dns_limits_and_zeroconf_accepts_them(hostname):
    instance, server = lc._mdns_names(hostname)
    assert len(instance.encode("utf-8")) <= 63
    assert server.endswith(".local.")
    assert len(server[: -len(".local.")]) <= 63
    # The same validation that crashed the runner.
    ServiceInfo(
        type_=lc.CAPTIONS_SERVICE_TYPE,
        name=f"{instance}.{lc.CAPTIONS_SERVICE_TYPE}",
        addresses=[socket.inet_aton("127.0.0.1")],
        port=8765,
        server=server,
    )


def test_a_short_hostname_is_used_as_is():
    assert lc._mdns_names("HALL-PC.lan") == ("captions-HALL-PC", "HALL-PC.local.")


def test_shortened_names_stay_distinct():
    a, _ = lc._mdns_names(LONG_HOST)
    b, _ = lc._mdns_names(LONG_HOST[:-1] + "Z")
    assert a != b


async def test_a_refused_name_is_a_warning_not_a_crash(monkeypatch, caplog):
    monkeypatch.setattr(lc, "_detect_local_ip", lambda: "127.0.0.1")
    monkeypatch.setattr(lc, "_mdns_names",
                        lambda _h: ("captions-" + "x" * 80, "host.local."))
    assert await lc.register_mdns_service(8765) is None
    assert "mDNS: registration failed" in caplog.text


async def test_no_usable_interface_is_a_warning_not_a_crash(monkeypatch, caplog):
    def no_ip():
        raise OSError("no network")
    monkeypatch.setattr(lc, "_detect_local_ip", no_ip)
    assert await lc.register_mdns_service(8765) is None
    assert "mDNS: registration failed" in caplog.text
