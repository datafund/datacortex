"""Learning buffer counterexamples replayed against datacortex."""
from datetime import date
import prune_learning_buffer as plb
ENGRAMS = """engrams:
  - id: ENG-1
    version: 2
    status: retired
    statement: >-
      Always rotate backups before writing learning files anywhere
  - id: ENG-2
    version: 2
    status: active
    statement: "Prefer ripgrep over grep for repository wide searches"
"""

LEARNING = (
    "---\ntitle: patterns\n---\n# Patterns\n\n\n"
    "## 2025-01-01: promoted\n**Pattern**: Prefer ripgrep over grep for repository wide searches\n\n"
    "## 2025-01-02: kept, no separator, ends in dashes\n**Pattern**: unrelated fact about pumpkins\nflag --\n\n"
    "## 2025-01-03: kept with separator\n**Pattern**: another unrelated pumpkin fact\n\n---\n"
)

def _index(tmp_path):
    p = tmp_path / "engrams.yaml"
    p.write_text(ENGRAMS)
    return plb.load_engram_index(p)

def test_retired_engram_is_not_a_promotion(tmp_path):
    index = _index(tmp_path)
    assert plb.check_engram_exists(
        "Always rotate backups before writing learning files", index) is False
    assert plb.check_engram_exists(
        "Prefer ripgrep over grep for repository wide searches", index) is True

def test_status_after_statement_still_counts(tmp_path):
    p = tmp_path / "engrams.yaml"
    p.write_text("engrams:\n  - id: ENG-1\n    statement: rotate backups before writing learning files\n"
                 "    status: retired\n")
    assert plb.check_engram_exists("rotate backups before writing learning files",
                                   plb.load_engram_index(p)) is False

def test_kept_entries_and_header_are_byte_preserved(tmp_path):
    f = tmp_path / "patterns.md"
    f.write_text(LEARNING)
    stats = plb.prune_file(f, date(2026, 1, 1), _index(tmp_path))
    assert stats["pruned"] == 1
    header, rest = LEARNING.split("## 2025-01-01", 1)
    kept = "## 2025-01-02" + rest.split("## 2025-01-02", 1)[1]
    assert f.read_text() == header + kept

def test_nothing_pruned_leaves_the_file_untouched(tmp_path):
    f = tmp_path / "patterns.md"
    f.write_text(LEARNING)
    plb.prune_file(f, date(2024, 1, 1), _index(tmp_path))
    assert f.read_text() == LEARNING
