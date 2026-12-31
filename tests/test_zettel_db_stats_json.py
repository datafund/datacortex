"""Tests for zettel_db.py stats --json CLI option (P0d)."""

import json
import subprocess
import sys
from pathlib import Path

import zettel_db

ZETTEL_DB = Path(__file__).resolve().parents[1] / "lib" / "zettel_db.py"


def test_stats_json_flag_outputs_valid_json(tmp_path):
    (tmp_path / ".datacore").mkdir()
    (tmp_path / "0-personal" / ".datacore").mkdir(parents=True)
    # Initialize an isolated DB under tmp_path
    env = {"DATACORE_ROOT": str(tmp_path), "PATH": "/usr/bin:/bin"}
    init_res = subprocess.run(
        [sys.executable, str(ZETTEL_DB), "init", "--space", "personal"],
        capture_output=True, text=True, env=env, timeout=30,
    )
    assert init_res.returncode == 0, init_res.stderr

    stats_res = subprocess.run(
        [sys.executable, str(ZETTEL_DB), "stats", "--space", "personal", "--json"],
        capture_output=True, text=True, env=env, timeout=30,
    )
    assert stats_res.returncode == 0, stats_res.stderr
    payload = json.loads(stats_res.stdout)
    assert payload["total_files"] == 0
    assert payload["total_links"] == 0
    assert "resolved_links" in payload
    assert "unresolved_targets" in payload
