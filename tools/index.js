// Datacortex Module v2 — MCP Tool Definitions
// Uses the compiled TypeScript graph/edges engine (../dist/index.js) + @tobilu/qmd
// directly in-process for sub-millisecond graph queries and hybrid retrieval.
// Plain JS (ESM) for direct dynamic import by @datacore-one/mcp.
//
// Security boundary (H1): Conflict ratification is CLI-only (`datacortex-graph conflicts-ratify`)
// and intentionally NOT exposed as an autonomous MCP mutation tool.

import { z, findPython } from '@datacore-one/mcp/runtime'
import { execFile } from 'child_process'
import { promisify } from 'util'
import * as path from 'path'
import * as fs from 'fs'
import { fileURLToPath, pathToFileURL } from 'url'
import Database from 'better-sqlite3'

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// <root>/.datacore/modules/<name>/tools/index.js -> <root>
const DATA_ROOT = path.resolve(MODULE_ROOT, '../../..')
const pythonBin = () => findPython(DATA_ROOT) ?? 'python3'
const execFileAsync = promisify(execFile)

// C4: Lazy/guarded loader so a clean checkout gives an actionable error if `dist/` is not built yet
let _enginePromise = null
async function getEngine() {
  if (!_enginePromise) {
    const distEntry = path.join(MODULE_ROOT, 'dist', 'index.js')
    if (!fs.existsSync(distEntry)) {
      throw new Error(
        `Datacortex v2 dist bundle missing at ${distEntry}. Run 'npm ci && npm run build' in ${MODULE_ROOT}.`,
      )
    }
    _enginePromise = import(pathToFileURL(distEntry).href)
  }
  return _enginePromise
}

// --- Helpers ---

async function resolveSpace(basePath, spaceName) {
  const engine = await getEngine()
  const root = basePath || DATA_ROOT
  const spaces = engine.discoverSpaces(root)
  const key = spaceName || 'personal'
  const info = spaces[key]
  if (!info) {
    return { error: `Unknown space '${key}'. Available: ${Object.keys(spaces).join(', ')}` }
  }
  return { root, key, info, engine }
}

