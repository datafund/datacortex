import { describe, it, expect } from 'vitest';
import { parseNote } from '../src-ts/parser.js';
import { buildNodeLookupIndex, resolveTarget } from '../src-ts/resolver.js';
import { VALID_EDGE_TYPES, EPISTEMIC_TIERS } from '../src-ts/schema.js';

describe('Datacortex v2 parser (P0c + P1 authoring surface)', () => {
  it('exposes the fixed 6-type edge vocabulary and T1-T5 epistemic tiers', () => {
    expect([...VALID_EDGE_TYPES]).toEqual([
      'related',
      'extends',
      'implements',
      'supersedes',
      'requires',
      'conflicts_with',
    ]);
    expect(Object.keys(EPISTEMIC_TIERS)).toEqual(['T1', 'T2', 'T3', 'T4', 'T5']);
  });

  it('parses frontmatter edges with rationale, temporal bounds, provenance, and epistemic tier', () => {
    const md = `---
title: Datacortex v2 Graph Layer
epistemic_tier: T3
source_url: https://example.org/spec
locator: section-2.1
extends:
  - "[[DIP-0004]]"
  - target: "[[Pretrain Index Patterns]]"
    rationale: "Borrows lite-graph SQLite + graph.json compilation"
    valid_from: "2026-12-31"
edges:
  - target: "[[Legacy Python Embeddings]]"
    type: supersedes
    rationale: "Replaced 500-char mpnet scan with QMD hybrid retrieval"
    valid_from: "2027-01-01"
    valid_until: "2028-01-01"
    source_url: "https://github.com/tobi/qmd"
    locator: "README#architecture"
---

# Datacortex v2 Graph Layer

Body mentions [[DIP-0004]] again and [[Plain Unannotated Note]].

requires: [[SQLite FTS5]] — needed for deterministic BM25 fallback
- conflicts_with:: [[External Graph DB]] -- violates local-first DIP-0004
implements: [[Issue 627|Typed Edges Spec]] — adds rationale and temporal fields

Prose saying this requires [[Prose Mention]] stays related.
Cross-space reference: [Architecture Thesis](../../1-team/3-knowledge/pages/architecture-thesis.md).
Hashtags like #architecture and #knowledge-graph stay in tags, not edges.

\`\`\`markdown
conflicts_with: [[Inside Code Fence]] — must be ignored
\`\`\`
`;

    const parsed = parseNote('/Users/test/Data/0-personal/3-knowledge/zettel/v2-graph.md', md);

    expect(parsed.title).toBe('Datacortex v2 Graph Layer');
    expect(parsed.epistemicTier).toBe('T3');
    expect(parsed.sourceUrl).toBe('https://example.org/spec');
    expect(parsed.locator).toBe('section-2.1');

    // Hashtags stay in tags, NOT in edges
    expect(parsed.tags).toContain('architecture');
    expect(parsed.tags).toContain('knowledge-graph');
    expect(parsed.edges.find((e) => e.target === 'architecture')).toBeUndefined();

    // Code fence ignored
    expect(parsed.edges.find((e) => e.target === 'Inside Code Fence')).toBeUndefined();

    const byTarget = new Map(parsed.edges.map((e) => [e.target, e]));

    // Explicit frontmatter type wins over plain body mention
    expect(byTarget.get('DIP-0004')?.type).toBe('extends');

    expect(byTarget.get('Pretrain Index Patterns')).toMatchObject({
      type: 'extends',
      rationale: 'Borrows lite-graph SQLite + graph.json compilation',
      validFrom: '2026-12-31',
    });

    expect(byTarget.get('Legacy Python Embeddings')).toMatchObject({
      type: 'supersedes',
      rationale: 'Replaced 500-char mpnet scan with QMD hybrid retrieval',
      validFrom: '2027-01-01',
      validUntil: '2028-01-01',
      sourceUrl: 'https://github.com/tobi/qmd',
      locator: 'README#architecture',
    });

    expect(byTarget.get('SQLite FTS5')).toMatchObject({
      type: 'requires',
      rationale: 'needed for deterministic BM25 fallback',
    });

    expect(byTarget.get('External Graph DB')).toMatchObject({
      type: 'conflicts_with',
      rationale: 'violates local-first DIP-0004',
    });

    expect(byTarget.get('Issue 627')).toMatchObject({
      type: 'implements',
      rationale: 'adds rationale and temporal fields',
    });

    expect(byTarget.get('Plain Unannotated Note')).toMatchObject({
      type: 'related',
      rationale: null,
    });

    expect(byTarget.get('Prose Mention')).toMatchObject({
      type: 'related',
      rationale: null,
    });

    // Cross-space relative markdown link captured with markdown-link syntax
    const cross = parsed.edges.find((e) => e.syntax === 'markdown-link');
    expect(cross).toBeDefined();
    expect(cross?.target).toBe('../../1-team/3-knowledge/pages/architecture-thesis.md');
    expect(cross?.isCrossSpace).toBe(true);
  });

  it('accepts epistemic tier canonical labels as well as T1-T5 codes and ignores sentinel none targets', () => {
    const md = `---
title: Replicated Study
epistemic_tier: replicated_ablation
supersedes: none
---
Body text.
`;
    const parsed = parseNote('/tmp/study.md', md);
    expect(parsed.epistemicTier).toBe('T1');
    expect(parsed.edges).toHaveLength(0);
  });

  it('does not fabricate typed edges from rationale wikilinks and preserves full rationale (H3)', () => {
    const md = `---
title: Policy Note
---
conflicts_with: [[Target B]] — see [[Evidence Note]] for details
`;
    const parsed = parseNote('/tmp/policy.md', md);
    const conflicts = parsed.edges.filter((e) => e.type === 'conflicts_with');
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].target).toBe('Target B');
    expect(conflicts[0].rationale).toBe('see [[Evidence Note]] for details');
    expect(parsed.edges.find((e) => e.target === 'Evidence Note' && e.type === 'conflicts_with')).toBeUndefined();
  });

  it('preserves distinct relation types and disjoint temporal intervals to the same target (H3)', () => {
    const md = `---
title: Multi-Relation Note
edges:
  - target: "[[Target B]]"
    type: conflicts_with
    rationale: "Early incompatibility"
    valid_from: "2025-01-01T00:00:00Z"
    valid_until: "2025-06-01"
  - target: "[[Target B]]"
    type: conflicts_with
    rationale: "Renewed incompatibility"
    valid_from: "2026-01-01"
---
extends: [[Target B]] — builds on core interface
conflicts_with: [[Target B]] — disagrees on locking model
`;
    const parsed = parseNote('/tmp/multi.md', md);
    const targetBEdges = parsed.edges.filter((e) => e.target === 'Target B');
    expect(targetBEdges.some((e) => e.type === 'extends')).toBe(true);
    const conflictEdges = targetBEdges.filter((e) => e.type === 'conflicts_with');
    expect(conflictEdges.length).toBeGreaterThanOrEqual(2);
    // Quoted ISO timestamp normalized to YYYY-MM-DD (M7)
    expect(conflictEdges.find((e) => e.rationale === 'Early incompatibility')?.validFrom).toBe('2025-01-01');
  });

  it('ignores nested code fences, inline code, embeds, URL fragments, and handles empty frontmatter (H3)', () => {
    const md = `---
---

Real link [[Real Target]] and inline \`[[InlineCode]]\` and embed ![[diagram.png]].
See https://example.org/docs#architecture-section for details.

\`\`\`\`markdown
\`\`\`
conflicts_with: [[Nested Fence Fake]] — must never be parsed
\`\`\`
conflicts_with: [[Still Inside Four Backticks]] — also ignored
\`\`\`\`

---
Footer after horizontal rule [[Footer Target]]
`;
    const parsed = parseNote('/tmp/edge-cases.md', md);
    const targets = parsed.edges.map((e) => e.target);
    expect(targets).toContain('Real Target');
    expect(targets).toContain('Footer Target');
    expect(targets).not.toContain('InlineCode');
    expect(targets).not.toContain('diagram.png');
    expect(targets).not.toContain('Nested Fence Fake');
    expect(targets).not.toContain('Still Inside Four Backticks');
    expect(parsed.tags).not.toContain('architecture-section');
  });

  it('handles multiline & double-backtick inline code, special-char frontmatter paths, bare relative md links, and quoted/unquoted timestamps (Wave 3)', () => {
    // H3: multiline backtick span & double-backtick span containing single backtick
    const codeMd = `---
title: Code Spans
edges:
  - target: 3-knowledge/a|b.md
    type: conflicts_with
    valid_from: 2027-01-01T00:30:00+02:00
  - target: 3-knowledge/c#d.md
    type: extends
    valid_from: "2027-01-01T00:30:00+02:00"
---
Intro \`span line 1
conflicts_with: [[MultiLineCode]] — must be ignored
span line 3\` end.
Double ticks \`\`contains \` single tick [[DoubleTickCode]] inside\`\` end.
`;
    const parsed = parseNote('/v/3-knowledge/src.md', codeMd);
    const targets = parsed.edges.map((e) => e.target);
    expect(targets).not.toContain('MultiLineCode');
    expect(targets).not.toContain('DoubleTickCode');

    // H4: frontmatter relPaths with `|` and `#` keep full identity & resolve
    const pipeEdge = parsed.edges.find((e) => e.type === 'conflicts_with');
    const hashEdge = parsed.edges.find((e) => e.type === 'extends');
    expect(pipeEdge?.target).toBe('3-knowledge/a|b.md');
    expect(hashEdge?.target).toBe('3-knowledge/c#d.md');

    // M7: quoted and unquoted YAML timestamps normalize identically
    expect(pipeEdge?.validFrom).toBe('2027-01-01');
    expect(hashEdge?.validFrom).toBe('2027-01-01');

    const idx = buildNodeLookupIndex([
      {
        id: 'pipe-node',
        path: '/v/3-knowledge/a|b.md',
        relPath: '3-knowledge/a|b.md',
        title: 'Pipe Node',
        stem: 'a|b',
        isStub: false,
        aliases: [],
      },
      {
        id: 'hash-node',
        path: '/v/3-knowledge/c#d.md',
        relPath: '3-knowledge/c#d.md',
        title: 'Hash Node',
        stem: 'c#d',
        isStub: false,
        aliases: [],
      },
      {
        id: 'other-b',
        path: '/v/3-knowledge/other/b.md',
        relPath: '3-knowledge/other/b.md',
        title: 'Other B',
        stem: 'b',
        isStub: false,
        aliases: [],
      },
    ]);
    expect(resolveTarget(pipeEdge!.target, pipeEdge!.syntax, '/v/3-knowledge/src.md', idx)).toBe('pipe-node');
    expect(resolveTarget(hashEdge!.target, hashEdge!.syntax, '/v/3-knowledge/src.md', idx)).toBe('hash-node');

    // M1: bare relative markdown link `[B](b.md)` must NOT fall back to another directory's `b.md`
    expect(resolveTarget('b.md', 'markdown-link', '/v/3-knowledge/sub/src.md', idx)).toBeNull();

    // Wave 3b H3: unclosed backtick in paragraph 1 must NOT cross blank line to hide links in paragraph 2
    const paraMd = `---\ntitle: Para Test\n---\nParagraph one has an unclosed \`backtick here.\n\nParagraph two has [[Visible Link]] and another \`tick.\n`;
    const paraParsed = parseNote('/v/3-knowledge/para.md', paraMd);
    expect(paraParsed.edges.map((e) => e.target)).toContain('Visible Link');
  });
});
