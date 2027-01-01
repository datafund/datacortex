import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { ensureGraphSchema, hasGraphNodesTable, type EdgeType } from './schema.js';
import { isTemporallyActive } from './queries.js';

export interface EdgeEmbedder {
  model: string;
  embedBatch(texts: string[], opts?: { isQuery?: boolean }): Promise<number[][]>;
  dispose?: () => Promise<void>;
}

export interface EdgeContextInput {
  sourceTitle: string;
  edgeType: string;
  targetTitle: string;
  rationale: string | null;
}

/**
 * Format an edge IN CONTEXT for embedding:
 * source title + relation + target title + rationale text (never the bare label).
 */
export function formatEdgeContext(edge: EdgeContextInput): string {
  const base = `${edge.sourceTitle} [${edge.edgeType}] ${edge.targetTitle}`;
  if (edge.rationale && edge.rationale.trim().length > 0) {
    return `${base} — ${edge.rationale.trim()}`;
  }
  return base;
}

function sha1(input: string): string {
  return crypto.createHash('sha1').update(input).digest('hex');
}

function toFloat32Buffer(vec: number[]): Buffer {
  const arr = new Float32Array(vec.length);
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    arr[i] = vec[i];
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (let i = 0; i < arr.length; i++) arr[i] /= norm;
  }
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
}

function fromFloat32Buffer(buf: Buffer): Float32Array {
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(ab);
}

function cosineNormalized(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < len; i++) dot += a[i] * b[i];
  return dot;
}

function normalizeVec(vec: number[]): Float32Array {
  const arr = new Float32Array(vec.length);
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    arr[i] = vec[i];
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq) || 1;
  for (let i = 0; i < arr.length; i++) arr[i] /= norm;
  return arr;
}

export interface CompileEdgeEmbeddingsOptions {
  onlyTyped?: boolean;
  onlyResolved?: boolean;
  force?: boolean;
  batchSize?: number;
  limit?: number;
}

export interface CompileEdgeEmbeddingsResult {
  derived: true;
  model: string;
  candidates: number;
  embedded: number;
  skipped: number;
  pruned: number;
  totalStored: number;
}

/**
 * Compile derived, rebuildable edge-context embeddings into SQLite `edge_embeddings`.
 * Keyed by stable `edge_key` so graph recompilation never invalidates unchanged vectors.
 * Incrementally skips unchanged edges based on (context_sha1, model) and prunes true orphans
 * against the complete `edges` table (never against a filtered/limited selection).
 */
