// Datacortex Module v2 — MCP Tool Definitions
// Uses the compiled TypeScript graph/edges engine (../dist/index.js) + @tobilu/qmd
// directly in-process for sub-millisecond graph queries and hybrid retrieval.
// Plain JS (ESM) for direct dynamic import by @datacore-one/mcp.

import { z, findPython } from '@datacore-one/mcp/runtime'
import { execFile } from 'child_process'
import { promisify } from 'util'
import * as path from 'path'
import * as fs from 'fs'
import { fileURLToPath } from 'url'
import Database from 'better-sqlite3'
import {
  discoverSpaces,
  ensureGraphSchema,
  compileSpace,
  getBacklinks,
  getConflicts,
  getLineage,
  getLinkHealth,
  hybridSearch,
  compileEdgeEmbeddings,
  createLocalGgufEmbedder,
  searchEdgesSemantic,
  proposeConflicts,
  listConflictProposals,
  ratifyConflictProposal,
  suggestLinks,
} from '../dist/index.js'

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// <root>/.datacore/modules/<name>/tools/index.js -> <root>
const DATA_ROOT = path.resolve(MODULE_ROOT, '../../..')
const pythonBin = () => findPython(DATA_ROOT) ?? 'python3'
const execFileAsync = promisify(execFile)

// --- Helpers ---

function resolveSpace(basePath, spaceName) {
  const root = basePath || DATA_ROOT
  const spaces = discoverSpaces(root)
  const key = spaceName || 'personal'
  const info = spaces[key]
  if (!info) {
    return { error: `Unknown space '${key}'. Available: ${Object.keys(spaces).join(', ')}` }
  }
  return { root, key, info }
}

function openGraphDb(info, { readonly = true } = {}) {
  if (!fs.existsSync(info.dbPath)) {
    return null
  }
  const db = new Database(info.dbPath, { readonly })
  if (!readonly) ensureGraphSchema(db)
  return db
}

function hasCompiledGraph(db) {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='graph_nodes'")
      .get()
    if (!row) return false
    const cnt = db.prepare('SELECT COUNT(*) AS n FROM graph_nodes').get()
    return cnt && cnt.n > 0
  } catch {
    return false
  }
}

function findQueryLibrary(basePath) {
  // Check module's own lib/ first (canonical since v3), fall back to legacy core .datacore/lib/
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
  const scriptPath = findQueryLibrary(basePath)
  if (!scriptPath) {
    return { error: 'query_library.py not found' }
  }

  const args = [scriptPath, queryType, '--json']
  if (extraArgs.space) args.push('--space', extraArgs.space)
  if (extraArgs.query) args.push('--query', extraArgs.query)
  if (extraArgs.days) args.push('--days', String(extraArgs.days))

  try {
    const { stdout } = await execFileAsync(pythonBin(), args, {
      cwd: basePath,
      timeout: 30000,
      env: {
        ...process.env,
        PYTHONPATH: `${path.join(MODULE_ROOT, 'lib')}:${path.join(basePath, '.datacore', 'lib')}`,
      },
    })
    return JSON.parse(stdout)
  } catch (err) {
    return { error: `Query failed: ${err.message}`, stderr: err.stderr?.slice(0, 500) }
  }
}

