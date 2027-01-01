import crypto from 'node:crypto';
import path from 'node:path';
import yaml from 'js-yaml';
import {
  VALID_EDGE_TYPE_SET,
  normalizeEpistemicTier,
  type EdgeType,
  type EpistemicTierCode,
} from './schema.js';

export interface ParsedEdge {
  target: string;
  type: EdgeType;
  syntax: 'wiki-link' | 'frontmatter' | 'markdown-link';
  rationale: string | null;
  validFrom: string | null;
  validUntil: string | null;
  sourceUrl: string | null;
  locator: string | null;
  lineNumber: number | null;
  isCrossSpace: boolean;
}

export interface ParsedNote {
  path: string;
  stem: string;
  title: string;
  docType: string;
  isStub: boolean;
  wordCount: number;
  epistemicTier: EpistemicTierCode | null;
  sourceUrl: string | null;
  locator: string | null;
  tags: string[];
  aliases: string[];
  edges: ParsedEdge[];
  contentSha1: string;
  updatedAt: string | null;
}

const TYPED_LINE_RE =
  /^\s*(?:[-*>]\s+)?(related|extends|implements|supersedes|requires|conflicts_with):{1,2}\s+(\[\[.+)$/i;
const WIKI_LINK_RE = /(?<!#)\[\[([^\]]+)\]\]/g;
const MARKDOWN_LINK_RE = /(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const HASHTAG_RE = /(?<!\[)#([a-zA-Z][a-zA-Z0-9_-]*)/g;
const CROSS_SPACE_RE = /(?:^|\/)\d+-[a-zA-Z0-9_-]+\//;

export function cleanWikiTarget(raw: string): string {
  const withoutAlias = raw.includes('|') ? raw.split('|', 1)[0] : raw;
  return withoutAlias.trim().replace(/\\+$/, '').trim();
}

function asStringOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  const s = String(val).trim();
  return s.length > 0 ? s : null;
}

function asStringList(val: unknown): string[] {
  if (!val) return [];
  if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
  if (typeof val === 'string') {
    return val
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function parseFrontmatter(content: string): { fm: Record<string, unknown>; body: string; bodyStartLine: number } {
  if (!content.startsWith('---')) {
    return { fm: {}, body: content, bodyStartLine: 1 };
  }
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { fm: {}, body: content, bodyStartLine: 1 };
  }
  let fm: Record<string, unknown> = {};
  try {
    const loaded = yaml.load(match[1]);
    if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
      fm = loaded as Record<string, unknown>;
    }
  } catch {
    fm = {};
  }
  const headerLines = match[0].split(/\r?\n/).length - 1;
  return { fm, body: content.slice(match[0].length), bodyStartLine: headerLines + 1 };
}

function detectDocType(filePath: string, fm: Record<string, unknown>): string {
  if (typeof fm.type === 'string' && fm.type.trim()) return fm.type.trim().toLowerCase();
  const lower = filePath.toLowerCase();
  if (lower.includes('/zettel/')) return 'zettel';
  if (lower.includes('/pages/')) return 'page';
  if (lower.includes('/literature/')) return 'literature';
  if (lower.includes('/reference/')) return 'reference';
  if (lower.includes('/clippings/')) return 'clipping';
  if (lower.includes('/journals/') || lower.includes('/journal/')) return 'journal';
  if (lower.includes('/0-inbox/')) return 'inbox';
  if (lower.includes('/reports/')) return 'report';
  if (lower.includes('/1-active/')) return 'active';
  return 'note';
}

const SENTINEL_TARGETS = new Set(['none', 'null', 'n/a', 'na', 'nil', '-']);

function parseEdgeTargetWrapper(raw: string): { target: string; syntax: 'wiki-link' | 'frontmatter' } {
  const trimmed = raw.trim();
  const m = trimmed.match(/^\[\[([^\]]+)\]\]$/);
  const target = cleanWikiTarget(m ? m[1] : trimmed);
  if (SENTINEL_TARGETS.has(target.toLowerCase())) {
    return { target: '', syntax: m ? 'wiki-link' : 'frontmatter' };
  }
  return { target, syntax: m ? 'wiki-link' : 'frontmatter' };
}

function extractInlineRationale(afterLastLink: string): string | null {
  const cleaned = afterLastLink
    .trim()
    .replace(/^(?:—|--|–|-|:)\s*/, '')
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function parseNote(filePath: string, content: string): ParsedNote {
  const { fm, body, bodyStartLine } = parseFrontmatter(content);
  const stem = path.basename(filePath, path.extname(filePath));
  const title =
    asStringOrNull(fm.title) ?? stem.replace(/[-_]+/g, ' ').trim();
  const docType = detectDocType(filePath, fm);
  const words = body.trim() ? body.trim().split(/\s+/).length : 0;
  const isStub =
    fm.status === 'stub' || body.toLowerCase().includes('auto-generated stub');

  const epistemicTier =
    normalizeEpistemicTier(fm.epistemic_tier) ??
    normalizeEpistemicTier(fm['epistemic-tier']) ??
    normalizeEpistemicTier(fm.tier);

  const sourceUrl = asStringOrNull(fm.source_url ?? fm['source-url'] ?? fm.url);
  const locator = asStringOrNull(fm.locator);
  const updatedAt = asStringOrNull(fm.updated ?? fm.updated_at ?? fm.date ?? fm.created);

  const aliases = asStringList(fm.aliases ?? fm.alias);
  const tagSet = new Set<string>(asStringList(fm.tags).map((t) => t.toLowerCase()));

  // Edge deduplication map: key -> ParsedEdge (explicit typed/rationale wins over default)
  const edgeMap = new Map<string, ParsedEdge>();

  const recordEdge = (edge: ParsedEdge): void => {
    if (!edge.target) return;
    const key = `${edge.syntax === 'markdown-link' ? 'md' : 'wl'}:${edge.target.toLowerCase()}`;
    const existing = edgeMap.get(key);
    if (!existing) {
      edgeMap.set(key, edge);
      return;
    }
    const existingScore =
      (existing.type !== 'related' ? 2 : 0) +
      (existing.rationale ? 1 : 0) +
      (existing.validFrom || existing.validUntil ? 1 : 0);
    const incomingScore =
      (edge.type !== 'related' ? 2 : 0) +
      (edge.rationale ? 1 : 0) +
      (edge.validFrom || edge.validUntil ? 1 : 0);
    if (incomingScore > existingScore) {
      edgeMap.set(key, edge);
    }
  };

  // 1. Frontmatter explicit `edges:` array
  if (Array.isArray(fm.edges)) {
    for (const item of fm.edges) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const rawTarget = asStringOrNull(rec.target);
      if (!rawTarget) continue;
      const rawType = (asStringOrNull(rec.type ?? rec.relation ?? rec.link_type) ?? 'related').toLowerCase();
      const edgeType: EdgeType = VALID_EDGE_TYPE_SET.has(rawType) ? (rawType as EdgeType) : 'related';
      const { target, syntax } = parseEdgeTargetWrapper(rawTarget);
      recordEdge({
        target,
        type: edgeType,
        syntax,
        rationale: asStringOrNull(rec.rationale ?? rec.why),
        validFrom: asStringOrNull(rec.valid_from ?? rec.validFrom),
        validUntil: asStringOrNull(rec.valid_until ?? rec.validUntil),
        sourceUrl: asStringOrNull(rec.source_url ?? rec.sourceUrl),
        locator: asStringOrNull(rec.locator),
        lineNumber: null,
        isCrossSpace: false,
      });
    }
  }

  // 2. Frontmatter shorthand relation keys (extends, implements, supersedes, requires, conflicts_with, related)
  for (const [key, val] of Object.entries(fm)) {
    const lkey = key.trim().toLowerCase();
    if (!VALID_EDGE_TYPE_SET.has(lkey) || val == null) continue;
    const edgeType = lkey as EdgeType;
    const items = Array.isArray(val) ? val : [val];
    for (const item of items) {
      if (typeof item === 'string') {
        const { target, syntax } = parseEdgeTargetWrapper(item);
        recordEdge({
          target,
          type: edgeType,
          syntax,
          rationale: null,
          validFrom: null,
          validUntil: null,
          sourceUrl: null,
          locator: null,
          lineNumber: null,
          isCrossSpace: false,
        });
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const rawTarget = asStringOrNull(rec.target);
        if (!rawTarget) continue;
        const { target, syntax } = parseEdgeTargetWrapper(rawTarget);
        recordEdge({
          target,
          type: edgeType,
          syntax,
          rationale: asStringOrNull(rec.rationale ?? rec.why),
          validFrom: asStringOrNull(rec.valid_from ?? rec.validFrom),
          validUntil: asStringOrNull(rec.valid_until ?? rec.validUntil),
          sourceUrl: asStringOrNull(rec.source_url ?? rec.sourceUrl),
          locator: asStringOrNull(rec.locator),
          lineNumber: null,
          isCrossSpace: false,
        });
      }
    }
  }

  // 3. Body scan (line-by-line, skipping fenced code blocks)
  const lines = body.split(/\r?\n/);
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const lineNumber = bodyStartLine + i;

    // 3a. Inline typed wikilink line: `extends: [[Target]] — rationale`
    const typedMatch = line.match(TYPED_LINE_RE);
    if (typedMatch) {
      const edgeType = typedMatch[1].toLowerCase() as EdgeType;
      const rest = typedMatch[2];
      const matches = [...rest.matchAll(WIKI_LINK_RE)];
      if (matches.length > 0) {
        const last = matches[matches.length - 1];
        const afterLast = rest.slice((last.index ?? 0) + last[0].length);
        const rationale = extractInlineRationale(afterLast);
        for (const m of matches) {
          const target = cleanWikiTarget(m[1]);
          if (target) {
            recordEdge({
              target,
              type: edgeType,
              syntax: 'wiki-link',
              rationale,
              validFrom: null,
              validUntil: null,
              sourceUrl: null,
              locator: null,
              lineNumber,
              isCrossSpace: false,
            });
          }
        }
      }
    }

    // 3b. Standard [[wikilinks]] on line
    for (const m of line.matchAll(WIKI_LINK_RE)) {
      const target = cleanWikiTarget(m[1]);
      if (target) {
        recordEdge({
          target,
          type: 'related',
          syntax: 'wiki-link',
          rationale: null,
          validFrom: null,
          validUntil: null,
          sourceUrl: null,
          locator: null,
          lineNumber,
          isCrossSpace: false,
        });
      }
    }

    // 3c. Relative markdown links (especially cross-space per ENG-2026-12-19-004)
    for (const m of line.matchAll(MARKDOWN_LINK_RE)) {
      const href = m[1].trim();
      if (!href || /^(?:https?:|mailto:|file:|#)/i.test(href)) continue;
      if (!href.toLowerCase().includes('.md')) continue;
      recordEdge({
        target: href,
        type: 'related',
        syntax: 'markdown-link',
        rationale: null,
        validFrom: null,
        validUntil: null,
        sourceUrl: null,
        locator: null,
        lineNumber,
        isCrossSpace: CROSS_SPACE_RE.test(href),
      });
    }

    // 3d. Hashtags go into tags ONLY (never into edges)
    for (const m of line.matchAll(HASHTAG_RE)) {
      tagSet.add(m[1].toLowerCase());
    }
  }

  // Also capture any [[wikilink]] inside non-relation frontmatter keys like `source: "[[Book]]"`
  for (const [key, val] of Object.entries(fm)) {
    const lkey = key.trim().toLowerCase();
    if (VALID_EDGE_TYPE_SET.has(lkey) || lkey === 'edges' || lkey === 'tags' || lkey === 'aliases') continue;
    if (typeof val === 'string') {
      for (const m of val.matchAll(WIKI_LINK_RE)) {
        const target = cleanWikiTarget(m[1]);
        if (target) {
          recordEdge({
            target,
            type: 'related',
            syntax: 'wiki-link',
            rationale: null,
            validFrom: null,
            validUntil: null,
            sourceUrl: null,
            locator: null,
            lineNumber: null,
            isCrossSpace: false,
          });
        }
      }
    }
  }

  const contentSha1 = crypto.createHash('sha1').update(content, 'utf8').digest('hex');

  return {
    path: filePath,
    stem,
    title,
    docType,
    isStub,
    wordCount: words,
    epistemicTier,
    sourceUrl,
    locator,
    tags: [...tagSet].sort(),
    aliases,
    edges: [...edgeMap.values()],
    contentSha1,
    updatedAt,
  };
}
