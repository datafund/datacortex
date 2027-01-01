import type Database from 'better-sqlite3';
import { LINEAGE_EDGE_TYPES, normalizeIsoDate, type EdgeType } from './schema.js';
import { buildNodeLookupIndex, suggestRepair, type ResolvableNode } from './resolver.js';

export interface TemporalOptions {
  asOf?: string;
}

function localTodayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * GateMem deletion-honoring temporal validity filter.
 * Normalizes ISO timestamps to YYYY-MM-DD before comparison.
 * An edge is active at `asOf` iff (valid_from IS NULL OR valid_from <= asOf)
 * AND (valid_until IS NULL OR valid_until >= asOf).
 */
export function isTemporallyActive(
  validFrom: string | null,
  validUntil: string | null,
  asOf?: string,
): boolean {
  const refDate = normalizeIsoDate(asOf) ?? localTodayIso();
  const fromDate = normalizeIsoDate(validFrom);
  const untilDate = normalizeIsoDate(validUntil);
  if (fromDate && fromDate > refDate) return false;
  if (untilDate && untilDate < refDate) return false;
  return true;
}

export function resolveNodeId(db: Database.Database, nodeIdOrTitle: string): string | null {
  const exact = db
    .prepare(
      'SELECT id FROM graph_nodes WHERE id = ? OR LOWER(title) = LOWER(?) OR LOWER(stem) = LOWER(?) OR path = ? OR LOWER(rel_path) = LOWER(?) LIMIT 1',
    )
    .get(nodeIdOrTitle, nodeIdOrTitle, nodeIdOrTitle, nodeIdOrTitle, nodeIdOrTitle) as
    | { id: string }
    | undefined;
  return exact?.id ?? null;
}

export interface LineageHop {
  depth: number;
  direction: 'outbound' | 'inbound';
  sourceId: string;
  sourceTitle: string;
  targetId: string;
  targetTitle: string;
  edgeType: EdgeType;
  rationale: string | null;
  validFrom: string | null;
  validUntil: string | null;
  sourceUrl: string | null;
  locator: string | null;
}

export function getLineage(
  db: Database.Database,
  nodeIdOrTitle: string,
  opts: { direction?: 'outbound' | 'inbound' | 'both'; maxDepth?: number; asOf?: string } = {},
): LineageHop[] {
  const startId = resolveNodeId(db, nodeIdOrTitle);
  if (!startId) return [];

  const direction = opts.direction ?? 'outbound';
  const maxDepth = opts.maxDepth ?? 4;
  const lineageSet = new Set<string>(LINEAGE_EDGE_TYPES);

  const outStmt = db.prepare(`
    SELECT e.source_id, s.title AS source_title, e.target_id, t.title AS target_title,
           e.edge_type, e.rationale, e.valid_from, e.valid_until, e.source_url, e.locator
    FROM edges e
    JOIN graph_nodes s ON e.source_id = s.id
    JOIN graph_nodes t ON e.target_id = t.id
    WHERE e.source_id = ? AND e.resolved = 1
  `);

  const inStmt = db.prepare(`
    SELECT e.source_id, s.title AS source_title, e.target_id, t.title AS target_title,
           e.edge_type, e.rationale, e.valid_from, e.valid_until, e.source_url, e.locator
    FROM edges e
    JOIN graph_nodes s ON e.source_id = s.id
    JOIN graph_nodes t ON e.target_id = t.id
    WHERE e.target_id = ? AND e.resolved = 1
  `);

  interface EdgeRow {
    source_id: string;
    source_title: string;
    target_id: string;
    target_title: string;
    edge_type: EdgeType;
    rationale: string | null;
    valid_from: string | null;
    valid_until: string | null;
    source_url: string | null;
    locator: string | null;
  }

  const hops: LineageHop[] = [];
  const seenEdges = new Set<string>();

  // M4: Run outbound (ancestors/dependencies) and inbound (descendants) as separate BFS passes
  // so `direction: 'both'` never zig-zags across unrelated siblings.
  const traverse = (dir: 'outbound' | 'inbound'): void => {
    const visited = new Set<string>([startId]);
    const queue: Array<{ id: string; depth: number }> = [{ id: startId, depth: 0 }];
    const stmt = dir === 'outbound' ? outStmt : inStmt;

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.depth >= maxDepth) continue;

      const rows = stmt.all(current.id) as EdgeRow[];
      for (const r of rows) {
        if (!lineageSet.has(r.edge_type)) continue;
        if (!isTemporallyActive(r.valid_from, r.valid_until, opts.asOf)) continue;
        const ek = `${dir}:${r.source_id}->${r.target_id}:${r.edge_type}`;
        if (seenEdges.has(ek)) continue;
        seenEdges.add(ek);
        hops.push({
          depth: current.depth + 1,
          direction: dir,
          sourceId: r.source_id,
          sourceTitle: r.source_title,
          targetId: r.target_id,
          targetTitle: r.target_title,
          edgeType: r.edge_type,
          rationale: r.rationale,
          validFrom: r.valid_from,
          validUntil: r.valid_until,
          sourceUrl: r.source_url,
          locator: r.locator,
        });
        const nextId = dir === 'outbound' ? r.target_id : r.source_id;
        if (!visited.has(nextId)) {
          visited.add(nextId);
          queue.push({ id: nextId, depth: current.depth + 1 });
        }
      }
    }
  };

  if (direction === 'outbound' || direction === 'both') traverse('outbound');
  if (direction === 'inbound' || direction === 'both') traverse('inbound');

  return hops;
}

