#!/usr/bin/env python3
"""Compatibility forwarding shim — canonical hook lives in .datacore/lib/hooks/plur_inject_wrapper.py."""
import os
import runpy
import sys
from pathlib import Path

_CORE_LIB = next(
    (p / ".datacore" / "lib" for p in Path(__file__).resolve().parents if (p / ".datacore" / "lib").is_dir()),
    Path(__file__).resolve().parents[4] / "lib",
)
_TARGET = _CORE_LIB / "hooks" / "plur_inject_wrapper.py"
if str(_CORE_LIB) not in sys.path:
    sys.path.insert(0, str(_CORE_LIB))
if __name__ == "__main__":
    runpy.run_path(str(_TARGET), run_name="__main__")
