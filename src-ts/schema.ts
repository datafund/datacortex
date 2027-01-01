import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';
import Database from 'better-sqlite3';

export const VALID_EDGE_TYPES = [
  'related',
  'extends',
  'implements',
  'supersedes',
  'requires',
  'conflicts_with',
] as const;

export type EdgeType = (typeof VALID_EDGE_TYPES)[number];

export const VALID_EDGE_TYPE_SET: ReadonlySet<string> = new Set(VALID_EDGE_TYPES);

export const LINEAGE_EDGE_TYPES: readonly EdgeType[] = [
  'extends',
  'implements',
  'supersedes',
  'requires',
];

export const EPISTEMIC_TIERS = {
  T1: {
    code: 'T1',
    label: 'replicated_ablation',
    description: 'Replicated empirical validation / ablation',
    plurCommitment: 'locked',
  },
  T2: {
    code: 'T2',
    label: 'single_ablation',
    description: 'Single measured experiment or benchmark',
    plurCommitment: 'decided',
  },
  T3: {
    code: 'T3',
    label: 'production_adoption',
    description: 'Observed in production use',
    plurCommitment: 'decided',
  },
  T4: {
    code: 'T4',
    label: 'practitioner_lore',
    description: 'Practitioner heuristic or documented pattern',
    plurCommitment: 'leaning',
  },
  T5: {
    code: 'T5',
    label: 'untested_hypothesis',
    description: 'Untested hypothesis or early proposal',
    plurCommitment: 'exploring',
  },
} as const;

export type EpistemicTierCode = keyof typeof EPISTEMIC_TIERS;

const TIER_LABEL_TO_CODE: Record<string, EpistemicTierCode> = {
  t1: 'T1',
  replicated_ablation: 'T1',
  'replicated-ablation': 'T1',
  t2: 'T2',
  single_ablation: 'T2',
  'single-ablation': 'T2',
  t3: 'T3',
  production_adoption: 'T3',
  'production-adoption': 'T3',
  t4: 'T4',
  practitioner_lore: 'T4',
  'practitioner-lore': 'T4',
  t5: 'T5',
  untested_hypothesis: 'T5',
  'untested-hypothesis': 'T5',
};

export function normalizeEpistemicTier(raw: unknown): EpistemicTierCode | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  return TIER_LABEL_TO_CODE[key] ?? null;
}

/**
 * Normalize an ISO date or timestamp string (e.g. "2027-01-01T00:00:00Z") to "YYYY-MM-DD".
 */
export function normalizeIsoDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : trimmed;
}

/**
 * Stable deterministic key for an edge across recompiles, decoupled from volatile SQLite rowids.
 */
export function computeEdgeKey(input: {
  sourceId: string;
  targetRaw: string;
  edgeType: string;
  targetId?: string | null;
  syntax?: string | null;
  validFrom?: string | null;
  validUntil?: string | null;
}): string {
  const payload = [
    input.sourceId,
    (input.syntax ?? '').trim().toLowerCase(),
    (input.targetId ?? '').trim(),
    input.targetRaw.trim().toLowerCase(),
    input.edgeType.trim().toLowerCase(),
    normalizeIsoDate(input.validFrom) ?? '',
    normalizeIsoDate(input.validUntil) ?? '',
  ].join('\0');
  return crypto.createHash('sha1').update(payload, 'utf8').digest('hex');
}

export interface SpaceInfo {
  key: string;
  dirName: string;
  spaceDir: string;
  dbPath: string;
  graphJsonPath: string;
  qmdDbPath: string;
  scanPaths: string[];
}

export const DEFAULT_SCAN_SUBDIRS = [
  '3-knowledge',
  '0-inbox',
  '1-active',
  '1-tracks/research',
  'journal',
  'notes/journals',
] as const;

