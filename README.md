# Datacortex v2

Typed knowledge graph, edges compiler, link-health engine, and QMD hybrid semantic search for [Datacore](https://github.com/datacore-one/datacore).

## Design Principles

- **Files are source of truth; indexes are derived and rebuildable (DIP-0004).** Markdown notes remain canonical. Every SQLite database (`edges.db`, `qmd.sqlite`), `graph.json`, and embedding vector can be deleted and rebuilt from disk.
- **Typed edges with one-line rationale.** Plain `[[wikilink]]` stays the default (`related`), while structured annotations record why two notes connect and when that relation is valid.
- **Hybrid recall + deterministic graph precision.** [QMD](https://github.com/tobi/qmd) handles local BM25 + vector recall; Datacortex owns the typed edge graph, 1-hop typed-neighbor expansion, recency/centrality re-ranking, lineage chains, and conflict tracking.
- **Human judgment gate.** Automated conflict discovery stages proposals as `pending` only; ratifying a `conflicts_with` edge is CLI-only (`--human-confirmed`).

## Edge Model

- **Vocabulary:** `related` (default) · `extends` · `implements` · `supersedes` · `requires` · `conflicts_with`
- **Temporal bounds:** optional `valid_from` / `valid_until` dates (YYYY-MM-DD) honored at query time (`--as-of`)
- **Epistemic tiers:** optional `epistemic_tier` frontmatter (`T1`–`T5`: replicated ablation → untested hypothesis)
- **Authoring syntax:**
  - Plain wikilink: `[[Target Note]]` (stored as `related`)
  - Inline typed annotation: `[[Target Note|type=extends|rationale=Builds on core storage invariant]]`
  - YAML frontmatter `edges:` list with `target`, `type`, `rationale`, optional `valid_from`, `valid_until`, `source`, `locator`
- **Resolution:** case-insensitive basename normalization, path-prefix and `.md` suffix stripping, alias lookup, and cross-space relative markdown links.

## Installation

Requires Node.js >= 22.

```bash
cd .datacore/modules/datacortex
npm ci && npm run build
```

In a Datacore workspace, `.datacore/bin/datacortex-graph` symlinks to `dist/cli.js`.

## CLI (`datacortex-graph`)

```bash
# 1. Compile markdown files into derived SQLite edges + graph.json
datacortex-graph compile --space personal

# 2. Index markdown into per-space QMD store (add --embed for local GGUF vectors)
datacortex-graph qmd-index --space personal --embed

# 3. Hybrid search (QMD recall + 1-hop typed-neighbor expansion + recency/centrality + conflicts)
datacortex-graph search "egress proxy" --space datacore --limit 10
datacortex-graph search "egress proxy" --space datacore --no-expand --mode lex

# 4. Deterministic graph queries
datacortex-graph lineage "Note Title" --space personal --as-of 2027-01-01
datacortex-graph conflicts "Note Title" --space personal
datacortex-graph backlinks "Note Title" --space personal

# 5. Link health (#626) & link-on-capture suggestions (#625)
datacortex-graph health --space personal
datacortex-graph suggest-links 0-personal/3-knowledge/zettel/my-note.md --space personal

# 6. P2 edge-context embeddings (derived, rebuildable)
datacortex-graph embed-edges --space personal --typed-only
datacortex-graph search-edges "conflicts with egress design" --space personal

# 7. P3 candidate-conflict workflow (propose -> list -> human-confirmed CLI ratify)
datacortex-graph conflicts-propose --space personal
datacortex-graph conflicts-list --space personal --status pending
datacortex-graph conflicts-ratify <proposal-id> --space personal --human-confirmed
```

## MCP Tools

Loaded automatically by `@datacore-one/mcp` via `tools/index.js` (and `datacore_search(method="semantic")` calls Datacortex v2 in-process):

| Tool | Purpose |
|------|---------|
| `datacore_datacortex_search` | Hybrid search (QMD recall + 1-hop typed edges + recency/centrality + conflicts) |
| `datacore_datacortex_compile` | Compile markdown into derived SQLite edges + `graph.json` |
| `datacore_datacortex_stats` | Node, edge, resolution-rate, and orphan statistics |
| `datacore_datacortex_backlinks` | Inbound links with edge type and rationale |
| `datacore_datacortex_lineage` | Deterministic `extends`/`implements`/`supersedes`/`requires` chains |
| `datacore_datacortex_conflicts` | Active `conflicts_with` edges honoring temporal bounds |
| `datacore_datacortex_health` | Orphans, dead-ends, and top unresolved targets with repair suggestions |
| `datacore_datacortex_orphans` | Documents with no resolved incoming or outgoing edges |
| `datacore_datacortex_search_edges` | Semantic relation search over derived edge-context embeddings |
| `datacore_datacortex_propose_conflicts` | Stage candidate conflicts (`pending` only; never auto-asserts) |
| `datacore_datacortex_list_conflict_proposals` | List candidate conflict proposals by status |
| `datacore_datacortex_suggest_links` | Read-only outbound + inbound MOC link suggestions for capture |
| `datacore_datacortex_tasks` | Query indexed org-mode tasks |
| `datacore_datacortex_patterns` | Query indexed learning patterns |
| `datacore_datacortex_find_by_skill` | Find agents by skill keyword |

## Project Structure

```
datacortex/
├── src-ts/                  # TypeScript v2 engine
│   ├── schema.ts            # SQLite edge schema, temporal bounds, derived DB helpers
│   ├── parser.ts            # Frontmatter + inline typed wikilink & edge parser
│   ├── resolver.ts          # Basename/alias/path-normalized link resolver
│   ├── compiler.ts          # Markdown -> SQLite edges.db + graph.json compiler
│   ├── queries.ts           # Lineage, conflicts, backlinks, health, stats
│   ├── qmd.ts               # QMD store + hybrid search + 1-hop expansion + re-ranking
│   ├── edge_embeddings.ts   # P2 derived edge-context embeddings
│   ├── conflicts_propose.ts # P3 candidate-conflict staging + CLI-only ratification
│   ├── suggest_links.ts     # Link-on-capture outbound + MOC suggestions
│   ├── cli.ts               # `datacortex-graph` CLI entrypoint
│   └── index.ts             # Package exports for MCP & in-process callers
├── tools/index.js           # Datacore MCP tool adapter
├── tests-ts/                # Vitest suite (parser, resolver, compiler, hybrid, P2/P3)
├── lib/                     # Retained Python zettel DB & org query utilities + eval shims
├── tests/                   # Python zettel/link tests & Datacore promise evals
└── module.yaml              # Datacore v2 module manifest
```

## Development

```bash
npm run build
npm test                     # Vitest suite (tests-ts/)
pytest tests/                # Python zettel/link tests & promise evals
```

## Version History

- **v2.0.0-alpha.1** — TypeScript graph & edges engine, QMD hybrid semantic search with 1-hop typed-neighbor expansion and recency/centrality ranking, P2 edge-context embeddings, P3 human-gated candidate conflict workflow, in-process `datacore-mcp` integration, removal of legacy Python/FastAPI/D3 stack.
- **v0.2.0** — Legacy Python Workspace UI (removed in v2).
- **v0.1.0** — Legacy Python graph/embeddings release (removed in v2).

## License

MIT
