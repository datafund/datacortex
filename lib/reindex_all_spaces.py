#!/usr/bin/env python3
"""Nightly search reindex for EVERY space, not one.

The reindex job ran `zettel_processor.py --full-process --space personal`, so
every other space's search index stopped at 2026-09-19 (found 2026-09-26).
This runs the same full process per discovered space (zettel_db.SPACES), keeps
going when one space fails, prints one line per space, and exits 1 if any
space failed so the job's contract sees it.

Usage: reindex_all_spaces.py   (flags are passed through to each run)
"""
from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

LIB = Path(__file__).resolve().parent
PASS_THROUGH = ["--no-stubs", "--no-backlinks"]


def _datacore_root() -> Path:
    env_root = os.environ.get("DATACORE_ROOT")
    if env_root:
        return Path(env_root).expanduser().resolve()
    for parent in Path(__file__).resolve().parents:
        if (parent / ".datacore" / "lib").is_dir():
            return parent
    return LIB.parents[3]


def discover() -> list[str]:
    root = _datacore_root()
    for p in (LIB, root / ".datacore" / "lib"):
        s = str(p)
        if s not in sys.path:
            sys.path.insert(0, s)
    from zettel_db import SPACES
    return list(SPACES)


def index_space(space: str, extra: list[str] | None = None) -> int:
    cmd = [sys.executable, str(LIB / "zettel_processor.py"), "--full-process", "--space", space,
           *(extra if extra is not None else PASS_THROUGH)]
    return subprocess.run(cmd, cwd=_datacore_root()).returncode


def embed_space(space: str) -> int:
    """Run incremental embeddings for a space after reindex (offline-only)."""
    mod_root = LIB.parent
    env = os.environ.copy()
    env.setdefault("HF_HUB_OFFLINE", "1")
    env.setdefault("TRANSFORMERS_OFFLINE", "1")
    extra_py = f"{mod_root / 'src'}:{LIB}"
    env["PYTHONPATH"] = f"{extra_py}:{env['PYTHONPATH']}" if env.get("PYTHONPATH") else extra_py
    cmd = [sys.executable, "-m", "datacortex", "embed", "--space", space]
    return subprocess.run(cmd, cwd=_datacore_root(), env=env).returncode


def main(argv: list[str]) -> int:
    skip_embed = "--no-embed" in argv
    pass_args = [a for a in argv if a != "--no-embed"]
    failed = []
    for space in discover():
        rc = index_space(space) if not pass_args else index_space(space, pass_args)
        print(f"reindex {space}: {'ok' if rc == 0 else f'FAILED rc={rc}'}", flush=True)
        if rc != 0:
            failed.append(space)
            continue
        if not skip_embed:
            erc = embed_space(space)
            print(f"embed {space}: {'ok' if erc == 0 else f'FAILED rc={erc}'}", flush=True)
            if erc != 0:
                failed.append(f"{space}:embed")
    print(f"reindex: {len(failed)} space(s) failed" + (f": {', '.join(failed)}" if failed else ""))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