export interface RelatedEdgeView {
  direction: 'outbound' | 'inbound';
  edgeType: EdgeType;
  otherId: string | null;
  otherTitle: string;
  otherPath: string | null;
  rationale: string | null;
  validFrom: string | null;
  validUntil: string | null;
  sourceUrl: string | null;
  locator: string | null;
  resolved: boolean;
}

export function getNeighbors(
  db: Database.Database,
  nodeIdOrTitle: string,
  opts: { asOf?: string; types?: EdgeType[] } = {},
): RelatedEdgeView[] {
  const nodeId = resolveNodeId(db, nodeIdOrTitle);
  if (!nodeId) return [];

  const typeFilter = opts.types ? new Set<string>(opts.types) : null;

  interface Row {
    direction: 'outbound' | 'inbound';
    edge_type: EdgeType;
    other_id: string | null;
    other_title: string;
    other_path: string | null;
    rationale: string | null;
    valid_from: string | null;
    valid_until: string | null;
    source_url: string | null;
    locator: string | null;
    resolved: number;
  }

  const outRows = db
    .prepare(`
      SELECT 'outbound' AS direction, e.edge_type, e.target_id AS other_id,
             COALESCE(t.title, e.target_raw) AS other_title, t.path AS other_path,
             e.rationale, e.valid_from, e.valid_until, e.source_url, e.locator, e.resolved
      FROM edges e
      LEFT JOIN graph_nodes t ON e.target_id = t.id
      WHERE e.source_id = ?
    `)
    .all(nodeId) as Row[];

  const inRows = db
    .prepare(`
      SELECT 'inbound' AS direction, e.edge_type, e.source_id AS other_id,
             s.title AS other_title, s.path AS other_path,
             e.rationale, e.valid_from, e.valid_until, e.source_url, e.locator, e.resolved
      FROM edges e
      JOIN graph_nodes s ON e.source_id = s.id
      WHERE e.target_id = ? AND e.resolved = 1
    `)
    .all(nodeId) as Row[];

  const results: RelatedEdgeView[] = [];
  for (const r of [...outRows, ...inRows]) {
    if (typeFilter && !typeFilter.has(r.edge_type)) continue;
    if (!isTemporallyActive(r.valid_from, r.valid_until, opts.asOf)) continue;
    results.push({
      direction: r.direction,
      edgeType: r.edge_type,
      otherId: r.other_id,
      otherTitle: r.other_title,
      otherPath: r.other_path,
      rationale: r.rationale,
      validFrom: r.valid_from,
      validUntil: r.valid_until,
      sourceUrl: r.source_url,
      locator: r.locator,
      resolved: Boolean(r.resolved),
    });
  }
  return results;
}

export function getConflicts(
  db: Database.Database,
  nodeIdOrTitle: string,
  opts: TemporalOptions = {},
): RelatedEdgeView[] {
  return getNeighbors(db, nodeIdOrTitle, { asOf: opts.asOf, types: ['conflicts_with'] });
}

export interface BacklinkView {
  sourceId: string;
  sourceTitle: string;
  sourcePath: string;
  edgeType: EdgeType;
  rationale: string | null;
  validFrom: string | null;
  validUntil: string | null;
}

export function getBacklinks(
  db: Database.Database,
  nodeIdOrTitle: string,
  opts: TemporalOptions = {},
): BacklinkView[] {
  const nodeId = resolveNodeId(db, nodeIdOrTitle);
  if (!nodeId) return [];

  const rows = db
    .prepare(`
      SELECT s.id AS source_id, s.title AS source_title, s.path AS source_path,
             e.edge_type, e.rationale, e.valid_from, e.valid_until
      FROM edges e
      JOIN graph_nodes s ON e.source_id = s.id
      WHERE e.target_id = ? AND e.resolved = 1
      ORDER BY s.title ASC
    `)
    .all(nodeId) as Array<{
    source_id: string;
    source_title: string;
    source_path: string;
    edge_type: EdgeType;
    rationale: string | null;
    valid_from: string | null;
    valid_until: string | null;
  }>;

  return rows
    .filter((r) => isTemporallyActive(r.valid_from, r.valid_until, opts.asOf))
    .map((r) => ({
      sourceId: r.source_id,
      sourceTitle: r.source_title,
      sourcePath: r.source_path,
      edgeType: r.edge_type,
      rationale: r.rationale,
      validFrom: r.valid_from,
      validUntil: r.valid_until,
    }));
}