export function discoverSpaces(dataRoot: string): Record<string, SpaceInfo> {
  const spaces: Record<string, SpaceInfo> = {};
  if (!fs.existsSync(dataRoot)) return spaces;

  for (const entry of fs.readdirSync(dataRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !/^\d/.test(entry.name)) continue;
    const key = entry.name.includes('-') ? entry.name.split('-').slice(1).join('-') : entry.name;
    const spaceDir = path.join(dataRoot, entry.name);
    const scanPaths = DEFAULT_SCAN_SUBDIRS
      .map((sub) => path.join(spaceDir, sub))
      .filter((p) => fs.existsSync(p) && fs.statSync(p).isDirectory());

    spaces[key] = {
      key,
      dirName: entry.name,
      spaceDir,
      dbPath: path.join(spaceDir, '.datacore', 'knowledge.db'),
      graphJsonPath: path.join(spaceDir, '.datacore', 'graph.json'),
      qmdDbPath: path.join(spaceDir, '.datacore', 'qmd.sqlite'),
      scanPaths,
    };
  }
  return spaces;
}

export interface ConflictReviewRecord {
  pairKey: string;
  sourceId: string;
  targetId: string;
  sourceRelPath?: string;
  targetRelPath?: string;
  sourceSha1?: string | null;
  targetSha1?: string | null;
  status: 'ratified' | 'rejected';
  rationale: string;
  similarity: number;
  confidence: number;
  judgeModel: string;
  createdAt: string;
  reviewedAt: string;
  reviewedBy: string;
}

export function getConflictReviewsPath(spaceDir: string): string {
  return path.join(spaceDir, '.datacore', 'conflict-reviews.yaml');
}

export function loadConflictReviews(spaceDir: string): ConflictReviewRecord[] {
  const filePath = getConflictReviewsPath(spaceDir);
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = yaml.load(raw, { schema: yaml.CORE_SCHEMA });
  } catch (err) {
    throw new Error(
      `Failed to parse authoritative conflict reviews at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (parsed === null || parsed === undefined) return [];
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid conflict reviews format at ${filePath}: expected YAML mapping.`);
  }
  const reviewsField = (parsed as { reviews?: unknown }).reviews;
  if (reviewsField === undefined || reviewsField === null) return [];
  if (!Array.isArray(reviewsField)) {
    throw new Error(`Invalid conflict reviews format at ${filePath}: 'reviews' must be an array.`);
  }
  const validated: ConflictReviewRecord[] = [];
  for (let i = 0; i < reviewsField.length; i++) {
    const r = reviewsField[i];
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      throw new Error(`Invalid conflict review entry at index ${i} in ${filePath}: expected object.`);
    }
    const rec = r as Partial<ConflictReviewRecord>;
    if (
      typeof rec.pairKey !== 'string' ||
      !rec.pairKey.trim() ||
      typeof rec.sourceId !== 'string' ||
      !rec.sourceId.trim() ||
      typeof rec.targetId !== 'string' ||
      !rec.targetId.trim() ||
      (rec.status !== 'ratified' && rec.status !== 'rejected')
    ) {
      throw new Error(
        `Invalid conflict review entry at index ${i} in ${filePath}: requires non-empty pairKey, sourceId, targetId, and status 'ratified'|'rejected'.`,
      );
    }
    validated.push(rec as ConflictReviewRecord);
  }
  return validated;
}

