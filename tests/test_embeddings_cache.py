"""Tests for embedding cache batching, stale detection, and orphan pruning (P0a)."""

import sqlite3
from unittest.mock import patch

import numpy as np
import pytest

from datacortex.ai import cache, embeddings


@pytest.fixture
def space_db(tmp_path):
    """Create a minimal space DB with files and embeddings tables."""
    db_path = tmp_path / "knowledge.db"
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    conn.execute("""
        CREATE TABLE files (
            id TEXT PRIMARY KEY,
            title TEXT,
            content TEXT
        )
    """)
    conn.commit()
    cache.init_embeddings_table(conn)
    return db_path, conn


def test_save_embeddings_batch_saves_all_rows_with_metadata(space_db):
    _, conn = space_db
    v1 = np.ones(8, dtype=np.float32)
    v2 = np.full(8, 2.0, dtype=np.float32)

    written = cache.save_embeddings_batch(
        conn,
        [
            ("doc-1", v1, "test-model", "hash1"),
            ("doc-2", v2, "test-model", "hash2"),
        ],
    )
    assert written == 2

    rows = conn.execute(
        "SELECT file_id, model, content_hash, created_at FROM embeddings ORDER BY file_id"
    ).fetchall()
    assert len(rows) == 2
    assert rows[0]["file_id"] == "doc-1"
    assert rows[0]["model"] == "test-model"
    assert rows[0]["created_at"]
    assert np.allclose(cache.get_cached_embedding(conn, "doc-2"), v2)
    conn.close()


def test_prune_orphan_embeddings_removes_deleted_file_ids(space_db):
    _, conn = space_db
    conn.execute("INSERT INTO files VALUES ('live-1', 'Live', 'hello')")
    conn.commit()

    vec = np.ones(4, dtype=np.float32)
    cache.save_embedding(conn, "live-1", vec, "m", "h1")
    cache.save_embedding(conn, "orphan-old-id", vec, "m", "h2")
    cache.save_embedding(conn, "", vec, "m", "h3")

    removed = cache.prune_orphan_embeddings(conn)
    assert removed == 2
    remaining = [r[0] for r in conn.execute("SELECT file_id FROM embeddings").fetchall()]
    assert remaining == ["live-1"]
    conn.close()


def test_get_stale_embeddings_detects_missing_and_changed(space_db):
    _, conn = space_db
    vec = np.ones(4, dtype=np.float32)
    h_unchanged = embeddings.compute_content_hash("A", "body a")
    cache.save_embedding(conn, "a", vec, "m", h_unchanged)
    cache.save_embedding(conn, "b", vec, "m", "outdated-hash")

    files = [
        {"id": "a", "title": "A", "content": "body a"},
        {"id": "b", "title": "B", "content": "body b new"},
        {"id": "c", "title": "C", "content": "body c"},
    ]
    stale = cache.get_stale_embeddings(conn, files)
    assert set(stale) == {"b", "c"}
    conn.close()


def test_compute_embeddings_for_space_prunes_orphans_and_caches(space_db, monkeypatch):
    db_path, conn = space_db
    conn.execute("INSERT INTO files VALUES ('f1', 'Title 1', 'Body 1')")
    conn.execute("INSERT INTO files VALUES ('f2', 'Title 2', 'Body 2')")
    conn.commit()
    # Seed an orphan row from an old file_id scheme
    cache.save_embedding(conn, "stale-orphan", np.zeros(4, dtype=np.float32), "old", "x")
    conn.close()

    def _connect(_space):
        c = sqlite3.connect(db_path)
        c.row_factory = sqlite3.Row
        return c

    monkeypatch.setattr(embeddings, "get_connection", _connect)

    calls = []

    def fake_embed(docs):
        calls.append([d["id"] for d in docs])
        return {d["id"]: np.ones(4, dtype=np.float32) for d in docs}

    with patch.object(embeddings, "embed_documents", side_effect=fake_embed):
        res1 = embeddings.compute_embeddings_for_space("personal")
        assert set(res1.keys()) == {"f1", "f2"}
        assert len(calls) == 1

        # Second run should hit cache and not re-embed
        res2 = embeddings.compute_embeddings_for_space("personal")
        assert set(res2.keys()) == {"f1", "f2"}
        assert len(calls) == 1

    check = sqlite3.connect(db_path)
    ids = [r[0] for r in check.execute("SELECT file_id FROM embeddings ORDER BY file_id").fetchall()]
    assert ids == ["f1", "f2"]
    models = {r[0] for r in check.execute("SELECT model FROM embeddings").fetchall()}
    assert models == {embeddings.MODEL_NAME}
    check.close()
