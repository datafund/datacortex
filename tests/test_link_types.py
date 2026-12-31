"""Tests for typed edge (link_type) authoring surface in zettel_processor (P0c)."""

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


def test_extract_references_supports_inline_and_frontmatter_link_types():
    content = """---
title: New Architecture
extends:
  - "[[Base Architecture]]"
implements: "[[DIP-0004|Knowledge DB Spec]]"
supersedes: Legacy Architecture
---

# New Architecture

This note builds on [[Base Architecture]] and mentions [[Plain Note]].

requires: [[SQLite FTS5]]
- conflicts_with:: [[External Graph DB]]
Related: [[Context Note]]

Prose saying this requires [[Prose Mention]] stays related.
"""
    fm, _ = zettel_processor.parse_frontmatter(content)
    refs = zettel_processor.extract_references(content, frontmatter=fm)
    by_target = {r["target"]: r["link_type"] for r in refs}

    assert by_target["Base Architecture"] == "extends"
    assert by_target["DIP-0004"] == "implements"
    assert by_target["Legacy Architecture"] == "supersedes"
    assert by_target["SQLite FTS5"] == "requires"
    assert by_target["External Graph DB"] == "conflicts_with"
    assert by_target["Context Note"] == "related"
    assert by_target["Plain Note"] == "related"
    assert by_target["Prose Mention"] == "related"


def test_process_file_persists_link_types_and_defaults_unannotated_to_related(tmp_path, temp_db):
    note = tmp_path / "typed-note.md"
    note.write_text("""---
title: Typed Note
extends:
  - "[[Parent Idea]]"
conflicts_with: "[[Old Claim]]"
---

# Typed Note

supersedes: [[Draft V1]]
implements:: [[Spec One]]
requires: [[Core Lib]]

Also see [[Unannotated Link]] and #some-tag.
""", encoding="utf-8")

    zettel_processor.process_file(note, space=None)

    conn = sqlite3.connect(temp_db)
    rows = {
        r[0]: r[1]
        for r in conn.execute("SELECT target_title, link_type FROM links").fetchall()
    }
    conn.close()

    assert rows["Parent Idea"] == "extends"
    assert rows["Old Claim"] == "conflicts_with"
    assert rows["Draft V1"] == "supersedes"
    assert rows["Spec One"] == "implements"
    assert rows["Core Lib"] == "requires"
    assert rows["Unannotated Link"] == "related"
    assert rows["some-tag"] == "related"
