import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createStore, type QMDStore } from '@tobilu/qmd';
import {
  getConflicts,
  getNeighbors,
  isTemporallyActive,
  type RelatedEdgeView,
} from './queries.js';
import {
  DEFAULT_SCAN_SUBDIRS,
  hasGraphNodesTable,
  normalizeIsoDate,
  writeFileAtomic,
  type EdgeType,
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
  expanded?: boolean;
  expandedFrom?: {
    nodeId: string;
    title: string;
    edgeType: EdgeType;
    direction: 'outbound' | 'inbound';
    rationale: string | null;
  };
  ranking?: {
    baseScore: number;
    recencyScore: number;
    centralityScore: number;
    directBoost: number;
  };
}

export interface HybridSearchResponse {
  query: string;
  engine: 'qmd-hybrid' | 'qmd-lex' | 'qmd-vector' | 'fts5-fallback';
  expanded?: boolean;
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
            ignore: Array.isArray(v.ignore) ? v.ignore : [...QMD_IGNORE_PATTERNS],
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

const EDGE_EXPANSION_WEIGHT: Record<EdgeType, number> = {
  conflicts_with: 0.95,
  supersedes: 0.92,
  implements: 0.85,
  extends: 0.85,
  requires: 0.85,
  related: 0.65,
};

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function computeRecencyScore(updatedAt: string | null | undefined, asOf?: string): number {
  if (!updatedAt) return 0;
  const parsed = Date.parse(updatedAt);
  if (!Number.isFinite(parsed)) return 0;
  const refIso = normalizeIsoDate(asOf);
  const refMs = refIso ? Date.parse(`${refIso}T23:59:59Z`) : Date.now();
  const ageDays = (refMs - parsed) / 86_400_000;
  if (ageDays <= 0) return 1;
  if (ageDays >= 30) return 0;
  return Number((1 - ageDays / 30).toFixed(4));
}

function computeDegreeMap(
  db: Database.Database,
  asOf?: string,
): { degrees: Map<string, number>; maxDegree: number } {
  const degrees = new Map<string, number>();
  const rows = db
    .prepare(
      'SELECT source_id, target_id, valid_from, valid_until FROM edges WHERE resolved = 1 AND target_id IS NOT NULL AND source_id != target_id',
    )
    .all() as Array<{
    source_id: string;
    target_id: string;
    valid_from: string | null;
    valid_until: string | null;
  }>;
  let maxDegree = 0;
  for (const r of rows) {
    if (!isTemporallyActive(r.valid_from, r.valid_until, asOf)) continue;
    const sDeg = (degrees.get(r.source_id) ?? 0) + 1;
    const tDeg = (degrees.get(r.target_id) ?? 0) + 1;
    degrees.set(r.source_id, sDeg);
    degrees.set(r.target_id, tDeg);
    if (sDeg > maxDegree) maxDegree = sDeg;
    if (tDeg > maxDegree) maxDegree = tDeg;
  }
  return { degrees, maxDegree };
}

function computeCentralityScore(degree: number, maxDegree: number): number {
  if (maxDegree <= 0 || degree <= 0) return 0;
  return Number((Math.log1p(degree) / Math.log1p(maxDegree)).toFixed(4));
}

function readNoteSnippet(filePath: string, fallback: string): string {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    let body = raw;
    if (body.startsWith('---')) {
      const end = body.indexOf('\n---', 3);
      if (end !== -1) body = body.slice(end + 4);
    }
    const clean = body.replace(/\s+/g, ' ').trim();
    if (clean) return clean.slice(0, 300);
  } catch {
    // fall back to rationale/title if file is unreadable
  }
  return fallback.slice(0, 300);
}

