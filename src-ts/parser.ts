import crypto from 'node:crypto';
import path from 'node:path';
import yaml from 'js-yaml';
import {
  VALID_EDGE_TYPE_SET,
  normalizeEpistemicTier,
  normalizeIsoDate,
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

// Match only the leading wikilink target(s) before rationale separator (`—`, `--`, `-`, etc.)
// so wikilinks mentioned inside the rationale never become extra typed targets.
const TYPED_LINE_RE =
  /^\s*(?:[-*>]\s+)?(related|extends|implements|supersedes|requires|conflicts_with):{1,2}\s+(\[\[[^\]]+\]\](?:\s*,\s*\[\[[^\]]+\]\])*)(.*)$/i;
const WIKI_LINK_RE = /(?<![!#])\[\[([^\]]+)\]\]/g;
const MARKDOWN_LINK_RE = /(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const HASHTAG_RE = /(?:^|\s)#([a-zA-Z][a-zA-Z0-9_-]*)/g;
const CROSS_SPACE_RE = /(?:^|\/)\d+-[a-zA-Z0-9_-]+\//;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})/;

/**
 * Strip fenced code blocks and CommonMark inline code spans (supporting arbitrary backtick-run
 * lengths and multiline inline code spans) while preserving newlines 1:1 so line numbers stay exact.
 */
function stripMarkdownCodePreserveLines(body: string): string {
  const lines = body.split(/\r?\n/);
  const maskedLines: string[] = [];
  let activeFence: { char: string; len: number } | null = null;

  for (const line of lines) {
    const trimmed = line.trimStart();
    const fenceMatch = trimmed.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const fChar = marker[0];
      const fLen = marker.length;
      if (!activeFence) {
        activeFence = { char: fChar, len: fLen };
        maskedLines.push('');
        continue;
      }
      const rest = trimmed.slice(fLen).trim();
      if (fChar === activeFence.char && fLen >= activeFence.len && rest.length === 0) {
        activeFence = null;
      }
      maskedLines.push('');
      continue;
    }
    maskedLines.push(activeFence ? '' : line);
  }

  const text = maskedLines.join('\n');
  let out = '';
  let i = 0;
  const n = text.length;

  while (i < n) {
    if (text[i] === '`') {
      let runEnd = i;
      while (runEnd < n && text[runEnd] === '`') runEnd++;
      const tickLen = runEnd - i;

      // Search for a matching closing backtick run of exact length `tickLen`, stopping at paragraph breaks (blank lines)
      let j = runEnd;
      let closeStart = -1;
      while (j < n) {
        if (text[j] === '\n') {
          let p = j + 1;
          while (p < n && (text[p] === ' ' || text[p] === '\t')) p++;
          if (p < n && text[p] === '\n') {
            break; // CommonMark inline code spans cannot cross blank lines
          }
          j++;
          continue;
        }
        if (text[j] === '`') {
          let closeEnd = j;
          while (closeEnd < n && text[closeEnd] === '`') closeEnd++;
          if (closeEnd - j === tickLen) {
            closeStart = j;
            break;
          }
          j = closeEnd;
        } else {
          j++;
        }
      }

      if (closeStart !== -1) {
        const spanEnd = closeStart + tickLen;
        for (let k = i; k < spanEnd; k++) {
          out += text[k] === '\n' ? '\n' : ' ';
        }
        i = spanEnd;
        continue;
      }

      // Unclosed backtick run: emit literally
      out += text.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    out += text[i];
    i++;
  }

  return out;
}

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

function asIsoDateOrNull(val: unknown): string | null {
  return normalizeIsoDate(asStringOrNull(val));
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
  // Handle empty frontmatter `---\n---\n` explicitly so it never swallows body up to a horizontal rule
  const emptyMatch = content.match(/^---\r?\n---(?:\r?\n|$)/);
  if (emptyMatch) {
    const headerLines = emptyMatch[0].split(/\r?\n/).length - 1;
    return { fm: {}, body: content.slice(emptyMatch[0].length), bodyStartLine: headerLines + 1 };
  }
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { fm: {}, body: content, bodyStartLine: 1 };
  }
  let fm: Record<string, unknown> = {};
  try {
    // Use CORE_SCHEMA so unquoted ISO timestamps stay strings and normalize identically to quoted strings (M7)
    const loaded = yaml.load(match[1], { schema: yaml.CORE_SCHEMA });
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
  // Only split on `|` alias separator for wikilinks; keep plain frontmatter file paths verbatim (H4)
  const target = m ? cleanWikiTarget(m[1]) : trimmed;
  if (SENTINEL_TARGETS.has(target.toLowerCase())) {
    return { target: '', syntax: m ? 'wiki-link' : 'frontmatter' };
  }
  return { target, syntax: m ? 'wiki-link' : 'frontmatter' };
}

function extractInlineRationale(afterTarget: string): string | null {
  const cleaned = afterTarget
    .trim()
    .replace(/^(?:—|--|–|-|:)\s*/, '')
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

function edgeRichnessScore(edge: ParsedEdge): number {
  return (
    (edge.type !== 'related' ? 4 : 0) +
    (edge.rationale ? 2 : 0) +
    (edge.validFrom || edge.validUntil ? 2 : 0) +
    (edge.sourceUrl || edge.locator ? 1 : 0)
  );
}

function isBareRelated(edge: ParsedEdge): boolean {
  return (
    edge.type === 'related' &&
    !edge.rationale &&
    !edge.validFrom &&
    !edge.validUntil &&
    !edge.sourceUrl &&
    !edge.locator
  );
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

  // Deduplicate equivalent assertions while preserving distinct relation types and disjoint temporal intervals
  const edgeMap = new Map<string, ParsedEdge>();
  const typedTargets = new Set<string>();

  const recordEdge = (edge: ParsedEdge): void => {
    if (!edge.target) return;
    const family = edge.syntax === 'markdown-link' ? 'md' : 'wl';
    const targetLower = edge.target.toLowerCase();
    const targetFamilyKey = `${family}:${targetLower}`;

    // Do not let a bare body [[mention]] add a redundant `related` row when a typed relation exists
    if (isBareRelated(edge) && typedTargets.has(targetFamilyKey)) {
      return;
    }

    // Conversely, when an explicit typed edge arrives, drop any prior bare `related` placeholder
    if (edge.type !== 'related') {
      typedTargets.add(targetFamilyKey);
      const bareKey = `${family}:related:${targetLower}::`;
      const maybeBare = edgeMap.get(bareKey);
      if (maybeBare && isBareRelated(maybeBare)) {
        edgeMap.delete(bareKey);
      }
    }

    const key = `${family}:${edge.type}:${targetLower}:${edge.validFrom ?? ''}:${edge.validUntil ?? ''}`;
    const existing = edgeMap.get(key);
    if (!existing) {
      edgeMap.set(key, edge);
      return;
    }
    if (edgeRichnessScore(edge) > edgeRichnessScore(existing)) {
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
        validFrom: asIsoDateOrNull(rec.valid_from ?? rec.validFrom),
        validUntil: asIsoDateOrNull(rec.valid_until ?? rec.validUntil),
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
          validFrom: asIsoDateOrNull(rec.valid_from ?? rec.validFrom),
          validUntil: asIsoDateOrNull(rec.valid_until ?? rec.validUntil),
          sourceUrl: asStringOrNull(rec.source_url ?? rec.sourceUrl),
          locator: asStringOrNull(rec.locator),
          lineNumber: null,
          isCrossSpace: false,
        });
      }
    }
  }

  // 3. Body scan (line-by-line after stripping fenced blocks and multiline/multi-tick inline code spans)
  const lines = stripMarkdownCodePreserveLines(body).split('\n');

  for (let i = 0; i < lines.length; i++) {
    const cleanLine = lines[i];
    if (!cleanLine.trim()) continue;
    const lineNumber = bodyStartLine + i;

    // 3a. Inline typed wikilink line: `extends: [[Target]] — rationale`
    const typedMatch = cleanLine.match(TYPED_LINE_RE);
    let scanForPlainLinks = cleanLine;
    if (typedMatch) {
      const edgeType = typedMatch[1].toLowerCase() as EdgeType;
      const targetSegment = typedMatch[2];
      const trailingSegment = typedMatch[3] ?? '';
      const rationale = extractInlineRationale(trailingSegment);
      for (const m of targetSegment.matchAll(WIKI_LINK_RE)) {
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
      // Only scan the trailing rationale segment for any additional plain `related` references
      scanForPlainLinks = trailingSegment;
    }

    // 3b. Standard [[wikilinks]] on line (skipping Obsidian embeds `![[...]]`)
    for (const m of scanForPlainLinks.matchAll(WIKI_LINK_RE)) {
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

    // 3c. Relative markdown links (including cross-space relative links)
    for (const m of cleanLine.matchAll(MARKDOWN_LINK_RE)) {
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

    // 3d. Hashtags go into tags ONLY (never into edges; require whitespace/start so URL #fragments are skipped)
    for (const m of cleanLine.matchAll(HASHTAG_RE)) {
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
