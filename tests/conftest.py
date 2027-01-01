"""Ensure module lib/ and installation eval harnesses are importable during pytest collection."""
import sys
from pathlib import Path

_LIB = Path(__file__).resolve().parent.parent / "lib"
if str(_LIB) not in sys.path:
    sys.path.insert(0, str(_LIB))

# Installation-level evals share the existing core and dev fixture harnesses.
_CORE = Path(__file__).resolve().parents[3] / "lib"
sys.path.extend([str(_CORE / "tests"), str(_CORE.parent / "modules/dev/tests")])
