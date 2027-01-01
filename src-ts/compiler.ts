import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  computeEdgeKey,
  DEFAULT_SCAN_SUBDIRS,
  discoverSpaces,
  ensureGraphSchema,
  loadConflictReviews,
  writeFileAtomic,
} from './schema.js';
import { parseNote, type ParsedNote } from './parser.js';
import { buildNodeLookupIndex, resolveTarget, type ResolvableNode } from './resolver.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', '2-projects', '_archive', '.datacore', '.obsidian']);

export interface CompileOptions {
  dataRoot: string;
  space: string;
  spaceDir?: string;
  dbPath?: string;
  graphJsonPath?: string;
  scanPaths?: string[];
}

export interface CompileSummary {
  space: string;
  dbPath: string;
  graphJsonPath: string;
  filesIndexed: number;
  edgesCompiled: number;
  resolvedEdges: number;
  unresolvedEdges: number;
  typedEdges: number;
  byEdgeType: Record<string, number>;
  compiledAt: string;
  elapsedMs: number;
}

function walkMarkdown(dir: string, out: string[], errors: string[], requiredRoot = false): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' && !requiredRoot) return;
    errors.push(`Scan root unavailable ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (!stat.isDirectory()) {
    if (requiredRoot) {
      errors.push(`Scan root is not a directory: ${dir}`);
    }
    return;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    errors.push(`Unreadable directory ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdown(full, out, errors);
    } else if (
      entry.isFile() &&
      entry.name.endsWith('.md') &&
      (!entry.name.startsWith('_') || /^_(?:index|moc)/i.test(entry.name))
    ) {
      out.push(full);
    }
  }
}

export function generateNodeId(filePath: string, dataRoot: string): string {
  const stem = path.basename(filePath, path.extname(filePath));
  const slug = stem
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'note';
  const rel = path.relative(path.resolve(dataRoot), path.resolve(filePath)).replace(/\\/g, '/');
  const hash = crypto.createHash('sha1').update(rel, 'utf8').digest('hex').slice(0, 8);
  return `${slug}-${hash}`;
}

