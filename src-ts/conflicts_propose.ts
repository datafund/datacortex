import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import Database from 'better-sqlite3';
import {
  computeEdgeKey,
  ensureGraphSchema,
  hasGraphNodesTable,
  upsertConflictReview,
  writeFileAtomic,
} from './schema.js';
import { getSpaceQmdDbPath, resolveQmdCollections } from './qmd.js';

export class HumanConfirmationRequiredError extends Error {
  constructor(message = 'Conflict ratification requires explicit humanConfirmed: true — conflicts are never auto-asserted.') {
    super(message);
    this.name = 'HumanConfirmationRequiredError';
  }
}

export class InvalidProposalTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidProposalTransitionError';
  }
}

export interface NodeSnapshot {
  id: string;
  title: string;
  path: string;
  relPath: string;
  content: string;
}

export interface CandidatePair {
  sourceId: string;
  targetId: string;
  similarity: number;
}

export type CandidatePairProvider = (
  db: Database.Database,
  opts: { minSimilarity: number; maxPairs: number; spaceDir?: string },
) => Promise<CandidatePair[]>;

export interface ConflictJudgment {
  isConflict: boolean;
  confidence: number;
  rationale: string;
  judgeModel: string;
}

export type ConflictJudge = (source: NodeSnapshot, target: NodeSnapshot, similarity: number) => Promise<ConflictJudgment>;

export interface ConflictProposal {
  id: number;
  pairKey: string;
  sourceId: string;
  sourceTitle: string;
  sourcePath: string;
  targetId: string;
  targetTitle: string;
  targetPath: string;
  similarity: number;
  confidence: number;
  rationale: string;
  judgeModel: string;
  status: 'pending' | 'ratified' | 'rejected';
  createdAt: string;
  reviewedAt: string | null;
  reviewedBy: string | null;
}

export function canonicalPairKey(a: string, b: string): string {
  return a < b ? `${a}::${b}` : `${b}::${a}`;
}

function sha1(text: string): string {
  return crypto.createHash('sha1').update(text, 'utf8').digest('hex');
}

function localTodayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were', 'have', 'has',
  'had', 'not', 'but', 'all', 'can', 'will', 'one', 'use', 'used', 'using', 'into', 'when',
  'where', 'what', 'which', 'who', 'how', 'why', 'than', 'then', 'them', 'they', 'their',
  'there', 'here', 'been', 'being', 'also', 'only', 'more', 'most', 'some', 'such', 'each',
  'other', 'about', 'after', 'before', 'between', 'under', 'over', 'through', 'should',
  'could', 'would', 'may', 'might', 'its', 'our', 'your', 'you', 'out', 'via', 'per', 'new',
  'note', 'notes', 'file', 'files', 'md', 'http', 'https', 'www', 'com', 'org', 'true', 'false',
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
}

function readNodeExcerpt(filePath: string, maxChars = 2500): string {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const stripped = raw.startsWith('---') ? raw.replace(/^---[\s\S]*?---\s*/, '') : raw;
    return stripped.slice(0, maxChars);
  } catch {
    return '';
  }
}

function dotFloat32(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) sum += a[i] * b[i];
  return sum;
}

function normalizeFloat32(v: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < v.length; i++) normSq += v[i] * v[i];
  const norm = Math.sqrt(normSq);
  if (norm === 0) return v;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / norm;
  return out;
}

/**
 * Default similarity pair provider:
 * 1) Uses QMD's sqlite-vec embeddings (`vectors_by_collection`) when available for the space;
 * 2) Falls back to legacy `embeddings` table in `knowledge.db` if populated;
 * 3) Falls back to token Jaccard over note titles + bodies.
 */
