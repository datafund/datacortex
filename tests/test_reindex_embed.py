"""Tests for chaining incremental embeddings into reindex_all_spaces.py (P0a)."""

import os
from unittest.mock import MagicMock

import reindex_all_spaces


def test_main_runs_embed_after_successful_reindex(monkeypatch):
    calls = []

    monkeypatch.setattr(reindex_all_spaces, "discover", lambda: ["personal"])

    def fake_run(cmd, cwd=None, env=None):
        calls.append((cmd, env))
        res = MagicMock()
        res.returncode = 0
        return res

    monkeypatch.setattr(reindex_all_spaces.subprocess, "run", fake_run)

    rc = reindex_all_spaces.main([])
    assert rc == 0
    assert len(calls) == 2
    assert "zettel_processor.py" in " ".join(calls[0][0])
    assert "datacortex" in calls[1][0] and "embed" in calls[1][0]
    assert "--space" in calls[1][0] and "personal" in calls[1][0]
    assert calls[1][1]["HF_HUB_OFFLINE"] == "1"
    assert calls[1][1]["TRANSFORMERS_OFFLINE"] == "1"


def test_main_no_embed_flag_skips_embedding_step(monkeypatch):
    calls = []

    monkeypatch.setattr(reindex_all_spaces, "discover", lambda: ["personal"])

    def fake_run(cmd, cwd=None, env=None):
        calls.append(cmd)
        res = MagicMock()
        res.returncode = 0
        return res

    monkeypatch.setattr(reindex_all_spaces.subprocess, "run", fake_run)

    rc = reindex_all_spaces.main(["--no-embed"])
    assert rc == 0
    assert len(calls) == 1
    assert "zettel_processor.py" in " ".join(calls[0])


def test_main_skips_embed_when_reindex_fails(monkeypatch):
    calls = []

    monkeypatch.setattr(reindex_all_spaces, "discover", lambda: ["personal"])

    def fake_run(cmd, cwd=None, env=None):
        calls.append(cmd)
        res = MagicMock()
        res.returncode = 1
        return res

    monkeypatch.setattr(reindex_all_spaces.subprocess, "run", fake_run)

    rc = reindex_all_spaces.main([])
    assert rc == 1
    assert len(calls) == 1