export function compileSpace(opts: CompileOptions): CompileSummary {
  const t0 = Date.now();
  const spaces = discoverSpaces(opts.dataRoot);
  const info = spaces[opts.space];

  const spaceDir = opts.spaceDir ?? info?.spaceDir;
  if (!spaceDir || !fs.existsSync(spaceDir)) {
    throw new Error(`Space directory not found for '${opts.space}' under ${opts.dataRoot}`);
  }

  const dbPath = opts.dbPath ?? info?.dbPath ?? path.join(spaceDir, '.datacore', 'knowledge.db');
  const graphJsonPath =
    opts.graphJsonPath ?? info?.graphJsonPath ?? path.join(spaceDir, '.datacore', 'graph.json');
  const hasExplicitScanPaths = Array.isArray(opts.scanPaths) && opts.scanPaths.length > 0;
  const scanPaths = hasExplicitScanPaths
    ? opts.scanPaths!
    : DEFAULT_SCAN_SUBDIRS.map((sub) => path.join(spaceDir, sub));

  const mdFiles: string[] = [];
  const scanErrors: string[] = [];
  for (const sp of scanPaths) {
    walkMarkdown(sp, mdFiles, scanErrors, hasExplicitScanPaths);
  }
  mdFiles.sort();

  const parsedEntries: Array<{ id: string; relPath: string; note: ParsedNote }> = [];
  const resolvableNodes: ResolvableNode[] = [];

  for (const filePath of mdFiles) {
    let content: string;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      scanErrors.push(`Unreadable file ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const note = parseNote(filePath, content);
    const id = generateNodeId(filePath, opts.dataRoot);
    const relPath = path.relative(spaceDir, filePath).replace(/\\/g, '/');
    parsedEntries.push({ id, relPath, note });
    resolvableNodes.push({
      id,
      path: filePath,
      relPath,
      title: note.title,
      stem: note.stem,
      isStub: note.isStub,
      aliases: note.aliases,
    });
  }

  // M3: Never commit partial scan as deletions when directories or files could not be read
  if (scanErrors.length > 0) {
    const preview = scanErrors.slice(0, 5).join('; ');
    throw new Error(
      `Incomplete scan (${scanErrors.length} unreadable path(s)) — aborting compilation to preserve existing graph: ${preview}`,
    );
  }

  const lookup = buildNodeLookupIndex(resolvableNodes);
  const compiledAt = new Date().toISOString();

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.pragma('busy_timeout = 5000');
    db.pragma('foreign_keys = ON');
    ensureGraphSchema(db);

    let edgesCompiled = 0;
    let resolvedEdges = 0;
    let typedEdges = 0;
    const byEdgeType: Record<string, number> = {};

    interface CompiledEdgeJson {
      edgeKey: string;
      source: string;
      target: string | null;
      targetRaw: string;
      type: string;
      syntax: string;
      rationale: string | null;
      validFrom: string | null;
      validUntil: string | null;
      sourceUrl: string | null;
      locator: string | null;
      lineNumber: number | null;
      isCrossSpace: boolean;
      resolved: boolean;
    }

    const jsonNodes: Array<Record<string, unknown>> = [];
    const jsonEdges: CompiledEdgeJson[] = [];

    const upsertNode = db.prepare(`
      INSERT INTO graph_nodes (
        id, path, rel_path, space, title, stem, doc_type, is_stub, word_count,
        epistemic_tier, source_url, locator, tags_json, aliases_json, content_sha1, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        path = excluded.path,
        rel_path = excluded.rel_path,
        space = excluded.space,
        title = excluded.title,
        stem = excluded.stem,
        doc_type = excluded.doc_type,
        is_stub = excluded.is_stub,
        word_count = excluded.word_count,
        epistemic_tier = excluded.epistemic_tier,
        source_url = excluded.source_url,
        locator = excluded.locator,
        tags_json = excluded.tags_json,
        aliases_json = excluded.aliases_json,
        content_sha1 = excluded.content_sha1,
        updated_at = excluded.updated_at
    `);

    const insertEdge = db.prepare(`
      INSERT INTO edges (
        edge_key, source_id, target_id, target_raw, edge_type, syntax, rationale,
        valid_from, valid_until, source_url, locator, line_number,
        is_cross_space, resolved, compiled_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const deleteNodeStmt = db.prepare('DELETE FROM graph_nodes WHERE id = ?');

    const upsertReviewStmt = db.prepare(`
      INSERT INTO conflict_proposals (
        pair_key, source_id, target_id, source_sha1, target_sha1, similarity, confidence,
        rationale, judge_model, status, created_at, reviewed_at, reviewed_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pair_key) DO UPDATE SET
        status = excluded.status,
        rationale = excluded.rationale,
        reviewed_at = excluded.reviewed_at,
        reviewed_by = excluded.reviewed_by
    `);

    const scannedIds = new Set(parsedEntries.map((e) => e.id));
    const scannedByRelPath = new Map(parsedEntries.map((e) => [e.relPath, e.id]));
    const persistedReviews = loadConflictReviews(spaceDir);

    const txn = db.transaction(() => {
      // C1: Non-destructive node sync — only delete nodes whose source files were genuinely removed.
      // Preserves `conflict_proposals` rows for all surviving nodes and avoids cascade wipes.
      const existingNodeIds = (
        db.prepare('SELECT id FROM graph_nodes').all() as Array<{ id: string }>
      ).map((r) => r.id);

      for (const oldId of existingNodeIds) {
        if (!scannedIds.has(oldId)) {
          deleteNodeStmt.run(oldId);
        }
      }

      for (const { id, relPath, note } of parsedEntries) {
        upsertNode.run(
          id,
          note.path,
          relPath,
          opts.space,
          note.title,
          note.stem,
          note.docType,
          note.isStub ? 1 : 0,
          note.wordCount,
          note.epistemicTier,
          note.sourceUrl,
          note.locator,
          JSON.stringify(note.tags),
          JSON.stringify(note.aliases),
          note.contentSha1,
          note.updatedAt,
        );
        jsonNodes.push({
          id,
          title: note.title,
          relPath,
          docType: note.docType,
          isStub: note.isStub,
          wordCount: note.wordCount,
          epistemicTier: note.epistemicTier,
          sourceUrl: note.sourceUrl,
          locator: note.locator,
          tags: note.tags,
        });
      }

      // Rebuild edges without cascading into edge_embeddings (keyed by stable edge_key)
      db.exec('DELETE FROM edges');

      for (const { id, note } of parsedEntries) {
        for (const edge of note.edges) {
          const targetId = resolveTarget(edge.target, edge.syntax, note.path, lookup);
          const resolved = targetId !== null;
          const edgeKey = computeEdgeKey({
            sourceId: id,
            targetId,
            targetRaw: edge.target,
            edgeType: edge.type,
            syntax: edge.syntax,
            validFrom: edge.validFrom,
            validUntil: edge.validUntil,
          });
          insertEdge.run(
            edgeKey,
            id,
            targetId,
            edge.target,
            edge.type,
            edge.syntax,
            edge.rationale,
            edge.validFrom,
            edge.validUntil,
            edge.sourceUrl,
            edge.locator,
            edge.lineNumber,
            edge.isCrossSpace ? 1 : 0,
            resolved ? 1 : 0,
            compiledAt,
          );
          edgesCompiled++;
          if (resolved) resolvedEdges++;
          if (edge.type !== 'related') typedEdges++;
          byEdgeType[edge.type] = (byEdgeType[edge.type] ?? 0) + 1;

          jsonEdges.push({
            edgeKey,
            source: id,
            target: targetId,
            targetRaw: edge.target,
            type: edge.type,
            syntax: edge.syntax,
            rationale: edge.rationale,
            validFrom: edge.validFrom,
            validUntil: edge.validUntil,
            sourceUrl: edge.sourceUrl,
            locator: edge.locator,
            lineNumber: edge.lineNumber,
            isCrossSpace: edge.isCrossSpace,
            resolved,
          });
        }
      }

      // Re-hydrate authoritative human conflict review decisions (DIP-0004)
      for (const rev of persistedReviews) {
        const srcId = scannedIds.has(rev.sourceId)
          ? rev.sourceId
          : rev.sourceRelPath
            ? scannedByRelPath.get(rev.sourceRelPath)
            : undefined;
        const tgtId = scannedIds.has(rev.targetId)
          ? rev.targetId
          : rev.targetRelPath
            ? scannedByRelPath.get(rev.targetRelPath)
            : undefined;
        if (!srcId || !tgtId) continue;
        // Recompute canonical pairKey from remapped node IDs so space renames never leave obsolete pair_keys
        const remappedPairKey = [srcId, tgtId].sort().join('::');
        upsertReviewStmt.run(
          remappedPairKey,
          srcId,
          tgtId,
          rev.sourceSha1 ?? null,
          rev.targetSha1 ?? null,
          rev.similarity,
          rev.confidence,
          rev.rationale,
          rev.judgeModel,
          rev.status,
          rev.createdAt,
          rev.reviewedAt,
          rev.reviewedBy,
        );
      }
    });

    txn();

    const summary: CompileSummary = {
      space: opts.space,
      dbPath,
      graphJsonPath,
      filesIndexed: parsedEntries.length,
      edgesCompiled,
      resolvedEdges,
      unresolvedEdges: edgesCompiled - resolvedEdges,
      typedEdges,
      byEdgeType,
      compiledAt,
      elapsedMs: Date.now() - t0,
    };

    writeFileAtomic(
      graphJsonPath,
      JSON.stringify(
        {
          version: '2.0',
          space: opts.space,
          compiledAt,
          stats: {
            nodes: summary.filesIndexed,
            edges: summary.edgesCompiled,
            resolvedEdges: summary.resolvedEdges,
            unresolvedEdges: summary.unresolvedEdges,
            typedEdges: summary.typedEdges,
            byEdgeType,
          },
          nodes: jsonNodes,
          edges: jsonEdges,
        },
        null,
        2,
      ),
    );

    return summary;
  } finally {
    db.close();
  }
}
