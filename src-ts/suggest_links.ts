import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { parseNote } from './parser.js';
import { querySpaceQmd, type QmdSearchHit } from './qmd.js';
import type { EdgeType } from './schema.js';

export interface OutboundLinkSuggestion {
  targetId: string;
  targetTitle: string;
  targetPath: string;
  targetRelPath: string;
  score: number;
  suggestedType: EdgeType;
  draftRationale: string;
  snippet: string;
}

export interface InboundHubSuggestion {
  hubId: string;
  hubTitle: string;
  hubPath: string;
  hubRelPath: string;
  score: number;
  reason: string;
  snippet: string;
}

export interface SuggestLinksResult {
  noteTitle: string;
  notePath: string | null;
  outbound: OutboundLinkSuggestion[];
  inbound: InboundHubSuggestion[];
  readOnly: true;
}

export interface SuggestLinksOptions {
  db: Database.Database;
  spaceDir: string;
  notePath?: string;
  title?: string;
  content?: string;
  limit?: number;
  qmdSearch?: (query: string, limit: number) => Promise<QmdSearchHit[]>;
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were', 'have', 'has',
  'not', 'but', 'all', 'can', 'will', 'one', 'use', 'used', 'using', 'into', 'when', 'where',
  'what', 'which', 'who', 'how', 'why', 'than', 'then', 'them', 'they', 'their', 'there',
  'here', 'been', 'being', 'also', 'only', 'more', 'most', 'some', 'such', 'each', 'other',
  'about', 'after', 'before', 'between', 'under', 'over', 'through', 'should', 'could',
  'would', 'may', 'might', 'its', 'our', 'your', 'you', 'out', 'via', 'per', 'new', 'note',
  'notes', 'index', 'moc', 'file', 'files', 'md', 'readme',
]);

function tokenize(text: string): Set<string> {
  const toks = text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
  return new Set(toks);
}

function inferEdgeType(noteText: string, targetTitle: string): { type: EdgeType; rationale: string } {
  // Only infer a typed relation when the cue appears in a sentence mentioning the target's key terms
  const targetTokens = Array.from(tokenize(targetTitle)).filter((t) => t.length >= 4);
  const sentences = noteText.split(/(?<=[.!?])\s+|\n+/);
  const relevantText =
    targetTokens.length > 0
      ? sentences
          .filter((s) => {
            const ls = s.toLowerCase();
            return targetTokens.some((tok) => ls.includes(tok));
          })
          .join(' ')
      : '';

  if (relevantText) {
    if (/\b(conflicts?\s+with|contradicts?|incompatible\s+with|mutually\s+exclusive)\b/i.test(relevantText)) {
      return {
        type: 'conflicts_with',
        rationale: `Draft: clarify how this note conflicts with ${targetTitle}`,
      };
    }
    if (/\b(supersedes?|replaces?|deprecates?)\b/i.test(relevantText)) {
      return {
        type: 'supersedes',
        rationale: `Draft: supersedes earlier design in ${targetTitle}`,
      };
    }
    if (/\b(implements?|realizes?|executes?)\b/i.test(relevantText)) {
      return {
        type: 'implements',
        rationale: `Draft: implements specification from ${targetTitle}`,
      };
    }
    if (/\b(requires?|depends?\s+on|prerequisite)\b/i.test(relevantText)) {
      return {
        type: 'requires',
        rationale: `Draft: depends on ${targetTitle}`,
      };
    }
    if (/\b(extends?|builds?\s+on|expands?|refines?)\b/i.test(relevantText)) {
      return {
        type: 'extends',
        rationale: `Draft: extends concepts from ${targetTitle}`,
      };
    }
  }
  return {
    type: 'related',
    rationale: `Draft: shares domain concepts with ${targetTitle}`,
  };
}

