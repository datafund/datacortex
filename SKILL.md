---
name: Datacortex for Datacore
description: "Knowledge graph — typed edges, link health, and QMD hybrid semantic search"
version: 2.0.0-alpha.1
author: datacore-one
license: MIT
tags: [knowledge-graph, search, typed-edges, zettelkasten, links, qmd]
x-datacore:
  module: datacortex
  tools: 15
  skills: 1
  agents: 0
  commands: 1
  workflows: 0
  engram_count: 0
  injection_policy: on_match
  match_terms: [graph, knowledge, search, links, orphans, backlinks, zettel, datacortex, lineage, conflicts]
---

# Datacortex for Datacore

Typed knowledge graph and QMD hybrid semantic search engine — compiles markdown notes into derived SQLite edges + `graph.json` (DIP-0004) with 1-hop typed-neighbor expansion, link health, and human-gated conflict discovery.

## What This Module Provides

**Tools** (MCP):
- `datacore_datacortex_search` — Hybrid search (QMD recall + 1-hop typed edges + conflict alerts)
- `datacore_datacortex_compile` — Compile markdown into derived SQLite edges + `graph.json`
- `datacore_datacortex_stats` — Graph statistics (nodes, typed edges, resolution rate, orphans)
- `datacore_datacortex_backlinks` — Inbound links with edge type and rationale
- `datacore_datacortex_lineage` — Deterministic `extends`/`implements`/`supersedes`/`requires` chains
- `datacore_datacortex_conflicts` — Active `conflicts_with` edges honoring temporal bounds
- `datacore_datacortex_health` — Link-health report (orphans, dead-ends, unresolved targets)
- `datacore_datacortex_orphans` — Find unlinked documents
- `datacore_datacortex_search_edges` — Semantic search over edge-context embeddings
- `datacore_datacortex_propose_conflicts` — Stage P3 candidate conflicts (`pending` only)
- `datacore_datacortex_list_conflict_proposals` — List P3 conflict proposals
- `datacore_datacortex_suggest_links` — Outbound + inbound MOC link suggestions on capture
- `datacore_datacortex_tasks` — Query tasks from indexed org files
- `datacore_datacortex_patterns` — Query learning patterns from indexed data
- `datacore_datacortex_find_by_skill` — Find agents by skill keyword

**Skills & Commands**:
- `/datacortex` — Knowledge graph compile, search, health, lineage, and conflicts

## When to Use

Triggers: graph, knowledge, search, links, orphans, backlinks, zettel, datacortex, lineage, conflicts.
