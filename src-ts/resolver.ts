import path from 'node:path';

export interface ResolvableNode {
  id: string;
  path: string;
  relPath: string;
  title: string;
  stem: string;
  isStub: boolean;
  aliases: string[];
}

export function normalizeLinkKey(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[-_\s]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export interface NodeLookupIndex {
  byRelPath: Map<string, string>;
  byTitle: Map<string, string>;
  byStem: Map<string, string>;
  byId: Map<string, string>;
  byAlias: Map<string, string>;
  byNormTitle: Map<string, string>;
  byNormStem: Map<string, string>;
  byAbsPath: Map<string, string>;
  idToTitle: Map<string, string>;
}

export function buildNodeLookupIndex(nodes: ResolvableNode[]): NodeLookupIndex {
  // Prefer non-stubs over stubs deterministically, then sort by id
  const ordered = [...nodes].sort((a, b) => {
    if (a.isStub !== b.isStub) return a.isStub ? 1 : -1;
    return a.id.localeCompare(b.id);
  });

  const idx: NodeLookupIndex = {
    byRelPath: new Map(),
    byTitle: new Map(),
    byStem: new Map(),
    byId: new Map(),
    byAlias: new Map(),
    byNormTitle: new Map(),
    byNormStem: new Map(),
    byAbsPath: new Map(),
    idToTitle: new Map(),
  };

  const setIfAbsent = (map: Map<string, string>, key: string, val: string): void => {
    if (key && !map.has(key)) map.set(key, val);
  };

  for (const n of ordered) {
    idx.idToTitle.set(n.id, n.title);
    setIfAbsent(idx.byId, n.id.toLowerCase(), n.id);
    setIfAbsent(idx.byAbsPath, path.resolve(n.path).toLowerCase(), n.id);

    if (n.title) {
      setIfAbsent(idx.byTitle, n.title.trim().toLowerCase(), n.id);
      setIfAbsent(idx.byNormTitle, normalizeLinkKey(n.title), n.id);
    }

    if (n.stem) {
      setIfAbsent(idx.byStem, n.stem.trim().toLowerCase(), n.id);
      setIfAbsent(idx.byNormStem, normalizeLinkKey(n.stem), n.id);
    }

    for (const alias of n.aliases) {
      setIfAbsent(idx.byAlias, alias.trim().toLowerCase(), n.id);
      setIfAbsent(idx.byNormTitle, normalizeLinkKey(alias), n.id);
    }

    const posixNoExt = n.relPath.replace(/\\/g, '/').replace(/\.md$/i, '').replace(/^\/+|\/+$/g, '');
    if (posixNoExt) {
      // Full relative path always indexed for unambiguous lookup
      setIfAbsent(idx.byRelPath, posixNoExt.toLowerCase(), n.id);
      const parts = posixNoExt.toLowerCase().split('/').filter(Boolean);
      for (let k = 2; k <= Math.min(parts.length, 6); k++) {
        setIfAbsent(idx.byRelPath, parts.slice(-k).join('/'), n.id);
      }
    }
  }

  return idx;
}

function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function resolveTarget(
  targetRaw: string,
  syntax: 'wiki-link' | 'frontmatter' | 'markdown-link',
  sourceFilePath: string,
  idx: NodeLookupIndex,
): string | null {
  const cleaned = targetRaw.trim().replace(/\\+$/, '').trim();
  if (!cleaned) return null;

  // H4: Frontmatter targets may carry exact relative paths containing `#` or `|` (e.g. `3-knowledge/a|b.md`).
  // Check exact `relPath` match BEFORE stripping heading/block fragments.
  if (syntax === 'frontmatter') {
    const verbatimNoMd = cleaned.replace(/\.md$/i, '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (verbatimNoMd) {
      const exactRel = idx.byRelPath.get(verbatimNoMd.toLowerCase());
      if (exactRel) return exactRel;
    }
  }

  const pagePart = cleaned.split('#', 1)[0].split('^', 1)[0].trim().replace(/\\+$/, '').trim();
  if (!pagePart) return null;

  // M1: Markdown links (`[B](b.md)`, `[B](../other/b.md)`) resolve strictly relative to the source file
  // directory. Never fall back to global basename/title lookup across other directories.
  if (syntax === 'markdown-link') {
    const decoded = safeDecodeURIComponent(pagePart);
    const resolvedAbs = path.resolve(path.dirname(sourceFilePath), decoded);
    const exact = idx.byAbsPath.get(resolvedAbs.toLowerCase());
    if (exact) return exact;
    return null;
  }

  const noMd = pagePart.replace(/\.md$/i, '');
  const posix = noMd.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!posix) return null;

  if (posix.includes('/')) {
    const relHit = idx.byRelPath.get(posix.toLowerCase());
    if (relHit) return relHit;
    // Qualified relative path (`../...`) must stay unresolved if not matched
    if (posix.startsWith('../') || posix.startsWith('./')) {
      return null;
    }
  }

  const base = posix.includes('/') ? posix.slice(posix.lastIndexOf('/') + 1).trim() : posix;
  if (!base) return null;

  const bl = base.toLowerCase();
  const direct = idx.byTitle.get(bl) ?? idx.byStem.get(bl) ?? idx.byAlias.get(bl) ?? idx.byId.get(bl);
  if (direct) return direct;

  const norm = normalizeLinkKey(base);
  if (!norm) return null;
  return idx.byNormTitle.get(norm) ?? idx.byNormStem.get(norm) ?? null;
}

/**
 * Suggest a repair action for an unresolved target:
 * - `repoint_to:<title>` if a single prefix/substring normalized match exists
 * - `create_note` otherwise
 */
export function suggestRepair(targetRaw: string, idx: NodeLookupIndex): string {
  const norm = normalizeLinkKey(targetRaw.split('#', 1)[0].replace(/\.md$/i, ''));
  if (!norm || norm.length < 4) return 'create_note';

  const candidates: string[] = [];
  for (const [k, nodeId] of idx.byNormTitle.entries()) {
    if (k === norm || (k.length >= 4 && (k.startsWith(norm + '-') || norm.startsWith(k + '-')))) {
      const title = idx.idToTitle.get(nodeId);
      if (title && !candidates.includes(title)) candidates.push(title);
      if (candidates.length > 2) break;
    }
  }
  if (candidates.length === 1) {
    return `repoint_to:${candidates[0]}`;
  }
  return 'create_note';
}