/**
 * Hybrid retrieval: QMD recall -> deterministic graph traversal enrichment.
 * Never replaces graph traversal with vectors; attaches epistemic tier,
 * 1-hop typed edges, and active conflict alerts to every retrieved hit.
 * When `expand: true`, promotes active 1-hop typed neighbors into the candidate
 * pool and re-ranks using semantic score + 30-day recency + log-degree centrality
 * with a 1.2x direct-hit boost (ported from legacy retriever/ranker).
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
  expand?: boolean;
  qmdSearch?: (query: string, limit: number) => Promise<QmdSearchHit[]>;
}): Promise<HybridSearchResponse> {
  const limit = opts.limit ?? 10;
  const expand = opts.expand ?? false;
  const seedLimit = expand ? Math.max(limit, 10) : limit;
  const mode = opts.mode ?? 'hybrid';
  let engine: HybridSearchResponse['engine'] =
    mode === 'lex' ? 'qmd-lex' : mode === 'vector' ? 'qmd-vector' : 'qmd-hybrid';

  let rawHits: QmdSearchHit[];
  if (opts.qmdSearch) {
    rawHits = await opts.qmdSearch(opts.query, seedLimit);
  } else {
    rawHits = await querySpaceQmd(opts.spaceDir, opts.query, {
      limit: seedLimit,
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
          .all(safeQuery, seedLimit) as Array<{ path: string; title: string; snippet: string }>;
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
      ...(expand ? { expanded: false } : {}),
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

  interface NodeRow {
    id: string;
    title: string;
    path: string;
    epistemic_tier: EpistemicTierCode | null;
    updated_at: string | null;
  }

  const nodeLookup = opts.db.prepare(
    'SELECT id, title, path, epistemic_tier, updated_at FROM graph_nodes WHERE path = ? LIMIT 1',
  );
  const nodeById = opts.db.prepare(
    'SELECT id, title, path, epistemic_tier, updated_at FROM graph_nodes WHERE id = ? LIMIT 1',
  );

  // Lazy realpath fallback index only if a direct path lookup misses (handles /var vs /private/var symlinks)
  let realpathIndex: Map<string, NodeRow> | null = null;

  const findNodeByPath = (hitPath: string): NodeRow | undefined => {
    const direct = nodeLookup.get(hitPath) as NodeRow | undefined;
    if (direct) return direct;

    const hitReal = safeRealpath(hitPath);
    if (hitReal !== hitPath) {
      const realHit = nodeLookup.get(hitReal) as NodeRow | undefined;
      if (realHit) return realHit;
    }

    if (!realpathIndex) {
      realpathIndex = new Map();
      const all = opts.db
        .prepare('SELECT id, title, path, epistemic_tier, updated_at FROM graph_nodes')
        .all() as NodeRow[];
      for (const n of all) {
        realpathIndex.set(safeRealpath(n.path), n);
      }
    }
    return realpathIndex.get(hitReal);
  };

  if (!expand) {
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

  // Expanded mode: 1-hop active typed-neighbor promotion + centrality/recency re-ranking
  const { degrees, maxDegree } = computeDegreeMap(opts.db, opts.asOf);
  const directNodeIds = new Set<string>();
  const directCandidates: HybridResult[] = [];
  const expandedMap = new Map<
    string,
    {
      node: NodeRow;
      inheritedScore: number;
      from: NonNullable<HybridResult['expandedFrom']>;
    }
  >();

  for (const hit of rawHits.slice(0, seedLimit)) {
    const node = findNodeByPath(hit.path);
    const baseScore = clamp01(hit.score);

    if (!node) {
      const finalScore = Number((baseScore * 0.7 * 1.2).toFixed(4));
      directCandidates.push({
        nodeId: null,
        title: hit.title ?? path.basename(hit.path, '.md'),
        path: hit.path,
        score: finalScore,
        snippet: hit.snippet,
        epistemicTier: null,
        conflicts: [],
        relatedEdges: [],
        expanded: false,
        ranking: { baseScore, recencyScore: 0, centralityScore: 0, directBoost: 1.2 },
      });
      continue;
    }

    if (directNodeIds.has(node.id)) continue;
    directNodeIds.add(node.id);

    const allNeighbors = getNeighbors(opts.db, node.id, { asOf: opts.asOf });
    const conflicts = allNeighbors.filter((e) => e.edgeType === 'conflicts_with');
    const relatedEdges = allNeighbors.filter((e) => e.edgeType !== 'conflicts_with');

    const recencyScore = computeRecencyScore(node.updated_at, opts.asOf);
    const centralityScore = computeCentralityScore(degrees.get(node.id) ?? 0, maxDegree);
    const finalScore = Number(
      ((baseScore * 0.7 + recencyScore * 0.15 + centralityScore * 0.15) * 1.2).toFixed(4),
    );

    directCandidates.push({
      nodeId: node.id,
      title: node.title,
      path: node.path,
      score: finalScore,
      snippet: hit.snippet,
      epistemicTier: node.epistemic_tier,
      conflicts,
      relatedEdges,
      expanded: false,
      ranking: { baseScore, recencyScore, centralityScore, directBoost: 1.2 },
    });

    // Collect 1-hop active resolved neighbors for expansion
    for (const edge of allNeighbors) {
      if (!edge.resolved || !edge.otherId || edge.otherId === node.id) continue;
      const weight = EDGE_EXPANSION_WEIGHT[edge.edgeType] ?? 0.65;
      const inheritedScore = Number((baseScore * weight).toFixed(4));
      const existing = expandedMap.get(edge.otherId);
      if (!existing || inheritedScore > existing.inheritedScore) {
        const neighborNode = nodeById.get(edge.otherId) as NodeRow | undefined;
        if (!neighborNode) continue;
        expandedMap.set(edge.otherId, {
          node: neighborNode,
          inheritedScore,
          from: {
            nodeId: node.id,
            title: node.title,
            edgeType: edge.edgeType,
            direction: edge.direction,
            rationale: edge.rationale,
          },
        });
      }
    }
  }

  const expandedCandidates: HybridResult[] = [];
  for (const [neighborId, info] of expandedMap.entries()) {
    if (directNodeIds.has(neighborId)) continue;
    const recencyScore = computeRecencyScore(info.node.updated_at, opts.asOf);
    const centralityScore = computeCentralityScore(degrees.get(neighborId) ?? 0, maxDegree);
    const finalScore = Number(
      (info.inheritedScore * 0.65 + recencyScore * 0.15 + centralityScore * 0.2).toFixed(4),
    );
    const allNeighbors = getNeighbors(opts.db, neighborId, { asOf: opts.asOf });
    const conflicts = allNeighbors.filter((e) => e.edgeType === 'conflicts_with');
    const relatedEdges = allNeighbors.filter((e) => e.edgeType !== 'conflicts_with');
    const snippet = readNoteSnippet(info.node.path, info.from.rationale ?? info.node.title);

    expandedCandidates.push({
      nodeId: info.node.id,
      title: info.node.title,
      path: info.node.path,
      score: finalScore,
      snippet,
      epistemicTier: info.node.epistemic_tier,
      conflicts,
      relatedEdges,
      expanded: true,
      expandedFrom: info.from,
      ranking: {
        baseScore: info.inheritedScore,
        recencyScore,
        centralityScore,
        directBoost: 1.0,
      },
    });
  }

  const merged = [...directCandidates, ...expandedCandidates].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (Boolean(a.expanded) !== Boolean(b.expanded)) return a.expanded ? 1 : -1;
    return a.path.localeCompare(b.path);
  });

  return {
    query: opts.query,
    engine,
    expanded: true,
    results: merged.slice(0, limit),
  };
}
