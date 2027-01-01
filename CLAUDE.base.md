---
summary: "Knowledge graph — typed edges, link health, and QMD hybrid semantic search"
triggers: ["knowledge graph", "search for", "find backlinks", "orphan documents", "graph stats", "link health", "lineage", "conflicts"]
context: on_match
---

# Datacortex Module

## Purpose

Compiles Datacore markdown knowledge bases into a derived typed edge graph (`edges.db` + `graph.json`, DIP-0004) and pairs deterministic graph traversal with QMD hybrid semantic search.

## Quick Start

```bash
datacortex-graph compile --space personal
datacortex-graph qmd-index --space personal --embed
datacortex-graph search "query" --space personal
datacortex-graph health --space personal
```

## How It Works

### Typed Edge Graph (DIP-0004)
Files remain the source of truth. `compiler.ts` parses plain wikilinks (`related`) and typed edges (`extends`, `implements`, `supersedes`, `requires`, `conflicts_with`) with rationales and `valid_from`/`valid_until` bounds into per-space derived SQLite (`<space>/.datacore/edges.db`) and `graph.json`.

### Hybrid Retrieval
`qmd.ts` runs local QMD recall (BM25 + GGUF vectors), expands 1-hop typed neighbors from the edge graph, applies 30-day recency + log-degree centrality re-ranking, and attaches active `conflicts_with` alerts. `datacore-mcp` loads `dist/index.js` in-process for `datacore_search(method="semantic")`.

### Link Health & Conflict Governance
- **Link health (`health`, `orphans`, `suggest_links`):** detects orphans, dead-ends, and top unresolved wikilink targets with repair suggestions.
- **P2 edge-context embeddings (`embed-edges`, `search-edges`):** derived semantic search over source + relation + target + rationale.
- **P3 candidate conflicts (`conflicts-propose`, `conflicts-ratify`):** stages proposals as `pending` only; ratifying a conflict edge requires the CLI `--human-confirmed` gate.

## MCP Tools & Commands

| Name | Type | When to use |
|------|------|-------------|
| `/datacortex` | command | Graph compile, hybrid search, health, lineage, conflicts |
| `datacortex` | skill | Knowledge graph queries and link health |
| `search` | tool | Hybrid search (QMD recall + 1-hop typed edges + conflict alerts) |
| `compile` | tool | Rebuild derived SQLite edges + `graph.json` |
| `stats` | tool | Graph statistics (nodes, typed edges, resolution rate, orphans) |
| `backlinks` | tool | Inbound links with edge type and rationale |
| `lineage` | tool | Deterministic `extends`/`implements`/`supersedes`/`requires` chains |
| `conflicts` | tool | Active `conflicts_with` edges honoring temporal bounds |
| `health` | tool | Link-health report with repair suggestions |
| `orphans` | tool | Unlinked documents |
| `search_edges` | tool | Semantic search over edge-context embeddings |
| `propose_conflicts` | tool | Stage candidate conflicts (`pending` only) |
| `list_conflict_proposals` | tool | Inspect P3 conflict proposals |
| `suggest_links` | tool | Link-on-capture outbound + MOC suggestions |
| `tasks` | tool | Query indexed org tasks (via retained Python zettel DB) |
| `patterns` | tool | Query indexed learning patterns |
| `find_by_skill` | tool | Find agents by skill keyword |

## Key Paths

| Path | Purpose |
|------|---------|
| `src-ts/` | TypeScript v2 graph, QMD hybrid search, P2/P3 engine |
| `dist/` | Compiled JS (`dist/index.js`, `dist/cli.js`) |
| `tools/index.js` | Datacore MCP tool adapter |
| `tests-ts/` | Vitest test suite |
| `lib/` | Retained Python zettel DB & org query utilities (`zettel_db.py`, `zettel_processor.py`, `query_library.py`, `wikilink_repair.py`) + eval shims |

## Setup

```bash
cd .datacore/modules/datacortex && npm ci && npm run build
```

---

*This file covers structure, capability, and stable configuration. Learned behavior, user corrections, and operational preferences live as engrams -- call `plur_recall_hybrid` for those.*