export const defaultCandidatePairProvider: CandidatePairProvider = async (db, opts) => {
  const nodes = db
    .prepare(
      'SELECT id, path, title FROM graph_nodes WHERE is_stub = 0 AND word_count >= 25 ORDER BY word_count DESC LIMIT 400',
    )
    .all() as Array<{ id: string; path: string; title: string }>;

  if (nodes.length < 2) return [];

  const pathToNodeId = new Map<string, string>();
  for (const n of nodes) pathToNodeId.set(n.path, n.id);

  // Attempt 1: QMD sqlite-vec vectors (seq=0 lead chunk per active doc)
  const vectors: Array<{ nodeId: string; vec: Float32Array }> = [];
  if (opts.spaceDir) {
    const qmdPath = getSpaceQmdDbPath(opts.spaceDir);
    if (fs.existsSync(qmdPath)) {
      let qmdDb: Database.Database | null = null;
      try {
        const sqliteVec = await import('sqlite-vec');
        qmdDb = new Database(qmdPath, { readonly: true });
        sqliteVec.load(qmdDb);
        const collections = resolveQmdCollections(opts.spaceDir);
        const rows = qmdDb
          .prepare(`
            SELECT d.collection AS collection, d.path AS rel_path, v.embedding AS emb
            FROM documents d
            JOIN vector_rows vr ON vr.hash = d.hash AND vr.seq = 0
            JOIN vectors_by_collection v ON v.rowid = vr.id
            WHERE d.active = 1
          `)
          .all() as Array<{ collection: string; rel_path: string; emb: Buffer }>;
        for (const r of rows) {
          const colRoot = collections[r.collection]?.path;
          if (!colRoot) continue; // Ignore unknown QMD collections rather than binding to unrelated local paths
          const nodeId = pathToNodeId.get(path.join(colRoot, r.rel_path));
          if (!nodeId || !r.emb) continue;
          const ab = r.emb.buffer.slice(r.emb.byteOffset, r.emb.byteOffset + r.emb.byteLength);
          vectors.push({ nodeId, vec: normalizeFloat32(new Float32Array(ab)) });
        }
      } catch {
        // Fall through to legacy/lexical providers
      } finally {
        qmdDb?.close();
      }
    }
  }

  // Attempt 2: legacy knowledge.db `embeddings` table
  if (vectors.length < 2) {
    try {
      const hasLegacy = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='embeddings'")
        .get();
      if (hasLegacy) {
        const rows = db
          .prepare(`
            SELECT f.path, e.embedding
            FROM embeddings e
            JOIN files f ON f.id = e.file_id
            LIMIT 400
          `)
          .all() as Array<{ path: string; embedding: Buffer }>;
        for (const r of rows) {
          const nodeId = pathToNodeId.get(r.path);
          if (!nodeId || !r.embedding) continue;
          const ab = r.embedding.buffer.slice(
            r.embedding.byteOffset,
            r.embedding.byteOffset + r.embedding.byteLength,
          );
          vectors.push({ nodeId, vec: normalizeFloat32(new Float32Array(ab)) });
        }
      }
    } catch {
      // Ignore if legacy schema absent
    }
  }

  const pairs: CandidatePair[] = [];

  if (vectors.length >= 2) {
    const dedup = new Map<string, Float32Array>();
    for (const v of vectors) {
      if (!dedup.has(v.nodeId)) dedup.set(v.nodeId, v.vec);
    }
    const items = Array.from(dedup.entries());
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const sim = dotFloat32(items[i][1], items[j][1]);
        if (sim >= opts.minSimilarity && sim < 0.995) {
          pairs.push({
            sourceId: items[i][0],
            targetId: items[j][0],
            similarity: Number(sim.toFixed(4)),
          });
        }
      }
    }
  } else {
    // Attempt 3: lightweight token Jaccard fallback
    const tokenSets = nodes.map((n) => ({
      id: n.id,
      tokens: new Set(tokenize(`${n.title} ${readNodeExcerpt(n.path, 800)}`)),
    }));
    for (let i = 0; i < tokenSets.length; i++) {
      const a = tokenSets[i];
      if (a.tokens.size < 4) continue;
      for (let j = i + 1; j < tokenSets.length; j++) {
        const b = tokenSets[j];
        if (b.tokens.size < 4) continue;
        let inter = 0;
        for (const t of a.tokens) if (b.tokens.has(t)) inter++;
        const union = a.tokens.size + b.tokens.size - inter;
        const jaccard = union > 0 ? inter / union : 0;
        if (jaccard >= opts.minSimilarity && jaccard < 0.98) {
          pairs.push({
            sourceId: a.id,
            targetId: b.id,
            similarity: Number(jaccard.toFixed(4)),
          });
        }
      }
    }
  }

  pairs.sort((a, b) => b.similarity - a.similarity);
  return pairs.slice(0, opts.maxPairs);
};

const NEGATIVE_DIRECTIVES = [
  /\bnever\b/i,
  /\bmust not\b/i,
  /\bdo not\b/i,
  /\bdon't\b/i,
  /\bforbid(?:s|den)?\b/i,
  /\bprohibit(?:s|ed)?\b/i,
  /\bdeprecated\b/i,
  /\bavoid\b/i,
  /\bwithout\b/i,
  /\bno longer\b/i,
];

