import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';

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

export interface SpaceInfo {
  key: string;
  dirName: string;
  spaceDir: string;
  dbPath: string;
  graphJsonPath: string;
  qmdDbPath: string;
  scanPaths: string[];
}

const DEFAULT_SCAN_SUBDIRS = [
  '3-knowledge',
  '0-inbox',
  '1-active',
  '1-tracks/research',
  'journal',
  'notes/journals',
];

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

/**
 * Create the derived v2 graph_nodes and edges tables without touching legacy tables.
 * Per DIP-0004, both tables are strictly derived and rebuildable from markdown source files.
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

    -- P2: Derived, rebuildable edge-context embeddings (DIP-0004)
    CREATE TABLE IF NOT EXISTS edge_embeddings (
      edge_id INTEGER PRIMARY KEY,
      context_text TEXT NOT NULL,
      context_sha1 TEXT NOT NULL,
      model TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vector BLOB NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (edge_id) REFERENCES edges(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_edge_embeddings_model ON edge_embeddings(model);

    -- P3: Human-ratified candidate-conflict queue (never auto-asserted to edges)
    CREATE TABLE IF NOT EXISTS conflict_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pair_key TEXT UNIQUE NOT NULL,
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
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
}