export function writeFileAtomic(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  let existingMode: number | null = null;
  try {
    const st = fs.statSync(targetPath);
    if (st.isFile()) {
      existingMode = st.mode & 0o7777;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') throw err;
  }

  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, content, {
      encoding: 'utf8',
      ...(existingMode !== null ? { mode: existingMode } : {}),
    });
    if (existingMode !== null) {
      fs.chmodSync(tmpPath, existingMode);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function withReviewLock<T>(reviewsPath: string, fn: () => T): T {
  const parentDir = path.dirname(reviewsPath);
  fs.mkdirSync(parentDir, { recursive: true });
  let canonicalTarget: string;
  try {
    canonicalTarget = path.join(fs.realpathSync(parentDir), path.basename(reviewsPath));
  } catch {
    canonicalTarget = path.resolve(reviewsPath);
  }
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'u';
  const key = crypto.createHash('sha1').update(canonicalTarget).digest('hex').slice(0, 16);
  const lockDir = path.join(os.tmpdir(), `datacortex-locks-${uid}`);
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const dirStat = fs.lstatSync(lockDir);
  if (
    !dirStat.isDirectory() ||
    dirStat.isSymbolicLink() ||
    (typeof process.getuid === 'function' && dirStat.uid !== process.getuid())
  ) {
    throw new Error(`Unsafe lock directory: ${lockDir}`);
  }
  try {
    fs.chmodSync(lockDir, 0o700);
  } catch {
    // ignore on platforms without POSIX chmod
  }

  const lockDbPath = path.join(lockDir, `reviews-${key}.sqlite`);
  if (fs.existsSync(lockDbPath) && fs.lstatSync(lockDbPath).isSymbolicLink()) {
    throw new Error(`Refusing symlink lock file: ${lockDbPath}`);
  }
  const touchFd = fs.openSync(lockDbPath, 'a', 0o600);
  fs.closeSync(touchFd);
  try {
    fs.chmodSync(lockDbPath, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }

  // Kernel-enforced SQLite advisory lock (fcntl): atomic across processes,
  // auto-released by the OS on crash/SIGKILL with zero stale-lock unlink races.
  const lockDb = new Database(lockDbPath);
  let inTx = false;
  try {
    lockDb.pragma('busy_timeout = 5000');
    lockDb.exec('BEGIN IMMEDIATE');
    inTx = true;
    lockDb.exec('CREATE TABLE IF NOT EXISTS _lock (id INTEGER PRIMARY KEY)');
    const result = fn();
    lockDb.exec('COMMIT');
    inTx = false;
    return result;
  } catch (err) {
    if (inTx) {
      try {
        lockDb.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
    }
    throw err;
  } finally {
    try {
      lockDb.close();
    } catch {
      // ignore close error
    }
  }
}

export function upsertConflictReview(spaceDir: string, record: ConflictReviewRecord): void {
  const reviewsPath = getConflictReviewsPath(spaceDir);
  withReviewLock(reviewsPath, () => {
    const existing = loadConflictReviews(spaceDir);
    const byKey = new Map(existing.map((r) => [r.pairKey, r]));
    byKey.set(record.pairKey, record);
    const sorted = [...byKey.values()].sort((a, b) => a.pairKey.localeCompare(b.pairKey));
    const serialized = yaml.dump(
      {
        version: 1,
        description: 'Authoritative human conflict review decisions (DIP-0004)',
        reviews: sorted,
      },
      { lineWidth: 120, noRefs: true },
    );
    writeFileAtomic(reviewsPath, serialized);
  });
}

export function hasGraphNodesTable(db: Database.Database): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='graph_nodes'")
      .get();
    return Boolean(row);
  } catch {
    return false;
  }
}

function tableColumns(db: Database.Database, tableName: string): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
    return new Set(rows.map((r) => r.name));
  } catch {
    return new Set();
  }
}

/**
 * Create/migrate the derived v2 graph_nodes, edges, edge_embeddings, and conflict_proposals tables
 * without touching legacy tables. Per DIP-0004, derived tables are rebuildable from source files.
 */
