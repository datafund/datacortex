"""Tests for improved link resolution in zettel_processor (P0b)."""

import sqlite3
import pytest

import zettel_db
import zettel_processor


@pytest.fixture
def temp_db(tmp_path, monkeypatch):
    db_path = tmp_path / "knowledge.db"
    monkeypatch.setattr(zettel_db, "get_db_path", lambda space=None: db_path)
    monkeypatch.setattr(zettel_processor, "get_connection",
                        lambda space=None: zettel_db.get_connection(space))
    zettel_db.init_database(None)
    return db_path


def _insert_file(conn, fid, path, title, is_stub=0):
    conn.execute(
        "INSERT INTO files (id, path, space, type, title, content, is_stub) VALUES (?, ?, 'personal', 'zettel', ?, 'body', ?)",
        (fid, path, title, is_stub),
    )


def _insert_link(conn, source_id, target_title, target_id=None, resolved=0, syntax="wiki-link"):
    conn.execute(
        "INSERT INTO links (source_id, target_id, target_title, link_type, syntax, resolved, created_at) "
        "VALUES (?, ?, ?, 'related', ?, ?, '2026-12-31')",
        (source_id, target_id, target_title, syntax, resolved),
    )


def test_resolve_links_handles_stem_md_path_anchor_case_and_separators(temp_db):
    conn = sqlite3.connect(temp_db)
    _insert_file(conn, "src-1", "/Data/0-personal/3-knowledge/zettel/Source.md", "Source")
    _insert_file(conn, "target-a", "/Data/0-personal/3-knowledge/zettel/00-bearer-token-proxy.md", "A bearer token to the proxy")
    _insert_file(conn, "target-b", "/Data/0-personal/3-knowledge/pages/Data_Sovereignty.md", "Data Sovereignty")
    _insert_file(conn, "target-c", "/Data/0-personal/3-knowledge/zettel/Token-Utility-Design.md", "Token Utility Design")

    # Links exercising every normalization case
    _insert_link(conn, "src-1", "00-bearer-token-proxy")                         # stem match (differs from title)
    _insert_link(conn, "src-1", "00-bearer-token-proxy.md")                      # .md suffix
    _insert_link(conn, "src-1", "3-knowledge/zettel/00-bearer-token-proxy.md")   # path prefix + .md
    _insert_link(conn, "src-1", "data-sovereignty#key-principles")               # heading anchor + hyphen vs underscore + case
    _insert_link(conn, "src-1", "Token_Utility_Design\\")                        # table-escaped pipe trailing backslash + underscore
    _insert_link(conn, "src-1", "Nonexistent Page")                              # genuinely missing
    conn.commit()
    conn.close()

    resolved_count = zettel_processor.resolve_links(None)
    assert resolved_count == 5

    conn = sqlite3.connect(temp_db)
    rows = {
        r[0]: (r[1], r[2])
        for r in conn.execute("SELECT target_title, target_id, resolved FROM links").fetchall()
    }
    conn.close()

    assert rows["00-bearer-token-proxy"] == ("target-a", 1)
    assert rows["00-bearer-token-proxy.md"] == ("target-a", 1)
    assert rows["3-knowledge/zettel/00-bearer-token-proxy.md"] == ("target-a", 1)
    assert rows["data-sovereignty#key-principles"] == ("target-b", 1)
    assert rows["Token_Utility_Design\\"] == ("target-c", 1)
    assert rows["Nonexistent Page"] == (None, 0)


def test_resolve_links_preserves_previously_resolved_links(temp_db):
    conn = sqlite3.connect(temp_db)
    _insert_file(conn, "src-1", "/Data/0-personal/3-knowledge/zettel/Source.md", "Source")
    _insert_file(conn, "existing-target", "/Data/0-personal/3-knowledge/zettel/Other.md", "Completely Different Title")
    _insert_link(conn, "src-1", "Legacy Alias", target_id="existing-target", resolved=1)
    conn.commit()
    conn.close()

    zettel_processor.resolve_links(None)

    conn = sqlite3.connect(temp_db)
    row = conn.execute("SELECT target_id, resolved FROM links WHERE target_title = 'Legacy Alias'").fetchone()
    conn.close()
    assert row == ("existing-target", 1)


def test_resolve_links_prefers_non_stub_over_stub(temp_db):
    conn = sqlite3.connect(temp_db)
    _insert_file(conn, "src-1", "/Data/0-personal/3-knowledge/zettel/Source.md", "Source")
    _insert_file(conn, "aaa-stub", "/Data/0-personal/3-knowledge/zettel/Concept-stub.md", "Concept", is_stub=1)
    _insert_file(conn, "zzz-real", "/Data/0-personal/3-knowledge/zettel/Concept.md", "Concept", is_stub=0)
    _insert_link(conn, "src-1", "Concept")
    conn.commit()
    conn.close()

    zettel_processor.resolve_links(None)

    conn = sqlite3.connect(temp_db)
    row = conn.execute("SELECT target_id, resolved FROM links WHERE target_title = 'Concept'").fetchone()
    conn.close()
    assert row == ("zzz-real", 1)
