"""The engine's version, and the commit it was built from.

`VERSION` is rewritten by `scripts/bump-version.mjs`, which matches the exact
line format below. Keep it a single double-quoted literal on one line.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

VERSION = "1.0.0"

_commit_cache: "str | None" = None


def _resources_dir() -> Path:
    meipass = getattr(sys, "_MEIPASS", None)
    if getattr(sys, "frozen", False) and meipass:
        return Path(meipass)
    return Path(__file__).resolve().parent


def commit() -> str:
    """Short commit hash: from `build_info.json` in a built engine, from git in
    a source checkout, else "unknown". Never raises."""
    global _commit_cache
    if _commit_cache is not None:
        return _commit_cache
    found = "unknown"
    info = _resources_dir() / "build_info.json"
    try:
        data = json.loads(info.read_text(encoding="utf-8"))
        value = str(data.get("commit") or "").strip()
        if value:
            found = value
    except (OSError, ValueError, AttributeError):
        pass
    if found == "unknown" and not getattr(sys, "frozen", False):
        try:
            out = subprocess.run(
                ["git", "rev-parse", "--short", "HEAD"],
                cwd=Path(__file__).resolve().parent,
                capture_output=True, text=True, timeout=5,
            )
            if out.returncode == 0 and out.stdout.strip():
                found = out.stdout.strip()
        except (OSError, subprocess.SubprocessError):
            pass
    _commit_cache = found
    return found