function formatOutboundSnippet(targetTitle: string, edgeType: EdgeType, draftRationale: string): string {
  if (edgeType === 'related') {
    return `- [[${targetTitle}]] — ${draftRationale}`;
  }
  return `${edgeType}: [[${targetTitle}]] — ${draftRationale}`;
}

/**
 * Link-on-capture suggestion helper (#625 / ENG-2026-12-31-179).
 * Proposes >=1 outbound related note (with suggested edge type + draft rationale)
 * and >=1 inbound MOC/index/hub entry point for a newly captured or unlinked note.
 * Strictly read-only: human confirms before any edit is written.
 */
export async function suggestLinks(opts: SuggestLinksOptions): Promise<SuggestLinksResult> {
  const limit = opts.limit ?? 5;
  let rawContent = opts.content ?? '';
  let resolvedPath = opts.notePath ? path.resolve(opts.notePath) : null;

  if (resolvedPath && !rawContent && fs.existsSync(resolvedPath)) {
    rawContent = fs.readFileSync(resolvedPath, 'utf8');
  }

  const parsed = parseNote(resolvedPath ?? 'untitled.md', rawContent);
  const noteTitle = opts.title?.trim() || parsed.title;
  const noteTags = new Set(parsed.tags.map((t) => t.toLowerCase()));
  const noteTokens = tokenize(`${noteTitle} ${parsed.tags.join(' ')} ${rawContent.slice(0, 1500)}`);
  const existingTargetsLower = new Set(parsed.edges.map((e) => e.target.toLowerCase()));

  const allNodes = opts.db
    .prepare(
      'SELECT id, path, rel_path, title, stem, doc_type, is_stub, tags_json FROM graph_nodes WHERE is_stub = 0',
    )
    .all() as Array<{
    id: string;
    path: string;
    rel_path: string;
    title: string;
    stem: string;
    doc_type: string;
    is_stub: number;
    tags_json: string;
  }>;

  const nodeByPath = new Map(allNodes.map((n) => [n.path, n]));
  const selfNode = resolvedPath ? nodeByPath.get(resolvedPath) : undefined;

  // Degree counts for hub / MOC identification
  const outDegreeMap = new Map<string, number>();
  const outDegRows = opts.db
    .prepare('SELECT source_id, COUNT(*) AS cnt FROM edges WHERE resolved = 1 GROUP BY source_id')
    .all() as Array<{ source_id: string; cnt: number }>;
  for (const r of outDegRows) outDegreeMap.set(r.source_id, r.cnt);

  // Existing inbound linkers to self (so we don't suggest a hub that already links to self)
  const existingInboundIds = new Set<string>();
  if (selfNode) {
    const inRows = opts.db
      .prepare('SELECT source_id FROM edges WHERE target_id = ? AND resolved = 1')
      .all(selfNode.id) as Array<{ source_id: string }>;
    for (const r of inRows) existingInboundIds.add(r.source_id);
  }

  // Gather QMD recall hits if available (fast lex mode by default so capture stays snappy)
  const qmdScores = new Map<string, number>();
  const queryText = `${noteTitle} ${Array.from(noteTags).slice(0, 6).join(' ')}`.trim();
  try {
    const qmdHits = opts.qmdSearch
      ? await opts.qmdSearch(queryText, limit * 4)
      : await querySpaceQmd(opts.spaceDir, queryText, { mode: 'lex', limit: limit * 4 });
    for (const h of qmdHits) {
      const prev = qmdScores.get(h.path) ?? 0;
      if (h.score > prev) qmdScores.set(h.path, h.score);
    }
  } catch {
    // QMD index optional; fall back cleanly to graph metadata + lexical overlap
  }

  const isHubNode = (n: (typeof allNodes)[number]): boolean => {
    const lowerStem = n.stem.toLowerCase();
    const lowerTitle = n.title.toLowerCase();
    const lowerType = (n.doc_type || '').toLowerCase();
    if (lowerType === 'moc' || lowerType === 'index') return true;
    if (lowerStem === '_index' || lowerStem === 'index' || lowerStem.includes('moc')) return true;
    if (lowerTitle.includes('index') || lowerTitle.includes('moc') || lowerTitle.includes('map of content')) {
      return true;
    }
    return (outDegreeMap.get(n.id) ?? 0) >= 5;
  };

  const outboundCandidates: OutboundLinkSuggestion[] = [];
  const inboundCandidates: InboundHubSuggestion[] = [];

  const noteDir = resolvedPath ? path.dirname(resolvedPath) : '';

  for (const n of allNodes) {
    if (resolvedPath && n.path === resolvedPath) continue;
    if (n.title.toLowerCase() === noteTitle.toLowerCase()) continue;

    const tags = (JSON.parse(n.tags_json || '[]') as string[]).map((t) => t.toLowerCase());
    let tagOverlap = 0;
    for (const t of tags) if (noteTags.has(t)) tagOverlap++;

    const candTokens = tokenize(`${n.title} ${n.stem} ${tags.join(' ')}`);
    let tokenOverlap = 0;
    for (const tok of candTokens) if (noteTokens.has(tok)) tokenOverlap++;

    const qmdScore = qmdScores.get(n.path) ?? 0;
    const sameDirBonus = noteDir && path.dirname(n.path) === noteDir ? 0.15 : 0;
    const hub = isHubNode(n);

    const baseScore = qmdScore * 2.0 + tagOverlap * 0.6 + tokenOverlap * 0.45 + sameDirBonus;

    // Outbound suggestions: prefer concrete content notes (non-MOC) not already linked
    const alreadyLinked =
      existingTargetsLower.has(n.title.toLowerCase()) ||
      existingTargetsLower.has(n.stem.toLowerCase());

    if (!alreadyLinked && !hub && baseScore > 0.25) {
      const { type, rationale } = inferEdgeType(rawContent, n.title);
      outboundCandidates.push({
        targetId: n.id,
        targetTitle: n.title,
        targetPath: n.path,
        targetRelPath: n.rel_path,
        score: Number(baseScore.toFixed(3)),
        suggestedType: type,
        draftRationale: rationale,
        snippet: formatOutboundSnippet(n.title, type, rationale),
      });
    }

    // Inbound suggestions: MOC / index / high-degree hub notes that don't yet link to this note
    if (hub && !existingInboundIds.has(n.id)) {
      const outDeg = outDegreeMap.get(n.id) ?? 0;
      const isExplicitIndex =
        n.doc_type.toLowerCase() === 'moc' ||
        n.stem.toLowerCase() === '_index' ||
        n.title.toLowerCase().includes('index') ||
        n.title.toLowerCase().includes('moc');
      const hubBonus = isExplicitIndex ? 0.5 : 0.2;
      const hubScore = baseScore + hubBonus + Math.min(0.4, outDeg * 0.02);
      if (hubScore > 0.4) {
        const reasons: string[] = [];
        if (isExplicitIndex) reasons.push('MOC/index entry point');
        else reasons.push(`hub (${outDeg} outbound links)`);
        if (tagOverlap > 0) reasons.push(`${tagOverlap} shared tag(s)`);
        if (tokenOverlap > 0) reasons.push(`${tokenOverlap} shared topic term(s)`);
        inboundCandidates.push({
          hubId: n.id,
          hubTitle: n.title,
          hubPath: n.path,
          hubRelPath: n.rel_path,
          score: Number(hubScore.toFixed(3)),
          reason: reasons.join(', '),
          snippet: `- [[${noteTitle}]]`,
        });
      }
    }
  }

  outboundCandidates.sort((a, b) => b.score - a.score);
  inboundCandidates.sort((a, b) => b.score - a.score);

  return {
    noteTitle,
    notePath: resolvedPath,
    outbound: outboundCandidates.slice(0, limit),
    inbound: inboundCandidates.slice(0, limit),
    readOnly: true,
  };
}
