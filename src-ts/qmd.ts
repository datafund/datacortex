import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { createStore, type QMDStore } from '@tobilu/qmd';
import { getConflicts, getNeighbors, type RelatedEdgeView } from './queries.js';
import type { EpistemicTierCode } from './schema.js';

export interface QmdSearchHit {
  path: string;
  score: number;
  snippet: string;
  title?: string;
}

export interface HybridResult {
  nodeId: string | null;
  title: string;
  path: string;
  score: number;
  snippet: string;
  epistemicTier: EpistemicTierCode | null;
  conflicts: RelatedEdgeView[];
  relatedEdges: RelatedEdgeView[];
}

export interface HybridSearchResponse {
  query: string;
  engine: 'qmd-hybrid' | 'qmd-lex' | 'qmd-vector' | 'fts5-fallback';
  results: HybridResult[];
}

export function getSpaceQmdDbPath(spaceDir: string): string {
  return path.join(spaceDir, '.datacore', 'qmd.sqlite');
}

export async function openSpaceQmdStore(spaceDir: string, collectionRoot?: string): Promise<QMDStore> {
  const dbPath = getSpaceQmdDbPath(spaceDir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const root = collectionRoot ?? path.join(spaceDir, '3-knowledge');
  return createStore({
    dbPath,
    config: {
      collections: {
        knowledge: {
          path: root,
          pattern: '**/*.md',
        },
      },
    },
  });
}

export async function indexSpaceWithQmd(
  spaceDir: string,
  opts: { embed?: boolean; collectionRoot?: string } = {},
): Promise<{
  dbPath: string;
  indexed: number;
  updated: number;
  unchanged: number;
  needsEmbedding: number;
  embeddedChunks?: number;
}> {
  const store = await openSpaceQmdStore(spaceDir, opts.collectionRoot);
  try {
    const upd = await store.update();
    let embeddedChunks: number | undefined;
    if (opts.embed) {
      const emb = await store.embed();
      embeddedChunks = emb.chunksEmbedded;
    }
    return {
      dbPath: store.dbPath,
      indexed: upd.indexed,
      updated: upd.updated,
      unchanged: upd.unchanged,
      needsEmbedding: upd.needsEmbedding,
      embeddedChunks,
    };
  } finally {
    await store.close();
  }
}

function resolveQmdFilePath(rawPath: string, spaceDir: string): string {
  if (path.isAbsolute(rawPath) && fs.existsSync(rawPath)) return rawPath;
  // QMD returns qmd://knowledge/<rel> or <rel>
  const stripped = rawPath.replace(/^qmd:\/\/[^/]+\//, '');
  const candidate = path.join(spaceDir, '3-knowledge', stripped);
  if (fs.existsSync(candidate)) return candidate;
  const candidateSpace = path.join(spaceDir, stripped);
  if (fs.existsSync(candidateSpace)) return candidateSpace;
  return rawPath;
}

export async function querySpaceQmd(
  spaceDir: string,
  query: string,
  opts: { limit?: number; mode?: 'hybrid' | 'lex' | 'vector'; rerank?: boolean } = {},
): Promise<QmdSearchHit[]> {
  const dbPath = getSpaceQmdDbPath(spaceDir);
  if (!fs.existsSync(dbPath)) return [];

  const limit = opts.limit ?? 10;
  const mode = opts.mode ?? 'hybrid';
  const store = await openSpaceQmdStore(spaceDir);
  try {
    if (mode === 'lex') {
      const hits = await store.searchLex(query, { limit });
      return hits.map((h) => ({
        path: resolveQmdFilePath(h.filepath, spaceDir),
        score: h.score,
        snippet: h.body?.slice(0, 300) ?? '',
        title: h.title,
      }));
    }
    if (mode === 'vector') {
      const hits = await store.searchVector(query, { limit });
      return hits.map((h) => ({
        path: resolveQmdFilePath(h.filepath, spaceDir),
        score: h.score,
        snippet: h.body?.slice(0, 300) ?? '',
        title: h.title,
      }));
    }
    const hits = await store.search({ query, limit, rerank: opts.rerank ?? true });
    return hits.map((h) => ({
      path: resolveQmdFilePath(h.file, spaceDir),
      score: h.score,
      snippet: h.bestChunk?.slice(0, 300) ?? h.body?.slice(0, 300) ?? '',
      title: h.title,
    }));
  } finally {
    await store.close();
  }
}

/**
 * Hybrid retrieval: QMD recall -> deterministic graph traversal enrichment.
 * Never replaces graph traversal with vectors; attaches epistemic tier,
 * 1-hop typed edges, and active conflict alerts to every retrieved hit.
 */
export async function hybridSearch(opts: {
  query: string;
  db: Database.Database;
  spaceDir: string;
  limit?: number;
  asOf?: string;
  mode?: 'hybrid' | 'lex' | 'vector';
  rerank?: boolean;
  qmdSearch?: (query: string, limit: number) => Promise<QmdSearchHit[]>;
}): Promise<HybridSearchResponse> {
  const limit = opts.limit ?? 10;
  const mode = opts.mode ?? 'hybrid';
  let engine: HybridSearchResponse['engine'] =
    mode === 'lex' ? 'qmd-lex' : mode === 'vector' ? 'qmd-vector' : 'qmd-hybrid';

  let rawHits: QmdSearchHit[];
  if (opts.qmdSearch) {
    rawHits = await opts.qmdSearch(opts.query, limit);
  } else {
    rawHits = await querySpaceQmd(opts.spaceDir, opts.query, {
      limit,
      mode,
      rerank: opts.rerank,
    });
  }

  // Fallback to SQLite files_fts if QMD index does not exist yet
  if (rawHits.length === 0 && !opts.qmdSearch) {
    try {
      const ftsRows = opts.db
        .prepare(`
          SELECT f.path, f.title, snippet(files_fts, 1, '', '', '...', 32) AS snippet
          FROM files_fts
          JOIN files f ON files_fts.rowid = f.rowid
          WHERE files_fts MATCH ?
          ORDER BY rank
          LIMIT ?
        `)
        .all(opts.query, limit) as Array<{ path: string; title: string; snippet: string }>;
      if (ftsRows.length > 0) {
        engine = 'fts5-fallback';
        rawHits = ftsRows.map((r, i) => ({
          path: r.path,
          title: r.title,
          score: Number((1 / (i + 1)).toFixed(3)),
          snippet: r.snippet,
        }));
      }
    } catch {
      // files_fts may not exist in a graph-only DB
    }
  }

  const nodeLookup = opts.db.prepare(
    'SELECT id, title, path, epistemic_tier FROM graph_nodes WHERE path = ? LIMIT 1',
  );

  const results: HybridResult[] = rawHits.slice(0, limit).map((hit) => {
    const node = nodeLookup.get(hit.path) as
      | { id: string; title: string; path: string; epistemic_tier: EpistemicTierCode | null }
      | undefined;

    if (!node) {
      return {
        nodeId: null,
        title: hit.title ?? path.basename(hit.path, '.md'),
        path: hit.path,
        score: hit.score,
        snippet: hit.snippet,
        epistemicTier: null,
        conflicts: [],
        relatedEdges: [],
      };
    }

    const conflicts = getConflicts(opts.db, node.id, { asOf: opts.asOf });
    const allNeighbors = getNeighbors(opts.db, node.id, { asOf: opts.asOf });
    const relatedEdges = allNeighbors.filter((e) => e.edgeType !== 'conflicts_with');

    return {
      nodeId: node.id,
      title: node.title,
      path: node.path,
      score: hit.score,
      snippet: hit.snippet,
      epistemicTier: node.epistemic_tier,
      conflicts,
      relatedEdges,
    };
  });

  return {
    query: opts.query,
    engine,
    results,
  };
}
