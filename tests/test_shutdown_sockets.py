"""A stop with surfaces connected is as prompt as one with none.

vMix's overlay holds a /ws all day, and so does the operator page. aiohttp's
cleanup waits for every handler still inside `async for _ in ws`, up to its
shutdown timeout (60 s by default), so Quit, an update install and
stop-captions used to hang for up to a minute, or end in a kill.
"""

from __future__ import annotations

import asyncio
import time

import aiohttp
import pytest
from aiohttp import web

import live_captions as lc

pytestmark = pytest.mark.filterwarnings("ignore::aiohttp.web_exceptions.NotAppKeyWarning")


async def _serve_ws():
    app = web.Application()
    app["broadcaster"] = lc.Broadcaster()
    app["state"] = {"caption_task": None}
    app.router.add_get("/ws", lc.handle_ws)
    runner = lc._make_runner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    return app, runner, runner.addresses[0][1]


async def test_stopping_with_a_surface_connected_says_going_away_and_does_not_wait():
    app, runner, port = await _serve_ws()
    async with aiohttp.ClientSession() as session:
        ws = await session.ws_connect(f"http://127.0.0.1:{port}/ws")
        await ws.receive(timeout=5)            # the snapshot: it is really connected
        assert len(app["broadcaster"]._clients) == 1

        async def surface():                   # reads, as a browser does
            async for _ in ws:
                pass
        reader = asyncio.create_task(surface())

        t0 = time.monotonic()
        await runner.cleanup()
        took = time.monotonic() - t0
        await asyncio.wait_for(reader, timeout=5)

    assert took < 1.0, f"cleanup took {took:.1f}s with a surface connected"
    assert ws.close_code == aiohttp.WSCloseCode.GOING_AWAY


async def test_a_surface_that_never_answers_still_cannot_hold_the_stop():
    _, runner, port = await _serve_ws()
    async with aiohttp.ClientSession() as session:
        ws = await session.ws_connect(f"http://127.0.0.1:{port}/ws")
        await ws.receive(timeout=5)
        t0 = time.monotonic()
        await runner.cleanup()                 # nothing reads the close frame
        took = time.monotonic() - t0
    # The per-socket close wait (1 s), under the 3 s backstop.
    assert took < 2.0, f"cleanup took {took:.1f}s"


async def test_close_all_with_nothing_open_is_a_no_op():
    assert await lc.Broadcaster().close_all() == 0


def test_the_runner_has_a_short_backstop():
    runner = lc._make_runner(web.Application())
    assert runner._shutdown_timeout == lc.RUNNER_SHUTDOWN_TIMEOUT_SEC <= 5
