"""Compatibility forwarding shim — canonical module lives in .datacore/lib/knowledge_lint.py."""
import importlib.util
import sys
from pathlib import Path

_CORE_LIB = next(
    (p / ".datacore" / "lib" for p in Path(__file__).resolve().parents if (p / ".datacore" / "lib").is_dir()),
    Path(__file__).resolve().parents[3] / "lib",
)
if str(_CORE_LIB) not in sys.path:
    sys.path.insert(0, str(_CORE_LIB))
_spec = importlib.util.spec_from_file_location("_core_knowledge_lint", _CORE_LIB / "knowledge_lint.py")
_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_mod)
globals().update({k: v for k, v in vars(_mod).items() if not k.startswith("__")})
if __name__ == "__main__":
    sys.exit(_mod.main())