export function ensureGraphSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS graph_nodes (
      id TEXT PRIMARY KEY,
      path TEXT UNIQUE NOT NULL,
      rel_path TEXT NOT NULL,
      space TEXT NOT NULL,
      title TEXT NOT NULL,
      stem TEXT NOT NULL,
      doc_type TEXT NOT NULL DEFAULT 'note',
      is_stub INTEGER NOT NULL DEFAULT 0,
      word_count INTEGER NOT NULL DEFAULT 0,
      epistemic_tier TEXT,
      source_url TEXT,
      locator TEXT,
      tags_json TEXT NOT NULL DEFAULT '[]',
      aliases_json TEXT NOT NULL DEFAULT '[]',
      content_sha1 TEXT NOT NULL,
      updated_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_graph_nodes_title ON graph_nodes(title);
    CREATE INDEX IF NOT EXISTS idx_graph_nodes_stem ON graph_nodes(stem);
    CREATE INDEX IF NOT EXISTS idx_graph_nodes_tier ON graph_nodes(epistemic_tier);

    CREATE TABLE IF NOT EXISTS edges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      edge_key TEXT NOT NULL DEFAULT '',
      source_id TEXT NOT NULL,
      target_id TEXT,
      target_raw TEXT NOT NULL,
      edge_type TEXT NOT NULL DEFAULT 'related',
      syntax TEXT NOT NULL DEFAULT 'wiki-link',
      rationale TEXT,
      valid_from TEXT,
      valid_until TEXT,
      source_url TEXT,
      locator TEXT,
      line_number INTEGER,
      is_cross_space INTEGER NOT NULL DEFAULT 0,
      resolved INTEGER NOT NULL DEFAULT 0,
      compiled_at TEXT NOT NULL,
      FOREIGN KEY (source_id) REFERENCES graph_nodes(id) ON DELETE CASCADE,
      FOREIGN KEY (target_id) REFERENCES graph_nodes(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id, resolved);
    CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id, resolved);
    CREATE INDEX IF NOT EXISTS idx_edges_type ON edges(edge_type);
    CREATE INDEX IF NOT EXISTS idx_edges_resolved ON edges(resolved);
    CREATE INDEX IF NOT EXISTS idx_edges_temporal ON edges(valid_from, valid_until);
  `);

  // Migrate existing `edges` table to add `edge_key` if upgrading from an earlier build
  const edgeCols = tableColumns(db, 'edges');
  if (!edgeCols.has('edge_key')) {
    db.exec("ALTER TABLE edges ADD COLUMN edge_key TEXT NOT NULL DEFAULT ''");
    const existingEdges = db
      .prepare('SELECT id, source_id, target_id, target_raw, edge_type, syntax, valid_from, valid_until FROM edges')
      .all() as Array<{
      id: number;
      source_id: string;
      target_id: string | null;
      target_raw: string;
      edge_type: string;
      syntax: string;
      valid_from: string | null;
      valid_until: string | null;
    }>;
    const upd = db.prepare('UPDATE edges SET edge_key = ? WHERE id = ?');
    const backfill = db.transaction(() => {
      for (const e of existingEdges) {
        upd.run(
          computeEdgeKey({
            sourceId: e.source_id,
            targetId: e.target_id,
            targetRaw: e.target_raw,
            edgeType: e.edge_type,
            syntax: e.syntax,
            validFrom: e.valid_from,
            validUntil: e.valid_until,
          }),
          e.id,
        );
      }
    });
    backfill();
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_edges_key ON edges(edge_key)');

  // P2: Derived, rebuildable edge-context embeddings keyed by stable `edge_key`
  // (decoupled from volatile edges.id rowids so recompiles never wipe cached vectors).
  const eeCols = tableColumns(db, 'edge_embeddings');
  if (eeCols.size > 0 && !eeCols.has('edge_key')) {
    // Strictly derived cache: safe to migrate by recreating with stable edge_key PK
    db.exec('DROP TABLE edge_embeddings');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS edge_embeddings (
      edge_key TEXT PRIMARY KEY,
      context_text TEXT NOT NULL,
      context_sha1 TEXT NOT NULL,
      model TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vector BLOB NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_edge_embeddings_model ON edge_embeddings(model);

    -- P3: Human-ratified candidate-conflict queue (never auto-asserted to edges)
    CREATE TABLE IF NOT EXISTS conflict_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pair_key TEXT UNIQUE NOT NULL,
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      source_sha1 TEXT,
      target_sha1 TEXT,
      similarity REAL NOT NULL,
      confidence REAL NOT NULL,
      rationale TEXT NOT NULL,
      judge_model TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      reviewed_at TEXT,
      reviewed_by TEXT,
      FOREIGN KEY (source_id) REFERENCES graph_nodes(id) ON DELETE CASCADE,
      FOREIGN KEY (target_id) REFERENCES graph_nodes(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_conflict_proposals_status ON conflict_proposals(status);
  `);

  const cpCols = tableColumns(db, 'conflict_proposals');
  if (!cpCols.has('source_sha1')) {
    db.exec('ALTER TABLE conflict_proposals ADD COLUMN source_sha1 TEXT');
  }
  if (!cpCols.has('target_sha1')) {
    db.exec('ALTER TABLE conflict_proposals ADD COLUMN target_sha1 TEXT');
  }
}