export async function compileEdgeEmbeddings(
  db: Database.Database,
  embedder: EdgeEmbedder,
  opts: CompileEdgeEmbeddingsOptions = {},
): Promise<CompileEdgeEmbeddingsResult> {
  ensureGraphSchema(db);
  const onlyTyped = opts.onlyTyped ?? false;
  const onlyResolved = opts.onlyResolved ?? false;
  const force = opts.force ?? false;
  const batchSize =
    opts.batchSize !== undefined && Number.isFinite(opts.batchSize) && opts.batchSize > 0
      ? Math.max(1, Math.floor(opts.batchSize))
      : 64;

  const whereClauses: string[] = ["e.edge_key != ''"];
  if (onlyTyped) whereClauses.push("e.edge_type != 'related'");
  if (onlyResolved) whereClauses.push('e.resolved = 1');
  const whereSql = `WHERE ${whereClauses.join(' AND ')}`;

  const hasLimit =
    opts.limit !== undefined && Number.isFinite(opts.limit) && Math.floor(opts.limit) > 0;
  const limitVal = hasLimit ? Math.floor(opts.limit!) : null;

  const selectSql = `
    SELECT e.edge_key,
           s.title AS source_title,
           e.edge_type,
           COALESCE(t.title, e.target_raw) AS target_title,
           e.rationale
    FROM edges e
    JOIN graph_nodes s ON e.source_id = s.id
    LEFT JOIN graph_nodes t ON e.target_id = t.id
    ${whereSql}
    ORDER BY e.id ASC
    ${hasLimit ? 'LIMIT ?' : ''}
  `;

  const rows = (
    hasLimit ? db.prepare(selectSql).all(limitVal) : db.prepare(selectSql).all()
  ) as Array<{
    edge_key: string;
    source_title: string;
    edge_type: string;
    target_title: string;
    rationale: string | null;
  }>;

  const existingRows = db
    .prepare('SELECT edge_key, context_sha1, model FROM edge_embeddings')
    .all() as Array<{ edge_key: string; context_sha1: string; model: string }>;
  const existingMap = new Map(existingRows.map((r) => [r.edge_key, r]));

  // H2: Orphan detection MUST check the complete live `edges` table, never the filtered/limited slice
  const allLiveEdgeKeys = new Set(
    (
      db.prepare("SELECT DISTINCT edge_key FROM edges WHERE edge_key != ''").all() as Array<{
        edge_key: string;
      }>
    ).map((r) => r.edge_key),
  );
  const orphanKeys: string[] = [];
  for (const r of existingRows) {
    if (!allLiveEdgeKeys.has(r.edge_key)) {
      orphanKeys.push(r.edge_key);
    }
  }

  const seenCandidates = new Set<string>();
  const toEmbed: Array<{ edgeKey: string; contextText: string; contextSha1: string }> = [];
  let skipped = 0;

  for (const r of rows) {
    if (seenCandidates.has(r.edge_key)) continue;
    seenCandidates.add(r.edge_key);

    const contextText = formatEdgeContext({
      sourceTitle: r.source_title,
      edgeType: r.edge_type,
      targetTitle: r.target_title,
      rationale: r.rationale,
    });
    const contextSha1 = sha1(contextText);
    const prev = existingMap.get(r.edge_key);
    if (!force && prev && prev.context_sha1 === contextSha1 && prev.model === embedder.model) {
      skipped++;
      continue;
    }
    toEmbed.push({ edgeKey: r.edge_key, contextText, contextSha1 });
  }

  const upsertStmt = db.prepare(`
    INSERT INTO edge_embeddings (edge_key, context_text, context_sha1, model, dim, vector, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(edge_key) DO UPDATE SET
      context_text = excluded.context_text,
      context_sha1 = excluded.context_sha1,
      model = excluded.model,
      dim = excluded.dim,
      vector = excluded.vector,
      created_at = excluded.created_at
  `);
  const deleteStmt = db.prepare('DELETE FROM edge_embeddings WHERE edge_key = ?');

  const now = new Date().toISOString();
  let embedded = 0;

  for (let i = 0; i < toEmbed.length; i += batchSize) {
    const batch = toEmbed.slice(i, i + batchSize);
    const vectors = await embedder.embedBatch(
      batch.map((b) => b.contextText),
      { isQuery: false },
    );
    const tx = db.transaction(() => {
      for (let j = 0; j < batch.length; j++) {
        const vec = vectors[j];
        if (!vec || vec.length === 0) continue;
        const buf = toFloat32Buffer(vec);
        upsertStmt.run(
          batch[j].edgeKey,
          batch[j].contextText,
          batch[j].contextSha1,
          embedder.model,
          vec.length,
          buf,
          now,
        );
        embedded++;
      }
    });
    tx();
  }

  if (orphanKeys.length > 0) {
    const pruneTx = db.transaction(() => {
      for (const k of orphanKeys) deleteStmt.run(k);
    });
    pruneTx();
  }

  const totalStored = (
    db.prepare('SELECT COUNT(*) AS n FROM edge_embeddings').get() as { n: number }
  ).n;

  return {
    derived: true,
    model: embedder.model,
    candidates: seenCandidates.size,
    embedded,
    skipped,
    pruned: orphanKeys.length,
    totalStored,
  };
}

export interface SemanticEdgeHit {
  edgeId: number;
  edgeKey: string;
  sourceId: string;
  sourceTitle: string;
  sourcePath: string;
  targetId: string | null;
  targetTitle: string;
  targetPath: string | null;
  edgeType: EdgeType;
  rationale: string | null;
  validFrom: string | null;
  validUntil: string | null;
  contextText: string;
  score: number;
}

export interface SearchEdgesOptions {
  edgeTypes?: EdgeType[];
  asOf?: string;
  limit?: number;
  minScore?: number;
}

function hasEdgeEmbeddingsTable(db: Database.Database): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='edge_embeddings'")
      .get();
    if (!row) return false;
    const cols = db.prepare('PRAGMA table_info(edge_embeddings)').all() as Array<{ name: string }>;
    return cols.some((c) => c.name === 'edge_key');
  } catch {
    return false;
  }
}

/**
 * Semantic relation search over compiled edge-context embeddings.
 * Discovery tool only — filters by edge type and GateMem temporal validity (`asOf`).
 * Safe to run on read-only SQLite connections.
 */