const POSITIVE_DIRECTIVES = [
  /\balways\b/i,
  /\bmust\b(?!\s+not)/i,
  /\brequire(?:s|d)?\b/i,
  /\bmandate(?:s|d)?\b/i,
  /\bdirectly\b/i,
  /\bshould\b(?!\s+not)/i,
  /\benforce(?:s|d)?\b/i,
];

function extractDirectiveSentence(text: string, patterns: RegExp[]): string | null {
  const sentences = text.split(/(?<=[.!?])\s+|\n+/);
  for (const s of sentences) {
    const trimmed = s.trim();
    if (trimmed.length < 18 || trimmed.length > 260) continue;
    if (trimmed.startsWith('#') || trimmed.startsWith('```') || trimmed.startsWith('|')) continue;
    if (patterns.some((re) => re.test(trimmed))) return trimmed;
  }
  return null;
}

/**
 * Deterministic local tension heuristic judge (zero API cost).
 * Flags pairs with high topical similarity + opposing normative polarity on shared concepts.
 * Callers can pass an LLM judge callback via `opts.judge` for frontier-model evaluation.
 */
export const defaultHeuristicConflictJudge: ConflictJudge = async (source, target, similarity) => {
  const srcTokens = new Set(tokenize(`${source.title} ${source.content}`));
  const tgtTokens = new Set(tokenize(`${target.title} ${target.content}`));
  const shared: string[] = [];
  for (const t of srcTokens) {
    if (tgtTokens.has(t)) shared.push(t);
  }

  const srcNeg = extractDirectiveSentence(source.content, NEGATIVE_DIRECTIVES);
  const srcPos = extractDirectiveSentence(source.content, POSITIVE_DIRECTIVES);
  const tgtNeg = extractDirectiveSentence(target.content, NEGATIVE_DIRECTIVES);
  const tgtPos = extractDirectiveSentence(target.content, POSITIVE_DIRECTIVES);

  let opposingPair: [string, string] | null = null;
  if (srcNeg && tgtPos) {
    opposingPair = [srcNeg, tgtPos];
  } else if (srcPos && tgtNeg) {
    opposingPair = [srcPos, tgtNeg];
  }

  if (!opposingPair || shared.length < 3) {
    return {
      isConflict: false,
      confidence: 0,
      rationale: 'No opposing normative directives detected on shared topic terms.',
      judgeModel: 'heuristic-polarity-v1',
    };
  }

  const sampleTerms = shared.slice(0, 5).join(', ');
  const excerptA = opposingPair[0].slice(0, 120);
  const excerptB = opposingPair[1].slice(0, 120);
  const confidence = Number(Math.min(0.85, 0.45 + similarity * 0.4).toFixed(3));

  return {
    isConflict: true,
    confidence,
    rationale: `Potential tension on [${sampleTerms}]: "${excerptA}" vs "${excerptB}"`,
    judgeModel: 'heuristic-polarity-v1',
  };
};

