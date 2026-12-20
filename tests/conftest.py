"""The package lives in src/ (hatch layout) and is not installed into the shared
Datacore venv, so `from datacortex...` failed at collection when the tests ran
from the module folder. Put src/ on the path, as an installed package would."""
import sys
from pathlib import Path

_SRC = Path(__file__).resolve().parent.parent / "src"
if str(_SRC) not in sys.path:
    sys.path.insert(0, str(_SRC))

_LIB = Path(__file__).resolve().parent.parent / "lib"
if str(_LIB) not in sys.path:
    sys.path.insert(0, str(_LIB))

# Installation-level evals share the existing core and dev fixture harnesses.
_CORE = Path(__file__).resolve().parents[3] / "lib"
sys.path.extend([str(_CORE / "tests"), str(_CORE.parent / "modules/dev/tests")])
