---
name: datacortex
description: datacortex command
recall:
  # DIP-0029 default — engrams scoped to this command + tag-matched.
  scopes:
    - command:datacortex
  tags:
    - datacortex
---

# /datacortex

Typed knowledge graph, link health, and QMD hybrid search for Datacore.

## Workflow

### Step 1: Understand Intent

If invoked with no clear intent, ask what action is wanted:

1. **Search** — Hybrid search (QMD recall + 1-hop typed-neighbor expansion + conflict alerts)
2. **Health / Orphans** — Link-health report, orphans, and top unresolved wikilink targets
3. **Lineage / Backlinks / Conflicts** — Deterministic typed edge traversal for a note
4. **Compile / Index** — Rebuild derived `edges.db`, `graph.json`, or QMD index (DIP-0004)

If intent is clear from arguments, execute directly.

### Step 2: Space Selection

Space keys use short names (`personal`, `datacore`, `plur`, etc.). Use `settings.datacortex.default_space` if configured; otherwise infer from focus mode or ask.

### Step 3: Execute

Prefer `datacore_datacortex_*` MCP tools when available, or invoke `datacortex-graph` (`.datacore/bin/datacortex-graph`):

- **Search:** `datacortex-graph search "<query>" --space <key> --limit 10`
- **Stats:** `datacore_datacortex_stats` (or `datacortex-graph health --space <key>`)
- **Health / Orphans:** `datacortex-graph health --space <key>`
- **Lineage:** `datacortex-graph lineage "<node>" --space <key>`
- **Backlinks:** `datacortex-graph backlinks "<node>" --space <key>`
- **Conflicts:** `datacortex-graph conflicts "<node>" --space <key>`
- **Compile:** `datacortex-graph compile --space <key>`
- **QMD Index:** `datacortex-graph qmd-index --space <key> --embed`
- **Link Suggestions:** `datacortex-graph suggest-links <path> --space <key>`

### Step 4: Boundaries

- **YOU CAN:** Run compile, QMD index, search, health, lineage, backlinks, conflicts, and stage P3 conflict proposals (`pending` only).
- **YOU CANNOT:** Auto-ratify `conflicts_with` proposals (ratification is CLI-only with `--human-confirmed`) or modify source notes without explicit user instruction.