function openGraphDb(info, engine, { readonly = true } = {}) {
  if (!fs.existsSync(info.dbPath)) {
    return null
  }
  const db = new Database(info.dbPath, { readonly })
  try {
    db.pragma('busy_timeout = 5000')
    if (!readonly) {
      db.pragma('foreign_keys = ON')
      engine.ensureGraphSchema(db)
    }
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

function hasCompiledGraph(db, engine) {
  if (!engine.hasGraphNodesTable(db)) return false
  try {
    const cnt = db.prepare('SELECT COUNT(*) AS n FROM graph_nodes').get()
    return Boolean(cnt && cnt.n > 0)
  } catch {
    return false
  }
}

function findQueryLibrary(basePath) {
  const candidates = [
    path.join(MODULE_ROOT, 'lib', 'query_library.py'),
    path.join(basePath, '.datacore', 'lib', 'query_library.py'),
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

async function runLegacyQuery(basePath, queryType, extraArgs = {}) {
  const root = basePath || DATA_ROOT
  const scriptPath = findQueryLibrary(root)
  if (!scriptPath) {
    return { error: 'query_library.py not found' }
  }

  const args = [scriptPath, queryType, '--json']
  if (extraArgs.space) args.push('--space', extraArgs.space)
  if (extraArgs.query) args.push('--query', extraArgs.query)
  if (extraArgs.days) args.push('--days', String(extraArgs.days))

  try {
    const { stdout } = await execFileAsync(pythonBin(), args, {
      cwd: root,
      timeout: 30000,
      env: {
        ...process.env,
        PYTHONPATH: `${path.join(MODULE_ROOT, 'lib')}:${path.join(root, '.datacore', 'lib')}`,
      },
    })
    return JSON.parse(stdout)
  } catch (err) {
    return { error: `Query failed: ${err.message}`, stderr: err.stderr?.slice(0, 500) }
  }
}

// --- Tools (15 tools; conflict ratification is CLI-only per H1) ---

export const tools = [
  {
    name: 'search',
    description:
      'Hybrid search across indexed Datacore knowledge (QMD BM25+vector+rerank recall enriched with 1-hop typed edges, epistemic tiers, and active conflict alerts; falls back to FTS5 if QMD index is not built)',
    inputSchema: z.object({
      query: z.string().describe('Search query'),
      space: z.string().optional().describe('Space key (default: personal)'),
      limit: z.number().int().min(1).max(50).optional().describe('Max results (default: 10)'),
      mode: z.enum(['hybrid', 'lex', 'vector']).optional().describe('QMD retrieval mode (default: hybrid)'),
      expand: z.boolean().optional().describe('Promote active 1-hop typed neighbors and re-rank by recency + centrality (default: true)'),
      as_of: z.string().optional().describe('ISO date YYYY-MM-DD for temporal edge filtering'),
    }),
    handler: async (args, ctx) => {
      const resolved = await resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, resolved.engine, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        return await resolved.engine.hybridSearch({
          query: args.query,
          db,
          spaceDir: resolved.info.spaceDir,
          limit: args.limit ?? 10,
          mode: args.mode ?? 'hybrid',
          expand: args.expand ?? true,
          asOf: args.as_of,
        })
      } finally {
        db.close()
      }
    },
  },

  {
    name: 'compile',
    description: 'Compile markdown notes in a space into the derived SQLite edges table and graph.json (DIP-0004)',
    inputSchema: z.object({
      space: z.string().optional().describe('Space key (default: personal)'),
    }),
    handler: async (args, ctx) => {
      const resolved = await resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      try {
        return resolved.engine.compileSpace({ dataRoot: resolved.root, space: resolved.key })
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) }
      }
    },
  },

  {
    name: 'stats',
    description: 'Get knowledge graph and database statistics (nodes, typed edges, resolution rate, orphans)',
    inputSchema: z.object({
      space: z.string().optional().describe('Space key (default: personal)'),
    }),
    handler: async (args, ctx) => {
      const resolved = await resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, resolved.engine, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        if (hasCompiledGraph(db, resolved.engine)) {
          const health = resolved.engine.getLinkHealth(db, { topOrphans: 0, topUnresolved: 10 })
          return {
            space: resolved.key,
            total_nodes: health.totalNodes,
            total_edges: health.totalEdges,
            resolved_edges: health.resolvedEdges,
            unresolved_edges: health.unresolvedEdges,
            unresolved_rate: health.unresolvedRate,
            typed_edges: health.typedEdges,
            orphan_count: health.orphanCount,
            no_inbound_count: health.noInboundCount,
            top_unresolved: health.unresolved,
          }
        }
        return await runLegacyQuery(resolved.root, 'db-stats', { space: resolved.key })
      } finally {
        db.close()
      }
    },
  },

  {
    name: 'backlinks',
    description: 'Find all documents linking to a given node (id, title, stem, or path) with edge type and rationale',
    inputSchema: z.object({
      target: z.string().describe('Node id, title, stem, or file path'),
      space: z.string().optional().describe('Space key (default: personal)'),
      as_of: z.string().optional().describe('ISO date YYYY-MM-DD for temporal edge filtering'),
    }),
    handler: async (args, ctx) => {
      const resolved = await resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, resolved.engine, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        if (!hasCompiledGraph(db, resolved.engine)) {
          return { error: 'Compiled graph not built yet. Run datacortex compile first.' }
        }
        const backlinks = resolved.engine.getBacklinks(db, args.target, { asOf: args.as_of })
        return { target: args.target, count: backlinks.length, backlinks }
      } finally {
        db.close()
      }
    },
  },

  {
    name: 'lineage',
    description: 'Trace deterministic extends/implements/supersedes/requires chains for a note',
    inputSchema: z.object({
      target: z.string().describe('Node id, title, stem, or file path'),
      space: z.string().optional().describe('Space key (default: personal)'),
      direction: z.enum(['outbound', 'inbound', 'both']).optional().describe('Traversal direction (default: both)'),
      max_depth: z.number().int().min(1).max(8).optional().describe('Max hops (default: 4)'),
      as_of: z.string().optional().describe('ISO date YYYY-MM-DD for temporal edge filtering'),
    }),
    handler: async (args, ctx) => {
      const resolved = await resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, resolved.engine, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        if (!hasCompiledGraph(db, resolved.engine)) {
          return { error: 'Compiled graph not built yet. Run datacortex compile first.' }
        }
        const hops = resolved.engine.getLineage(db, args.target, {
          direction: args.direction ?? 'both',
          maxDepth: args.max_depth ?? 4,
          asOf: args.as_of,
        })
        return { target: args.target, count: hops.length, hops }
      } finally {
        db.close()
      }
    },
  },

  {
    name: 'conflicts',
    description: 'List active conflicts_with edges for a note (honoring valid_from / valid_until temporal bounds)',
    inputSchema: z.object({
      target: z.string().describe('Node id, title, stem, or file path'),
      space: z.string().optional().describe('Space key (default: personal)'),
      as_of: z.string().optional().describe('ISO date YYYY-MM-DD for temporal filtering'),
    }),
    handler: async (args, ctx) => {
      const resolved = await resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, resolved.engine, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        if (!hasCompiledGraph(db, resolved.engine)) {
          return { error: 'Compiled graph not built yet. Run datacortex compile first.' }
        }
        const conflicts = resolved.engine.getConflicts(db, args.target, { asOf: args.as_of })
        return { target: args.target, count: conflicts.length, conflicts }
      } finally {
        db.close()
      }
    },
  },

  {
    name: 'health',
    description: 'Link-health report (#626): orphan notes, dead-end counts, and top unresolved wikilink targets with repair suggestions',
    inputSchema: z.object({
      space: z.string().optional().describe('Space key (default: personal)'),
      limit: z.number().int().min(1).max(200).optional().describe('Max orphans/unresolved items to list (default: 30)'),
    }),
    handler: async (args, ctx) => {
      const resolved = await resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, resolved.engine, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        if (!hasCompiledGraph(db, resolved.engine)) {
          return { error: 'Compiled graph not built yet. Run datacortex compile first.' }
        }
        return resolved.engine.getLinkHealth(db, {
          topOrphans: args.limit ?? 30,
          topUnresolved: args.limit ?? 30,
        })
      } finally {
        db.close()
      }
    },
  },

  {
    name: 'orphans',
    description: 'Find unlinked documents (no incoming or outgoing resolved edges)',
    inputSchema: z.object({
      space: z.string().optional().describe('Space key (default: personal)'),
      limit: z.number().int().min(1).max(200).optional().describe('Max orphans to return (default: 50)'),
    }),
    handler: async (args, ctx) => {
      const resolved = await resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, resolved.engine, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        if (!hasCompiledGraph(db, resolved.engine)) {
          return { error: 'Compiled graph not built yet. Run datacortex compile first.' }
        }
        const report = resolved.engine.getLinkHealth(db, { topOrphans: args.limit ?? 50, topUnresolved: 0 })
        return { count: report.orphanCount, orphans: report.orphans }
      } finally {
        db.close()
      }
    },
  },

  {
    name: 'search_edges',
    description:
      'P2 semantic relation search over derived edge-context embeddings (source + relation + target + rationale; discovery only, honors temporal validity)',
    inputSchema: z.object({
      query: z.string().describe('Natural-language relation query (e.g., "everything that conflicts with egress proxy")'),
      space: z.string().optional().describe('Space key (default: personal)'),
      edge_types: z
        .array(z.enum(['related', 'extends', 'implements', 'supersedes', 'requires', 'conflicts_with']))
        .optional()
        .describe('Optional filter to specific edge types'),
      as_of: z.string().optional().describe('ISO date YYYY-MM-DD for temporal edge filtering'),
      limit: z.number().int().min(1).max(50).optional().describe('Max results (default: 10)'),
    }),
    handler: async (args, ctx) => {
      const resolved = await resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, resolved.engine, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      let embedder
      try {
        embedder = await resolved.engine.createLocalGgufEmbedder()
        const hits = await resolved.engine.searchEdgesSemantic(db, embedder, args.query, {
          edgeTypes: args.edge_types,
          asOf: args.as_of,
          limit: args.limit ?? 10,
        })
        return { query: args.query, count: hits.length, hits }
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) }
      } finally {
        try {
          await embedder?.dispose?.()
        } finally {
          db.close()
        }
      }
    },
  },

  {
    name: 'propose_conflicts',
    description:
      'P3 candidate-conflict discovery: stages pending proposals ONLY in conflict_proposals. Never auto-asserts edges or mutates markdown files. Ratification is CLI-only.',
    inputSchema: z.object({
      space: z.string().optional().describe('Space key (default: personal)'),
      min_similarity: z.number().min(0).max(1).optional().describe('Minimum vector similarity (default: 0.72)'),
      min_confidence: z.number().min(0).max(1).optional().describe('Minimum judge confidence (default: 0.5)'),
      limit: z.number().int().min(1).max(50).optional().describe('Max proposals to stage (default: 10)'),
    }),
    handler: async (args, ctx) => {
      const resolved = await resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, resolved.engine, { readonly: false })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        const proposals = await resolved.engine.proposeConflicts(db, {
          spaceDir: resolved.info.spaceDir,
          minSimilarity: args.min_similarity ?? 0.72,
          minConfidence: args.min_confidence ?? 0.5,
          limit: args.limit ?? 10,
        })
        return { staged: proposals.length, proposals }
      } finally {
        db.close()
      }
    },
  },

  {
    name: 'list_conflict_proposals',
    description: 'List P3 candidate conflict proposals awaiting or after human review (read-only; ratify via CLI)',
    inputSchema: z.object({
      space: z.string().optional().describe('Space key (default: personal)'),
      status: z.enum(['pending', 'ratified', 'rejected', 'all']).optional().describe('Filter by status (default: pending)'),
      limit: z.number().int().min(1).max(100).optional().describe('Max proposals to return (default: 50)'),
    }),
    handler: async (args, ctx) => {
      const resolved = await resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, resolved.engine, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        const proposals = resolved.engine.listConflictProposals(db, {
          status: args.status ?? 'pending',
          limit: args.limit ?? 50,
        })
        return { status: args.status ?? 'pending', count: proposals.length, proposals }
      } finally {
        db.close()
      }
    },
  },

  {
    name: 'suggest_links',
    description:
      'Link-on-capture helper (#625): read-only suggestions for >=1 outbound related note (with draft type/rationale) and >=1 inbound MOC/hub note.',
    inputSchema: z.object({
      note_path: z.string().optional().describe('Path to the note (must reside within the requested space directory)'),
      title: z.string().optional().describe('Note title (if passing content directly)'),
      content: z.string().optional().describe('Note markdown content'),
      space: z.string().optional().describe('Space key (default: personal)'),
      limit: z.number().int().min(1).max(20).optional().describe('Max suggestions per direction (default: 5)'),
    }),
    handler: async (args, ctx) => {
      const resolved = await resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, resolved.engine, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        if (!hasCompiledGraph(db, resolved.engine)) {
          return { error: 'Compiled graph not built yet. Run datacortex compile first.' }
        }
        return await resolved.engine.suggestLinks({
          db,
          spaceDir: resolved.info.spaceDir,
          notePath: args.note_path,
          title: args.title,
          content: args.content,
          limit: args.limit ?? 5,
        })
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) }
      } finally {
        db.close()
      }
    },
  },

  {
    name: 'tasks',
    description: 'Query tasks from indexed org files (AI-delegated, actionable, waiting, overdue)',
    inputSchema: z.object({
      type: z.enum(['ai-tasks', 'actionable', 'waiting', 'overdue', 'task-stats'])
        .optional()
        .describe('Query type (default: actionable)'),
      space: z.string().optional().describe('Space name'),
    }),
    handler: async (args, ctx) => {
      return runLegacyQuery(ctx.storage?.basePath || DATA_ROOT, args.type || 'actionable', {
        space: args.space,
      })
    },
  },

  {
    name: 'patterns',
    description: 'Query learning patterns from indexed data (patterns, corrections, preferences)',
    inputSchema: z.object({
      type: z.enum(['patterns', 'corrections']).optional().describe('Query type (default: patterns)'),
      space: z.string().optional().describe('Space name'),
    }),
    handler: async (args, ctx) => {
      return runLegacyQuery(ctx.storage?.basePath || DATA_ROOT, args.type || 'patterns', {
        space: args.space,
      })
    },
  },

  {
    name: 'find_by_skill',
    description: 'Find agents by skill keyword. Searches the agent registry for agents whose skills match the query (substring match).',
    inputSchema: z.object({
      query: z.string().describe('Skill keyword to search for (e.g., "content", "research", "gtd")'),
    }),
    handler: async (args, ctx) => {
      const root = ctx.storage?.basePath || DATA_ROOT
      const indexerScript = path.join(root, '.datacore', 'lib', 'agent_skill_indexer.py')
      if (!fs.existsSync(indexerScript)) {
        return { error: 'agent_skill_indexer.py not found in .datacore/lib/' }
      }

      try {
        const { stdout } = await execFileAsync(pythonBin(), [
          indexerScript, '--query', args.query, '--verbose', '--json',
        ], {
          cwd: path.join(root, '.datacore', 'lib'),
          timeout: 15000,
          env: { ...process.env, DATACORE_ROOT: root },
        })
        return JSON.parse(stdout)
      } catch (err) {
        return { error: `Agent skill search failed: ${err.message}` }
      }
    },
  },
]
