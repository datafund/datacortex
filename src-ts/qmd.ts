import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createStore, type QMDStore } from '@tobilu/qmd';
import { getConflicts, getNeighbors, type RelatedEdgeView } from './queries.js';
import {
  DEFAULT_SCAN_SUBDIRS,
  hasGraphNodesTable,
  writeFileAtomic,
  type EpistemicTierCode,
} from './schema.js';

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

function getQmdCollectionsManifestPath(spaceDir: string): string {
  return path.join(spaceDir, '.datacore', 'qmd-collections.json');
}

export const QMD_IGNORE_PATTERNS = [
  '**/_archive/**',
  '**/2-projects/**',
  '**/node_modules/**',
  '**/.git/**',
  '**/.datacore/**',
  '**/.obsidian/**',
];

function collectionKeyForSubdir(subdir: string): string {
  if (subdir === '3-knowledge') return 'knowledge';
  return subdir.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase() || 'notes';
}

export function resolveQmdCollections(
  spaceDir: string,
  collectionRoot?: string,
): Record<string, { path: string; pattern: string; ignore?: string[] }> {
  if (collectionRoot) {
    return {
      knowledge: {
        path: path.resolve(collectionRoot),
        pattern: '**/*.md',
        ignore: QMD_IGNORE_PATTERNS,
      },
    };
  }
  // Check persisted collection manifest so custom `--path` roots are NOT reset on query (M5)
  const manifestPath = getQmdCollectionsManifestPath(spaceDir);
  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
        collections?: Record<string, { path: string; pattern: string; ignore?: string[] }>;
      };
      if (parsed?.collections && Object.keys(parsed.collections).length > 0) {
        const normalized: Record<string, { path: string; pattern: string; ignore?: string[] }> = {};
        for (const [k, v] of Object.entries(parsed.collections)) {
          normalized[k] = {
            ...v,
            ignore: Array.isArray(v.ignore) && v.ignore.length > 0 ? v.ignore : [...QMD_IGNORE_PATTERNS],
          };
        }
        return normalized;
      }
    } catch {
      // fall through to default discovery
    }
  }

  // Align QMD corpus with compiler's DEFAULT_SCAN_SUBDIRS and SKIP_DIRS exclusions (M5)
  const collections: Record<string, { path: string; pattern: string; ignore?: string[] }> = {};
  for (const sub of DEFAULT_SCAN_SUBDIRS) {
    const full = path.join(spaceDir, sub);
    if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
      collections[collectionKeyForSubdir(sub)] = {
        path: full,
        pattern: '**/*.md',
        ignore: QMD_IGNORE_PATTERNS,
      };
    }
  }
  if (Object.keys(collections).length === 0) {
    collections.knowledge = {
      path: path.join(spaceDir, '3-knowledge'),
      pattern: '**/*.md',
      ignore: QMD_IGNORE_PATTERNS,
    };
  }
  return collections;
}