export async function searchEdgesSemantic(
  db: Database.Database,
  embedder: EdgeEmbedder,
  query: string,
  opts: SearchEdgesOptions = {},
): Promise<SemanticEdgeHit[]> {
  if (!hasGraphNodesTable(db) || !hasEdgeEmbeddingsTable(db)) {
    return [];
  }
  const limit = opts.limit ?? 10;
  const minScore = opts.minScore ?? -1;
  const typeFilter = opts.edgeTypes && opts.edgeTypes.length > 0 ? new Set<string>(opts.edgeTypes) : null;

  const [rawQueryVec] = await embedder.embedBatch([query], { isQuery: true });
  if (!rawQueryVec || rawQueryVec.length === 0) return [];
  const queryVec = normalizeVec(rawQueryVec);

  const rows = db
    .prepare(`
      SELECT e.id AS edge_id,
             ee.edge_key,
             ee.context_text,
             ee.context_sha1,
             ee.vector,
             e.source_id,
             s.title AS source_title,
             s.path AS source_path,
             e.target_id,
             COALESCE(t.title, e.target_raw) AS target_title,
             t.path AS target_path,
             e.edge_type,
             e.rationale,
             e.valid_from,
             e.valid_until
      FROM edge_embeddings ee
      JOIN edges e ON ee.edge_key = e.edge_key
      JOIN graph_nodes s ON e.source_id = s.id
      LEFT JOIN graph_nodes t ON e.target_id = t.id
      WHERE ee.model = ?
    `)
    .all(embedder.model) as Array<{
    edge_id: number;
    edge_key: string;
    context_text: string;
    context_sha1: string;
    vector: Buffer;
    source_id: string;
    source_title: string;
    source_path: string;
    target_id: string | null;
    target_title: string;
    target_path: string | null;
    edge_type: EdgeType;
    rationale: string | null;
    valid_from: string | null;
    valid_until: string | null;
  }>;

  const hits: SemanticEdgeHit[] = [];
  for (const r of rows) {
    if (typeFilter && !typeFilter.has(r.edge_type)) continue;
    if (!isTemporallyActive(r.valid_from, r.valid_until, opts.asOf)) continue;
    // Never serve stale embedding semantics when a note title or edge rationale changed after embedding
    const expectedContext = formatEdgeContext({
      sourceTitle: r.source_title,
      edgeType: r.edge_type,
      targetTitle: r.target_title,
      rationale: r.rationale,
    });
    if (r.context_sha1 !== sha1(expectedContext)) continue;
    const vec = fromFloat32Buffer(r.vector);
    const score = cosineNormalized(queryVec, vec);
    if (score < minScore) continue;
    hits.push({
      edgeId: r.edge_id,
      edgeKey: r.edge_key,
      sourceId: r.source_id,
      sourceTitle: r.source_title,
      sourcePath: r.source_path,
      targetId: r.target_id,
      targetTitle: r.target_title,
      targetPath: r.target_path,
      edgeType: r.edge_type,
      rationale: r.rationale,
      validFrom: r.valid_from,
      validUntil: r.valid_until,
      contextText: r.context_text,
      score: Number(score.toFixed(4)),
    });
  }

  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit);
}

const DEFAULT_GGUF_FILENAME = 'hf_ggml-org_embeddinggemma-300M-Q8_0.gguf';
const DEFAULT_MODEL_ID = 'embeddinggemma-300M-Q8_0';

export function resolveCachedQmdEmbedModelPath(modelCacheDir?: string): string {
  const dir = modelCacheDir ?? path.join(os.homedir(), '.cache', 'qmd', 'models');
  return path.join(dir, DEFAULT_GGUF_FILENAME);
}

/**
 * Local GGUF embedder reusing QMD's cached `embeddinggemma-300M-Q8_0.gguf` via `node-llama-cpp`.
 * Zero extra model downloads and zero Python/PyTorch cold start.
 * Guards partial initialization and independently disposes every native resource.
 */
export async function createLocalGgufEmbedder(opts: {
  modelPath?: string;
  modelName?: string;
} = {}): Promise<EdgeEmbedder> {
  const modelPath = opts.modelPath ?? resolveCachedQmdEmbedModelPath();
  if (!fs.existsSync(modelPath)) {
    throw new Error(
      `Local GGUF embedding model not found at ${modelPath}. Run 'datacortex qmd-index --embed' once to cache it.`,
    );
  }
  const { getLlama, LlamaLogLevel } = await import('node-llama-cpp');
  let llama: Awaited<ReturnType<typeof getLlama>> | null = null;
  let model: Awaited<ReturnType<Awaited<ReturnType<typeof getLlama>>['loadModel']>> | null = null;
  let context: Awaited<
    ReturnType<Awaited<ReturnType<Awaited<ReturnType<typeof getLlama>>['loadModel']>>['createEmbeddingContext']>
  > | null = null;

  const safeDisposeAll = async (): Promise<void> => {
    const errors: unknown[] = [];
    for (const resource of [context, model, llama]) {
      if (!resource) continue;
      try {
        await resource.dispose();
      } catch (err) {
        errors.push(err);
      }
    }
    context = null;
    model = null;
    llama = null;
    if (errors.length > 0) {
      // Throw only after every teardown attempt has completed
      throw errors[0];
    }
  };

  try {
    llama = await getLlama({ logLevel: LlamaLogLevel.error });
    model = await llama.loadModel({ modelPath });
    context = await model.createEmbeddingContext();
  } catch (err) {
    try {
      await safeDisposeAll();
    } catch {
      // preserve original init error
    }
    throw err;
  }

  return {
    model: opts.modelName ?? DEFAULT_MODEL_ID,
    async embedBatch(texts: string[], embedOpts?: { isQuery?: boolean }): Promise<number[][]> {
      if (!context) throw new Error('Embedder has already been disposed.');
      const results: number[][] = [];
      for (const text of texts) {
        const formatted = embedOpts?.isQuery
          ? `task: search result | query: ${text}`
          : `title: none | text: ${text}`;
        const emb = await context.getEmbeddingFor(formatted);
        results.push(Array.from(emb.vector));
      }
      return results;
    },
    async dispose(): Promise<void> {
      await safeDisposeAll();
    },
  };
}