export interface GeminiConflictJudgeOptions {
  apiKey: string;
  model?: string;
  endpointBase?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function stripJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

/**
 * External LLM conflict judge backed by the Gemini REST API.
 * Caller supplies the API key (for example via the local credentials broker);
 * this module never reads `.env` files and never echoes the key in URLs or errors.
 * Proposals still land ONLY as `status = 'pending'` and require human ratification.
 */
export function createGeminiConflictJudge(opts: GeminiConflictJudgeOptions): ConflictJudge {
  const apiKey = opts.apiKey.trim();
  if (!apiKey) {
    throw new Error('createGeminiConflictJudge requires a non-empty apiKey.');
  }
  const model = opts.model ?? 'gemini-2.5-flash';
  const endpointBase = (opts.endpointBase ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;

  return async (source, target, similarity): Promise<ConflictJudgment> => {
    const prompt = [
      'You are an epistemic consistency reviewer for a personal knowledge graph.',
      'Determine whether Note A and Note B make genuinely conflicting or mutually incompatible claims, rules, or architectural decisions.',
      'Related or complementary notes are NOT conflicts. Only mark isConflict=true when following or believing both simultaneously creates a concrete contradiction.',
      'Respond with strict JSON only: {"isConflict": boolean, "confidence": number (0.0 to 1.0), "rationale": "one-line explanation"}',
      '',
      `Embedding similarity: ${similarity.toFixed(4)}`,
      `--- Note A: ${source.title} (${source.relPath}) ---`,
      source.content.slice(0, 1800),
      '',
      `--- Note B: ${target.title} (${target.relPath}) ---`,
      target.content.slice(0, 1800),
    ].join('\n');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let payload: {
      candidates?: Array<{
        content?: {
          parts?: Array<{ text?: string }>;
        };
      }>;
    };
    try {
      const res = await fetchImpl(`${endpointBase}/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json',
          },
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`Gemini conflict judge failed with HTTP ${res.status} (${model}).`);
      }

      // M6: Keep timeout active through body consumption so a stalled response body cannot hang
      payload = (await res.json()) as typeof payload;
    } finally {
      clearTimeout(timer);
    }

    const rawText = payload?.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
    if (!rawText.trim()) {
      return {
        isConflict: false,
        confidence: 0,
        rationale: 'Empty response from Gemini judge.',
        judgeModel: `gemini:${model}`,
      };
    }

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(stripJsonFence(rawText));
    } catch {
      return {
        isConflict: false,
        confidence: 0,
        rationale: 'Unparseable JSON response from Gemini judge.',
        judgeModel: `gemini:${model}`,
      };
    }

    if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
      return {
        isConflict: false,
        confidence: 0,
        rationale: 'Invalid non-object JSON payload from Gemini judge.',
        judgeModel: `gemini:${model}`,
      };
    }

    const parsed = parsedRaw as { isConflict?: unknown; confidence?: unknown; rationale?: unknown };
    // M6: Strict boolean validation — never coerce `"false"` into `true`
    if (typeof parsed.isConflict !== 'boolean') {
      return {
        isConflict: false,
        confidence: 0,
        rationale: 'Invalid non-boolean isConflict field from Gemini judge.',
        judgeModel: `gemini:${model}`,
      };
    }

    const rawConf = typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
      ? parsed.confidence
      : 0;
    const confidence = Number(Math.max(0, Math.min(1, rawConf)).toFixed(3));
    const rationale =
      typeof parsed.rationale === 'string' && parsed.rationale.trim()
        ? parsed.rationale.trim().replace(/\s+/g, ' ').slice(0, 320)
        : 'No rationale returned by Gemini judge.';

    return {
      isConflict: parsed.isConflict,
      confidence,
      rationale,
      judgeModel: `gemini:${model}`,
    };
  };
}

export interface ProposeConflictsOptions {
  spaceDir?: string;
  pairProvider?: CandidatePairProvider;
  judge?: ConflictJudge;
  minSimilarity?: number;
  minConfidence?: number;
  maxPairsToJudge?: number;
  limit?: number;
}

/**
 * Discover candidate `conflicts_with` edges and stage them as `status = 'pending'` proposals.
 * HARD BOUNDARY: Never writes to `edges` and never mutates any markdown file.
 */
export async function proposeConflicts(
  db: Database.Database,
  opts: ProposeConflictsOptions = {},
): Promise<ConflictProposal[]> {
  ensureGraphSchema(db);
  const minSimilarity = opts.minSimilarity ?? 0.72;
  const minConfidence = opts.minConfidence ?? 0.5;
  const limit = opts.limit ?? 10;
  const maxPairs = opts.maxPairsToJudge ?? Math.max(limit * 5, 25);
  const provider = opts.pairProvider ?? defaultCandidatePairProvider;
  const judge = opts.judge ?? defaultHeuristicConflictJudge;

  const candidatePairs = await provider(db, {
    minSimilarity,
    maxPairs,
    spaceDir: opts.spaceDir,
  });

  const existingConflictKeys = new Set<string>();
  const conflictRows = db
    .prepare(
      "SELECT source_id, target_id FROM edges WHERE edge_type = 'conflicts_with' AND target_id IS NOT NULL",
    )
    .all() as Array<{ source_id: string; target_id: string }>;
  for (const r of conflictRows) {
    existingConflictKeys.add(canonicalPairKey(r.source_id, r.target_id));
  }

  const existingProposals = new Map<
    string,
    { id: number; status: string; source_sha1: string | null; target_sha1: string | null }
  >();
  for (const r of db
    .prepare('SELECT id, pair_key, status, source_sha1, target_sha1 FROM conflict_proposals')
    .all() as Array<{
    id: number;
    pair_key: string;
    status: string;
    source_sha1: string | null;
    target_sha1: string | null;
  }>) {
    existingProposals.set(r.pair_key, {
      id: r.id,
      status: r.status,
      source_sha1: r.source_sha1,
      target_sha1: r.target_sha1,
    });
  }

  const nodeStmt = db.prepare(
    'SELECT id, title, path, rel_path, content_sha1 FROM graph_nodes WHERE id = ? LIMIT 1',
  );
  const insertStmt = db.prepare(`
    INSERT INTO conflict_proposals (
      pair_key, source_id, target_id, source_sha1, target_sha1,
      similarity, confidence, rationale, judge_model, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
  `);
  const refreshStmt = db.prepare(`
    UPDATE conflict_proposals
    SET source_id = ?, target_id = ?, source_sha1 = ?, target_sha1 = ?,
        similarity = ?, confidence = ?, rationale = ?, judge_model = ?, created_at = ?
    WHERE id = ? AND status = 'pending'
  `);
  const deleteStaleStmt = db.prepare(
    "DELETE FROM conflict_proposals WHERE id = ? AND status = 'pending'",
  );

  const created: ConflictProposal[] = [];
  const now = new Date().toISOString();

  for (const pair of candidatePairs) {
    if (created.length >= limit) break;
    if (pair.sourceId === pair.targetId) continue;
    if (pair.similarity < minSimilarity) continue;

    const pairKey = canonicalPairKey(pair.sourceId, pair.targetId);
    if (existingConflictKeys.has(pairKey)) continue;

    const srcRow = nodeStmt.get(pair.sourceId) as
      | { id: string; title: string; path: string; rel_path: string; content_sha1: string }
      | undefined;
    const tgtRow = nodeStmt.get(pair.targetId) as
      | { id: string; title: string; path: string; rel_path: string; content_sha1: string }
      | undefined;
    if (!srcRow || !tgtRow) continue;

    // Respect human decisions (`ratified`/`rejected`) and fresh `pending` proposals;
    // allow refreshing stale `pending` proposals whose source or target SHA changed (New-M4).
    const existingProp = existingProposals.get(pairKey);
    if (existingProp) {
      if (existingProp.status !== 'pending') continue;
      const shasMatch =
        existingProp.source_sha1 === srcRow.content_sha1 &&
        existingProp.target_sha1 === tgtRow.content_sha1;
      if (shasMatch) continue;
    }

    const srcSnap: NodeSnapshot = {
      id: srcRow.id,
      title: srcRow.title,
      path: srcRow.path,
      relPath: srcRow.rel_path,
      content: readNodeExcerpt(srcRow.path),
    };
    const tgtSnap: NodeSnapshot = {
      id: tgtRow.id,
      title: tgtRow.title,
      path: tgtRow.path,
      relPath: tgtRow.rel_path,
      content: readNodeExcerpt(tgtRow.path),
    };

    const verdict = await judge(srcSnap, tgtSnap, pair.similarity);
    if (!verdict.isConflict || verdict.confidence < minConfidence) {
      // If a previously pending stale proposal no longer conflicts after edits, remove the obsolete row
      if (existingProp && existingProp.status === 'pending') {
        deleteStaleStmt.run(existingProp.id);
        existingProposals.delete(pairKey);
      }
      continue;
    }

    let proposalId: number;
    if (existingProp && existingProp.status === 'pending') {
      const upd = refreshStmt.run(
        srcRow.id,
        tgtRow.id,
        srcRow.content_sha1,
        tgtRow.content_sha1,
        pair.similarity,
        verdict.confidence,
        verdict.rationale,
        verdict.judgeModel,
        now,
        existingProp.id,
      );
      if (upd.changes !== 1) continue;
      proposalId = existingProp.id;
    } else {
      const info = insertStmt.run(
        pairKey,
        srcRow.id,
        tgtRow.id,
        srcRow.content_sha1,
        tgtRow.content_sha1,
        pair.similarity,
        verdict.confidence,
        verdict.rationale,
        verdict.judgeModel,
        now,
      );
      proposalId = Number(info.lastInsertRowid);
    }

    existingProposals.set(pairKey, {
      id: proposalId,
      status: 'pending',
      source_sha1: srcRow.content_sha1,
      target_sha1: tgtRow.content_sha1,
    });

    created.push({
      id: proposalId,
      pairKey,
      sourceId: srcRow.id,
      sourceTitle: srcRow.title,
      sourcePath: srcRow.path,
      targetId: tgtRow.id,
      targetTitle: tgtRow.title,
      targetPath: tgtRow.path,
      similarity: pair.similarity,
      confidence: verdict.confidence,
      rationale: verdict.rationale,
      judgeModel: verdict.judgeModel,
      status: 'pending',
      createdAt: now,
      reviewedAt: null,
      reviewedBy: null,
    });
  }

  return created;
}

function hasConflictProposalsTable(db: Database.Database): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conflict_proposals'")
      .get();
    return Boolean(row);
  } catch {
    return false;
  }
}

export function listConflictProposals(
  db: Database.Database,
  opts: { status?: 'pending' | 'ratified' | 'rejected' | 'all'; limit?: number } = {},
): ConflictProposal[] {
  if (!hasGraphNodesTable(db) || !hasConflictProposalsTable(db)) {
    return [];
  }
  const status = opts.status ?? 'pending';
  const limit = opts.limit ?? 50;
  const whereSql = status === 'all' ? '' : 'WHERE cp.status = ?';
  const sql = `
    SELECT cp.*,
           s.title AS source_title, s.path AS source_path,
           t.title AS target_title, t.path AS target_path
    FROM conflict_proposals cp
    JOIN graph_nodes s ON cp.source_id = s.id
    JOIN graph_nodes t ON cp.target_id = t.id
    ${whereSql}
    ORDER BY cp.confidence DESC, cp.created_at DESC
    LIMIT ?
  `;
  const rows = (status === 'all'
    ? db.prepare(sql).all(limit)
    : db.prepare(sql).all(status, limit)) as Array<{
    id: number;
    pair_key: string;
    source_id: string;
    source_title: string;
    source_path: string;
    target_id: string;
    target_title: string;
    target_path: string;
    similarity: number;
    confidence: number;
    rationale: string;
    judge_model: string;
    status: 'pending' | 'ratified' | 'rejected';
    created_at: string;
    reviewed_at: string | null;
    reviewed_by: string | null;
  }>;

  return rows.map((r) => ({
    id: r.id,
    pairKey: r.pair_key,
    sourceId: r.source_id,
    sourceTitle: r.source_title,
    sourcePath: r.source_path,
    targetId: r.target_id,
    targetTitle: r.target_title,
    targetPath: r.target_path,
    similarity: r.similarity,
    confidence: r.confidence,
    rationale: r.rationale,
    judgeModel: r.judge_model,
    status: r.status,
    createdAt: r.created_at,
    reviewedAt: r.reviewed_at,
    reviewedBy: r.reviewed_by,
  }));
}

export interface RatifyProposalOptions {
  proposalId: number;
  decision: 'ratify' | 'reject';
  humanConfirmed: boolean;
  rationaleOverride?: string;
  reviewedBy?: string;
  spaceDir?: string;
  forceStale?: boolean;
}

export interface RatifyProposalResult {
  proposalId: number;
  status: 'ratified' | 'rejected';
  writtenToFile: string | null;
  edgeInserted: boolean;
  rationale: string;
}

function inferSpaceDir(sourcePath: string, sourceRelPath: string): string | null {
  const normSource = path.resolve(sourcePath);
  const normRel = sourceRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const posixSource = normSource.replace(/\\/g, '/');
  if (normRel && posixSource.endsWith(`/${normRel}`)) {
    return normSource.slice(0, normSource.length - normRel.length - 1);
  }
  return null;
}

/**
 * Insert a structured `conflicts_with` edge entry into YAML frontmatter so:
 * - Target identity uses unambiguous `relPath` (safe across duplicate titles / special chars),
 * - `valid_from` is persisted verbatim in YAML (zero temporal drift on recompile),
 * - Body content (including any unclosed code fences) is preserved byte-for-byte.
 */
function upsertConflictInFrontmatter(
  content: string,
  entry: { target: string; rationale: string; validFrom: string },
): { updated: string; changed: boolean } {
  let fm: Record<string, unknown> = {};
  let body = content;
  let newline = content.includes('\r\n') ? '\r\n' : '\n';

  if (content.startsWith('---')) {
    const emptyMatch = content.match(/^---\r?\n---(?:\r?\n|$)/);
    const fullMatch = emptyMatch ? null : content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (emptyMatch) {
      body = content.slice(emptyMatch[0].length);
    } else if (fullMatch) {
      const loaded = yaml.load(fullMatch[1], { schema: yaml.CORE_SCHEMA });
      if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
        fm = loaded as Record<string, unknown>;
      }
      body = content.slice(fullMatch[0].length);
    }
  }

  const edgesList: Array<Record<string, unknown>> = Array.isArray(fm.edges)
    ? [...(fm.edges as Array<Record<string, unknown>>)]
    : [];

  const targetLower = entry.target.trim().toLowerCase();
  const alreadyPresent = edgesList.some(
    (e) =>
      e &&
      typeof e === 'object' &&
      String(e.type ?? e.relation ?? '').toLowerCase() === 'conflicts_with' &&
      String(e.target ?? '').replace(/^\[\[|\]\]$/g, '').trim().toLowerCase() === targetLower,
  );

  if (alreadyPresent) {
    return { updated: content, changed: false };
  }

  edgesList.push({
    target: entry.target,
    type: 'conflicts_with',
    rationale: entry.rationale,
    valid_from: entry.validFrom,
  });
  fm.edges = edgesList;

  const dumped = yaml.dump(fm, { lineWidth: 120, noRefs: true }).trimEnd();
  const updated = `---${newline}${dumped.replace(/\r?\n/g, newline)}${newline}---${newline}${body}`;
  return { updated, changed: true };
}

/**
 * Human ratification gate for candidate conflict proposals (CLI-only).
 * - Structurally refuses any call where `humanConfirmed !== true`.
 * - Rejects invalid `decision` values (fail-closed) and invalid status transitions.
 * - Verifies source file content hash against discovery snapshot before writing.
 * - Persists review decisions to `<space>/.datacore/conflict-reviews.yaml` (DIP-0004).
 * - On `ratify`, writes structured frontmatter edge atomically to source markdown FIRST,
 *   then syncs SQLite `edges` with identical `target_raw`, `syntax`, and `valid_from`.
 */
export function ratifyConflictProposal(
  db: Database.Database,
  opts: RatifyProposalOptions,
): RatifyProposalResult {
  if (opts.humanConfirmed !== true) {
    throw new HumanConfirmationRequiredError();
  }
  // C2: Fail-closed decision validation before any DB or file I/O
  if (opts.decision !== 'ratify' && opts.decision !== 'reject') {
    throw new Error(`Invalid decision '${String(opts.decision)}'. Expected 'ratify' or 'reject'.`);
  }
  ensureGraphSchema(db);

  const runSerialized = db.transaction((): RatifyProposalResult => {
    const row = db
      .prepare(`
        SELECT cp.*,
               s.title AS source_title, s.path AS source_path, s.rel_path AS source_rel_path,
               t.title AS target_title, t.path AS target_path, t.rel_path AS target_rel_path
        FROM conflict_proposals cp
        JOIN graph_nodes s ON cp.source_id = s.id
        JOIN graph_nodes t ON cp.target_id = t.id
        WHERE cp.id = ?
        LIMIT 1
      `)
      .get(opts.proposalId) as
      | {
          id: number;
          pair_key: string;
          source_id: string;
          target_id: string;
          source_sha1: string | null;
          target_sha1: string | null;
          similarity: number;
          confidence: number;
          judge_model: string;
          created_at: string;
          source_title: string;
          source_path: string;
          source_rel_path: string;
          target_title: string;
          target_path: string;
          target_rel_path: string;
          rationale: string;
          status: string;
        }
      | undefined;

    if (!row) {
      throw new Error(`Conflict proposal #${opts.proposalId} not found.`);
    }

    // H4: Enforce legal state-machine transitions (`pending` -> `ratified` | `rejected` only) inside BEGIN IMMEDIATE
    if (row.status !== 'pending') {
      throw new InvalidProposalTransitionError(
        `Invalid proposal transition: proposal #${row.id} is already '${row.status}' and cannot transition to '${opts.decision}'.`,
      );
    }

    const now = new Date().toISOString();
    const todayIso = localTodayIso();
    const reviewer = (opts.reviewedBy ?? 'owner').trim() || 'owner';
    const finalRationale = (opts.rationaleOverride?.trim() || row.rationale).replace(/\s+/g, ' ');
    const spaceDir = opts.spaceDir ?? inferSpaceDir(row.source_path, row.source_rel_path);

    if (opts.decision === 'reject') {
      // New-H1 (DIP-0004): Persist authoritative review YAML BEFORE committing SQLite state so
      // a filesystem failure leaves SQLite `'pending'` and retryable.
      if (spaceDir) {
        upsertConflictReview(spaceDir, {
          pairKey: row.pair_key,
          sourceId: row.source_id,
          targetId: row.target_id,
          sourceRelPath: row.source_rel_path,
          targetRelPath: row.target_rel_path,
          sourceSha1: row.source_sha1,
          targetSha1: row.target_sha1,
          status: 'rejected',
          rationale: finalRationale,
          similarity: row.similarity,
          confidence: row.confidence,
          judgeModel: row.judge_model,
          createdAt: row.created_at,
          reviewedAt: now,
          reviewedBy: reviewer,
        });
      }

      const upd = db
        .prepare(
          "UPDATE conflict_proposals SET status = 'rejected', reviewed_at = ?, reviewed_by = ? WHERE id = ? AND status = 'pending'",
        )
        .run(now, reviewer, row.id);
      if (upd.changes !== 1) {
        throw new InvalidProposalTransitionError(
          `Concurrent transition detected on proposal #${row.id}.`,
        );
      }

      return {
        proposalId: row.id,
        status: 'rejected',
        writtenToFile: null,
        edgeInserted: false,
        rationale: finalRationale,
      };
    }

    // Ratify: verify BOTH source and target files exist and neither drifted since discovery (H4)
    if (!fs.existsSync(row.source_path)) {
      throw new Error(`Source markdown file no longer exists at ${row.source_path}; recompile space first.`);
    }
    if (!fs.existsSync(row.target_path)) {
      throw new Error(`Target markdown file no longer exists at ${row.target_path}; recompile space first.`);
    }

    const currentContent = fs.readFileSync(row.source_path, 'utf8');
    const targetContent = fs.readFileSync(row.target_path, 'utf8');
    const liveSourceSha1 = sha1(currentContent);
    const liveTargetSha1 = sha1(targetContent);

    if (!opts.forceStale) {
      if (!row.source_sha1 || liveSourceSha1 !== row.source_sha1) {
        throw new Error(
          `Source note '${row.source_rel_path}' was modified (or lacks a snapshot hash) since proposal #${row.id} was created (stale content hash). Re-run compile + proposeConflicts before ratifying.`,
        );
      }
      if (!row.target_sha1 || liveTargetSha1 !== row.target_sha1) {
        throw new Error(
          `Target note '${row.target_rel_path}' was modified (or lacks a snapshot hash) since proposal #${row.id} was created (stale content hash). Re-run compile + proposeConflicts before ratifying.`,
        );
      }
    }

    // Unambiguous target identity via target's space-relative path (immune to duplicate titles / unclosed fences)
    const targetIdentifier = row.target_rel_path;
    const { updated, changed } = upsertConflictInFrontmatter(currentContent, {
      target: targetIdentifier,
      rationale: finalRationale,
      validFrom: todayIso,
    });

    // Write authoritative source markdown FIRST (DIP-0004), then persist conflict-reviews.yaml,
    // then commit SQLite. If source markdown write fails, conflict-reviews.yaml is never written
    // as `ratified` and SQLite rolls back to `pending` (cleanly retryable, zero split-brain).
    let writtenToFile: string | null = null;
    if (changed) {
      writeFileAtomic(row.source_path, updated);
      writtenToFile = row.source_path;
    }

    if (spaceDir) {
      upsertConflictReview(spaceDir, {
        pairKey: row.pair_key,
        sourceId: row.source_id,
        targetId: row.target_id,
        sourceRelPath: row.source_rel_path,
        targetRelPath: row.target_rel_path,
        sourceSha1: sha1(updated),
        targetSha1: liveTargetSha1,
        status: 'ratified',
        rationale: finalRationale,
        similarity: row.similarity,
        confidence: row.confidence,
        judgeModel: row.judge_model,
        createdAt: row.created_at,
        reviewedAt: now,
        reviewedBy: reviewer,
      });
    }

    const upd = db
      .prepare(
        "UPDATE conflict_proposals SET status = 'ratified', rationale = ?, reviewed_at = ?, reviewed_by = ? WHERE id = ? AND status = 'pending'",
      )
      .run(finalRationale, now, reviewer, row.id);
    if (upd.changes !== 1) {
      throw new InvalidProposalTransitionError(
        `Concurrent transition detected on proposal #${row.id}.`,
      );
    }

    let edgeInserted = false;
    const edgeKey = computeEdgeKey({
      sourceId: row.source_id,
      targetId: row.target_id,
      targetRaw: targetIdentifier,
      edgeType: 'conflicts_with',
      syntax: 'frontmatter',
      validFrom: todayIso,
      validUntil: null,
    });

    const existingEdge = db
      .prepare(
        "SELECT id FROM edges WHERE source_id = ? AND target_id = ? AND edge_type = 'conflicts_with' LIMIT 1",
      )
      .get(row.source_id, row.target_id) as { id: number } | undefined;

    if (!existingEdge) {
      db.prepare(`
        INSERT INTO edges (
          edge_key, source_id, target_id, target_raw, edge_type, syntax, rationale,
          valid_from, is_cross_space, resolved, compiled_at
        ) VALUES (?, ?, ?, ?, 'conflicts_with', 'frontmatter', ?, ?, 0, 1, ?)
      `).run(
        edgeKey,
        row.source_id,
        row.target_id,
        targetIdentifier,
        finalRationale,
        todayIso,
        now,
      );
      edgeInserted = true;
    }

    return {
      proposalId: row.id,
      status: 'ratified',
      writtenToFile,
      edgeInserted,
      rationale: finalRationale,
    };
  });

  return runSerialized.immediate();
}