export async function openSpaceQmdStore(
  spaceDir: string,
  collectionRoot?: string,
): Promise<{
  store: QMDStore;
  collections: Record<string, { path: string; pattern: string; ignore?: string[] }>;
}> {
  const dbPath = getSpaceQmdDbPath(spaceDir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const collections = resolveQmdCollections(spaceDir, collectionRoot);
  if (collectionRoot) {
    writeFileAtomic(
      getQmdCollectionsManifestPath(spaceDir),
      JSON.stringify({ collections }, null, 2),
    );
  }
  const store = await createStore({
    dbPath,
    config: { collections },
  });
  return { store, collections };
}

export async function indexSpaceWithQmd(
  spaceDir: string,
  opts: { embed?: boolean; collectionRoot?: string; maxEmbedPasses?: number } = {},
): Promise<{
  dbPath: string;
  indexed: number;
  updated: number;
  unchanged: number;
  needsEmbedding: number;
  embeddedChunks?: number;
  remainingToEmbed?: number;
  complete?: boolean;
  passesRun?: number;
}> {
  const maxPasses =
    opts.maxEmbedPasses && Number.isFinite(opts.maxEmbedPasses) && opts.maxEmbedPasses >= 1
      ? Math.floor(opts.maxEmbedPasses)
      : 1;

  const { store } = await openSpaceQmdStore(spaceDir, opts.collectionRoot);
  let upd: Awaited<ReturnType<QMDStore['update']>>;
  let totalEmbeddedChunks = 0;
  let passesRun = 0;
  let remainingToEmbed: number | undefined;
  const dbPath = store.dbPath;

  try {
    upd = await store.update();
    if (opts.embed) {
      const emb = await store.embed();
      totalEmbeddedChunks += emb.chunksEmbedded;
      passesRun = 1;
      // M9: Use QMD's native model/chunk-aware getStatus().needsEmbedding (never swallow errors into 0)
      remainingToEmbed = (await store.getStatus()).needsEmbedding;
    }
  } finally {
    await store.close();
  }

  // M9: If QMD hit its internal 30-min session timeout and caller requested multiple passes,
  // open a fresh store session per pass until remaining unembedded hashes reach 0 or maxPasses.
  if (opts.embed && remainingToEmbed !== undefined) {
    while (remainingToEmbed > 0 && passesRun < maxPasses) {
      const before = remainingToEmbed;
      const next = await openSpaceQmdStore(spaceDir, opts.collectionRoot);
      try {
        const emb = await next.store.embed();
        totalEmbeddedChunks += emb.chunksEmbedded;
        passesRun++;
        remainingToEmbed = (await next.store.getStatus()).needsEmbedding;
      } finally {
        await next.store.close();
      }
      if (remainingToEmbed >= before) break; // guard against non-progressing loop
    }
  }

  return {
    dbPath,
    indexed: upd.indexed,
    updated: upd.updated,
    unchanged: upd.unchanged,
    needsEmbedding: upd.needsEmbedding,
    ...(opts.embed
      ? {
          embeddedChunks: totalEmbeddedChunks,
          remainingToEmbed,
          complete: remainingToEmbed === 0,
          passesRun,
        }
      : {}),
  };
}

function resolveQmdFilePath(
  rawPath: string,
  spaceDir: string,
  collections: Record<string, { path: string; pattern: string }>,
): string {
  if (path.isAbsolute(rawPath) && fs.existsSync(rawPath)) return rawPath;
  const uriMatch = rawPath.match(/^qmd:\/\/([^/]+)\/(.+)$/);
  if (uriMatch) {
    const [, colName, rel] = uriMatch;
    const colRoot = collections[colName]?.path;
    if (colRoot) {
      const p = path.join(colRoot, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  const stripped = rawPath.replace(/^qmd:\/\/[^/]+\//, '');
  for (const col of Object.values(collections)) {
    const candidate = path.join(col.path, stripped);
    if (fs.existsSync(candidate)) return candidate;
  }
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
  const { store, collections } = await openSpaceQmdStore(spaceDir);
  try {
    if (mode === 'lex') {
      const hits = await store.searchLex(query, { limit });
      return hits.map((h) => ({
        path: resolveQmdFilePath(h.filepath, spaceDir, collections),
        score: h.score,
        snippet: h.body?.slice(0, 300) ?? '',
        title: h.title,
      }));
    }
    if (mode === 'vector') {
      const hits = await store.searchVector(query, { limit });
      return hits.map((h) => ({
        path: resolveQmdFilePath(h.filepath, spaceDir, collections),
        score: h.score,
        snippet: h.body?.slice(0, 300) ?? '',
        title: h.title,
      }));
    }
    const hits = await store.search({ query, limit, rerank: opts.rerank ?? true });
    return hits.map((h) => ({
      path: resolveQmdFilePath(h.file, spaceDir, collections),
      score: h.score,
      snippet: h.bestChunk?.slice(0, 300) ?? h.body?.slice(0, 300) ?? '',
      title: h.title,
    }));
  } finally {
    await store.close();
  }
}

/**
 * Sanitize free-form user query for SQLite FTS5 MATCH so hyphens, quotes, colons,
 * or boolean operators never trigger silent syntax errors (M5).
 */
export function sanitizeFts5Query(raw: string): string {
  // Unicode-aware tokenization preserving CJK, accented Latin, and single-char non-ASCII terms
  const matches = raw.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const tokens = matches
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 || /[^\x00-\x7F]/.test(t));
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"`).join(' AND ');
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Hybrid retrieval: QMD recall -> deterministic graph traversal enrichment.
 * Never replaces graph traversal with vectors; attaches epistemic tier,
 * 1-hop typed edges, and active conflict alerts to every retrieved hit.
 * Safe on legacy-only databases without compiled `graph_nodes` (H5).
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
    const safeQuery = sanitizeFts5Query(opts.query);
    if (safeQuery) {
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
          .all(safeQuery, limit) as Array<{ path: string; title: string; snippet: string }>;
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
  }

  // H5: Guard graph enrichment so uncompiled/legacy DBs return clean hits instead of crashing
  const graphAvailable = hasGraphNodesTable(opts.db);
  if (!graphAvailable) {
    return {
      query: opts.query,
      engine,
      results: rawHits.slice(0, limit).map((hit) => ({
        nodeId: null,
        title: hit.title ?? path.basename(hit.path, '.md'),
        path: hit.path,
        score: hit.score,
        snippet: hit.snippet,
        epistemicTier: null,
        conflicts: [],
        relatedEdges: [],
      })),
    };
  }

  const nodeLookup = opts.db.prepare(
    'SELECT id, title, path, epistemic_tier FROM graph_nodes WHERE path = ? LIMIT 1',
  );

  // Lazy realpath fallback index only if a direct path lookup misses (handles /var vs /private/var symlinks)
  let realpathIndex: Map<
    string,
    { id: string; title: string; path: string; epistemic_tier: EpistemicTierCode | null }
  > | null = null;

  const findNodeByPath = (
    hitPath: string,
  ): { id: string; title: string; path: string; epistemic_tier: EpistemicTierCode | null } | undefined => {
    const direct = nodeLookup.get(hitPath) as
      | { id: string; title: string; path: string; epistemic_tier: EpistemicTierCode | null }
      | undefined;
    if (direct) return direct;

    const hitReal = safeRealpath(hitPath);
    if (hitReal !== hitPath) {
      const realHit = nodeLookup.get(hitReal) as
        | { id: string; title: string; path: string; epistemic_tier: EpistemicTierCode | null }
        | undefined;
      if (realHit) return realHit;
    }

    if (!realpathIndex) {
      realpathIndex = new Map();
      const all = opts.db
        .prepare('SELECT id, title, path, epistemic_tier FROM graph_nodes')
        .all() as Array<{
        id: string;
        title: string;
        path: string;
        epistemic_tier: EpistemicTierCode | null;
      }>;
      for (const n of all) {
        realpathIndex.set(safeRealpath(n.path), n);
      }
    }
    return realpathIndex.get(hitReal);
  };

  const results: HybridResult[] = rawHits.slice(0, limit).map((hit) => {
    const node = findNodeByPath(hit.path);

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