export interface LinkHealthReport {
  totalNodes: number;
  totalEdges: number;
  resolvedEdges: number;
  unresolvedEdges: number;
  unresolvedRate: number;
  typedEdges: number;
  orphanCount: number;
  noInboundCount: number;
  orphans: Array<{ id: string; title: string; relPath: string; docType: string }>;
  unresolved: Array<{ targetTitle: string; count: number; suggestion: string }>;
}

export function getLinkHealth(
  db: Database.Database,
  opts: { topOrphans?: number; topUnresolved?: number; asOf?: string } = {},
): LinkHealthReport {
  const topOrphans = opts.topOrphans ?? 50;
  const topUnresolved = opts.topUnresolved ?? 50;

  const totalNodes = (db.prepare('SELECT COUNT(*) AS n FROM graph_nodes').get() as { n: number }).n;
  const totalEdges = (db.prepare('SELECT COUNT(*) AS n FROM edges').get() as { n: number }).n;
  const resolvedEdges = (
    db.prepare('SELECT COUNT(*) AS n FROM edges WHERE resolved = 1').get() as { n: number }
  ).n;
  const typedEdges = (
    db.prepare("SELECT COUNT(*) AS n FROM edges WHERE edge_type != 'related'").get() as { n: number }
  ).n;
  const unresolvedEdges = totalEdges - resolvedEdges;

  // Single-pass connected sets excluding self-loops and temporally expired edges
  const hasOut = new Set<string>();
  const hasIn = new Set<string>();
  const activeResolved = db
    .prepare(
      'SELECT source_id, target_id, valid_from, valid_until FROM edges WHERE resolved = 1 AND target_id IS NOT NULL AND source_id != target_id',
    )
    .all() as Array<{
    source_id: string;
    target_id: string;
    valid_from: string | null;
    valid_until: string | null;
  }>;

  for (const r of activeResolved) {
    if (!isTemporallyActive(r.valid_from, r.valid_until, opts.asOf)) continue;
    hasOut.add(r.source_id);
    hasIn.add(r.target_id);
  }

  const allNodeRows = db
    .prepare(
      'SELECT id, path, rel_path, title, stem, doc_type, is_stub, word_count, aliases_json FROM graph_nodes ORDER BY word_count DESC, title ASC',
    )
    .all() as Array<{
    id: string;
    path: string;
    rel_path: string;
    title: string;
    stem: string;
    doc_type: string;
    is_stub: number;
    word_count: number;
    aliases_json: string;
  }>;

  const orphanRows: Array<{ id: string; title: string; rel_path: string; doc_type: string }> = [];
  let noInboundCount = 0;
  for (const n of allNodeRows) {
    if (n.is_stub) continue;
    const inOk = hasIn.has(n.id);
    const outOk = hasOut.has(n.id);
    if (!inOk) noInboundCount++;
    if (!inOk && !outOk) orphanRows.push(n);
  }

  // Group unresolved targets case-insensitively
  const unresRows = db
    .prepare(`
      SELECT MIN(target_raw) AS target_raw, COUNT(*) AS cnt
      FROM edges
      WHERE resolved = 0
      GROUP BY LOWER(target_raw)
      ORDER BY cnt DESC, LOWER(target_raw) ASC
      LIMIT ?
    `)
    .all(topUnresolved) as Array<{ target_raw: string; cnt: number }>;

  const resolvable: ResolvableNode[] = allNodeRows.map((r) => ({
    id: r.id,
    path: r.path,
    relPath: r.rel_path,
    title: r.title,
    stem: r.stem,
    isStub: Boolean(r.is_stub),
    aliases: JSON.parse(r.aliases_json || '[]'),
  }));
  const lookup = buildNodeLookupIndex(resolvable);

  return {
    totalNodes,
    totalEdges,
    resolvedEdges,
    unresolvedEdges,
    unresolvedRate: totalEdges > 0 ? Number((unresolvedEdges / totalEdges).toFixed(4)) : 0,
    typedEdges,
    orphanCount: orphanRows.length,
    noInboundCount,
    orphans: orphanRows.slice(0, topOrphans).map((r) => ({
      id: r.id,
      title: r.title,
      relPath: r.rel_path,
      docType: r.doc_type,
    })),
    unresolved: unresRows.map((r) => ({
      targetTitle: r.target_raw,
      count: r.cnt,
      suggestion: suggestRepair(r.target_raw, lookup),
    })),
  };
}
