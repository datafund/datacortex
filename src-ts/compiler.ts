import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { discoverSpaces, ensureGraphSchema } from './schema.js';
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

function walkMarkdown(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdown(full, out);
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
  const scanPaths =
    opts.scanPaths ??
    info?.scanPaths ??
    [path.join(spaceDir, '3-knowledge')].filter((p) => fs.existsSync(p));

  const mdFiles: string[] = [];
  for (const sp of scanPaths) {
    walkMarkdown(sp, mdFiles);
  }
  mdFiles.sort();

  const parsedEntries: Array<{ id: string; relPath: string; note: ParsedNote }> = [];
  const resolvableNodes: ResolvableNode[] = [];

  for (const filePath of mdFiles) {
    let content: string;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch {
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

  const lookup = buildNodeLookupIndex(resolvableNodes);
  const compiledAt = new Date().toISOString();

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  ensureGraphSchema(db);

  let edgesCompiled = 0;
  let resolvedEdges = 0;
  let typedEdges = 0;
  const byEdgeType: Record<string, number> = {};

  interface CompiledEdgeJson {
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

  const insertNode = db.prepare(`
    INSERT INTO graph_nodes (
      id, path, rel_path, space, title, stem, doc_type, is_stub, word_count,
      epistemic_tier, source_url, locator, tags_json, aliases_json, content_sha1, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertEdge = db.prepare(`
    INSERT INTO edges (
      source_id, target_id, target_raw, edge_type, syntax, rationale,
      valid_from, valid_until, source_url, locator, line_number,
      is_cross_space, resolved, compiled_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const txn = db.transaction(() => {
    // Strictly derived rebuild (DIP-0004): rebuild graph_nodes & edges atomically
    // without touching legacy `links` or `files` tables.
    db.exec('DELETE FROM edges; DELETE FROM graph_nodes;');

    for (const { id, relPath, note } of parsedEntries) {
      insertNode.run(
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

    for (const { id, note } of parsedEntries) {
      for (const edge of note.edges) {
        const targetId = resolveTarget(edge.target, edge.syntax, note.path, lookup);
        const resolved = targetId !== null;
        insertEdge.run(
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
  });

  txn();
  db.close();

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

  fs.mkdirSync(path.dirname(graphJsonPath), { recursive: true });
  fs.writeFileSync(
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
    'utf8',
  );

  return summary;
}