// --- Tools ---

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
      as_of: z.string().optional().describe('ISO date YYYY-MM-DD for temporal edge filtering'),
    }),
    handler: async (args, ctx) => {
      const resolved = resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        return await hybridSearch({
          query: args.query,
          db,
          spaceDir: resolved.info.spaceDir,
          limit: args.limit ?? 10,
          mode: args.mode ?? 'hybrid',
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
      const resolved = resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      return compileSpace({ dataRoot: resolved.root, space: resolved.key })
    },
  },

  {
    name: 'stats',
    description: 'Get knowledge graph and database statistics (nodes, typed edges, resolution rate, orphans)',
    inputSchema: z.object({
      space: z.string().optional().describe('Space key (default: personal)'),
    }),
    handler: async (args, ctx) => {
      const resolved = resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        if (hasCompiledGraph(db)) {
          const health = getLinkHealth(db, { topOrphans: 0, topUnresolved: 10 })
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
        return runLegacyQuery(resolved.root, 'db-stats', { space: resolved.key })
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
      const resolved = resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        if (!hasCompiledGraph(db)) {
          return { error: 'Compiled graph not built yet. Run datacortex compile first.' }
        }
        const backlinks = getBacklinks(db, args.target, { asOf: args.as_of })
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
      const resolved = resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        if (!hasCompiledGraph(db)) {
          return { error: 'Compiled graph not built yet. Run datacortex compile first.' }
        }
        const hops = getLineage(db, args.target, {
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
      const resolved = resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        if (!hasCompiledGraph(db)) {
          return { error: 'Compiled graph not built yet. Run datacortex compile first.' }
        }
        const conflicts = getConflicts(db, args.target, { asOf: args.as_of })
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
      const resolved = resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        if (!hasCompiledGraph(db)) {
          return { error: 'Compiled graph not built yet. Run datacortex compile first.' }
        }
        return getLinkHealth(db, {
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
      const resolved = resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        if (!hasCompiledGraph(db)) {
          return { error: 'Compiled graph not built yet. Run datacortex compile first.' }
        }
        const report = getLinkHealth(db, { topOrphans: args.limit ?? 50, topUnresolved: 0 })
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
      const resolved = resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, { readonly: false })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      let embedder
      try {
        embedder = await createLocalGgufEmbedder()
        const hits = await searchEdgesSemantic(db, embedder, args.query, {
          edgeTypes: args.edge_types,
          asOf: args.as_of,
          limit: args.limit ?? 10,
        })
        return { query: args.query, count: hits.length, hits }
      } finally {
        await embedder?.dispose?.()
        db.close()
      }
    },
  },

  {
    name: 'propose_conflicts',
    description:
      'P3 candidate-conflict discovery: stages pending proposals ONLY in conflict_proposals. Never auto-asserts edges or mutates markdown files.',
    inputSchema: z.object({
      space: z.string().optional().describe('Space key (default: personal)'),
      min_similarity: z.number().min(0).max(1).optional().describe('Minimum vector similarity (default: 0.72)'),
      min_confidence: z.number().min(0).max(1).optional().describe('Minimum judge confidence (default: 0.5)'),
      limit: z.number().int().min(1).max(50).optional().describe('Max proposals to stage (default: 10)'),
    }),
    handler: async (args, ctx) => {
      const resolved = resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, { readonly: false })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        const proposals = await proposeConflicts(db, {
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
    description: 'List P3 candidate conflict proposals awaiting or after human review',
    inputSchema: z.object({
      space: z.string().optional().describe('Space key (default: personal)'),
      status: z.enum(['pending', 'ratified', 'rejected', 'all']).optional().describe('Filter by status (default: pending)'),
      limit: z.number().int().min(1).max(100).optional().describe('Max proposals to return (default: 50)'),
    }),
    handler: async (args, ctx) => {
      const resolved = resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, { readonly: false })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        const proposals = listConflictProposals(db, {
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
    name: 'ratify_conflict',
    description:
      'Human ratification gate for P3 conflict proposals. Structurally requires human_confirmed=true; writes conflicts_with to source markdown (DIP-0004) only on ratify.',
    inputSchema: z.object({
      proposal_id: z.number().int().describe('ID from list_conflict_proposals'),
      decision: z.enum(['ratify', 'reject']).describe('Human decision'),
      human_confirmed: z.boolean().describe('MUST be true after explicit human ratification'),
      rationale_override: z.string().optional().describe('Optional human-edited rationale'),
      reviewed_by: z.string().optional().describe('Reviewer name (default: owner)'),
      space: z.string().optional().describe('Space key (default: personal)'),
    }),
    handler: async (args, ctx) => {
      const resolved = resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, { readonly: false })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        return ratifyConflictProposal(db, {
          proposalId: args.proposal_id,
          decision: args.decision,
          humanConfirmed: args.human_confirmed,
          rationaleOverride: args.rationale_override,
          reviewedBy: args.reviewed_by,
        })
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
      note_path: z.string().optional().describe('Absolute path to the note'),
      title: z.string().optional().describe('Note title (if passing content directly)'),
      content: z.string().optional().describe('Note markdown content'),
      space: z.string().optional().describe('Space key (default: personal)'),
      limit: z.number().int().min(1).max(20).optional().describe('Max suggestions per direction (default: 5)'),
    }),
    handler: async (args, ctx) => {
      const resolved = resolveSpace(ctx.storage?.basePath, args.space)
      if (resolved.error) return resolved
      const db = openGraphDb(resolved.info, { readonly: true })
      if (!db) return { error: `Knowledge DB not found at ${resolved.info.dbPath}` }
      try {
        return await suggestLinks({
          db,
          spaceDir: resolved.info.spaceDir,
          notePath: args.note_path,
          title: args.title,
          content: args.content,
          limit: args.limit ?? 5,
        })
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
      return runLegacyQuery(ctx.storage.basePath, args.type || 'actionable', {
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
      return runLegacyQuery(ctx.storage.basePath, args.type || 'patterns', {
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
      const indexerScript = path.join(ctx.storage.basePath, '.datacore', 'lib', 'agent_skill_indexer.py')
      if (!fs.existsSync(indexerScript)) {
        return { error: 'agent_skill_indexer.py not found in .datacore/lib/' }
      }

      try {
        const { stdout } = await execFileAsync(pythonBin(), [
          indexerScript, '--query', args.query, '--verbose', '--json',
        ], {
          cwd: path.join(ctx.storage.basePath, '.datacore', 'lib'),
          timeout: 15000,
          env: { ...process.env, DATACORE_ROOT: ctx.storage.basePath },
        })
        return JSON.parse(stdout)
      } catch (err) {
        return { error: `Agent skill search failed: ${err.message}` }
      }
    },
  },
]
