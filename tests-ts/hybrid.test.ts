import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { compileSpace } from '../src-ts/compiler.js';
import { hybridSearch, type QmdSearchHit } from '../src-ts/qmd.js';

describe('Datacortex v2 hybrid retrieval (QMD recall -> graph traversal)', () => {
  it('enriches QMD recall hits with epistemic tiers, 1-hop typed edges, and active conflict alerts', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'datacortex-hybrid-'));
    const spaceDir = path.join(root, '0-personal');
    const zettelDir = path.join(spaceDir, '3-knowledge', 'zettel');
    fs.mkdirSync(zettelDir, { recursive: true });

    const targetPath = path.join(zettelDir, 'egress-proxy.md');
    fs.writeFileSync(
      targetPath,
      `---
title: Egress Proxy Architecture
epistemic_tier: T2
---
# Egress Proxy Architecture
All outbound pod traffic routes through an explicit allowlisted squid egress proxy.
conflicts_with: [[Direct Internet Egress]] — bypasses audit trail and egress enforcement
requires: [[Tailscale Overlay]] — private transport for git-sync
`,
    );

    fs.writeFileSync(
      path.join(zettelDir, 'Direct Internet Egress.md'),
      `---
title: Direct Internet Egress
epistemic_tier: T5
---
# Direct Internet Egress
Unrestricted outbound access from worker pods.
`,
    );

    fs.writeFileSync(
      path.join(zettelDir, 'Tailscale Overlay.md'),
      `---
title: Tailscale Overlay
epistemic_tier: T3
---
# Tailscale Overlay
Mesh VPN connecting fleet hosts securely.
`,
    );

    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const db = new Database(path.join(spaceDir, '.datacore', 'knowledge.db'), { readonly: true });

    const mockQmdSearch = async (): Promise<QmdSearchHit[]> => [
      {
        path: targetPath,
        score: 0.89,
        snippet: 'All outbound pod traffic routes through an explicit allowlisted squid egress proxy.',
      },
    ];

    const res = await hybridSearch({
      query: 'egress proxy',
      db,
      spaceDir,
      qmdSearch: mockQmdSearch,
      asOf: '2027-01-01',
    });

    expect(res.results.length).toBe(1);
    const hit = res.results[0];
    expect(hit.title).toBe('Egress Proxy Architecture');
    expect(hit.epistemicTier).toBe('T2');
    expect(hit.conflicts.length).toBe(1);
    expect(hit.conflicts[0].otherTitle).toBe('Direct Internet Egress');
    expect(hit.conflicts[0].rationale).toContain('audit trail');
    expect(hit.relatedEdges.map((e) => `${e.edgeType}:${e.otherTitle}`)).toContain(
      'requires:Tailscale Overlay',
    );

    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('falls back cleanly to legacy files_fts on uncompiled DBs without graph_nodes and handles hyphenated queries (H5, M5)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'datacortex-legacy-fts-'));
    const spaceDir = path.join(root, '0-personal');
    fs.mkdirSync(path.join(spaceDir, '.datacore'), { recursive: true });
    const dbPath = path.join(spaceDir, '.datacore', 'knowledge.db');

    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE files (id TEXT PRIMARY KEY, path TEXT NOT NULL, title TEXT NOT NULL);
      CREATE VIRTUAL TABLE files_fts USING fts5(title, content);
      INSERT INTO files (rowid, id, path, title) VALUES (1, 'f1', '/tmp/egress-proxy.md', 'Egress Proxy');
      INSERT INTO files_fts (rowid, title, content) VALUES (1, 'Egress Proxy', 'Allowlisted egress-proxy setup for agents');
    `);

    const res = await hybridSearch({
      query: 'egress-proxy',
      db,
      spaceDir,
      limit: 5,
    });

    expect(res.engine).toBe('fts5-fallback');
    expect(res.results.length).toBe(1);
    expect(res.results[0].title).toBe('Egress Proxy');
    expect(res.results[0].nodeId).toBeNull();

    // New-M8: Unicode & CJK queries survive FTS5 sanitization
    db.prepare('INSERT INTO files (rowid, id, path, title) VALUES (2, ?, ?, ?)').run(
      'f2',
      path.join(spaceDir, '3-knowledge', 'zettel', 'unicode.md'),
      '知识 Note',
    );
    db.prepare('INSERT INTO files_fts (rowid, title, content) VALUES (2, ?, ?)').run(
      '知识 Note',
      'človek and 知识 graph semantics',
    );
    const uniRes = await hybridSearch({
      query: '知识',
      db,
      spaceDir,
      limit: 5,
    });
    expect(uniRes.engine).toBe('fts5-fallback');
    expect(uniRes.results.length).toBe(1);
    expect(uniRes.results[0].title).toBe('知识 Note');

    // Wave 3b M5: legacy qmd-collections.json without `ignore` inherits QMD_IGNORE_PATTERNS
    const { resolveQmdCollections, QMD_IGNORE_PATTERNS } = await import('../src-ts/qmd.js');
    fs.writeFileSync(
      path.join(spaceDir, '.datacore', 'qmd-collections.json'),
      JSON.stringify({ collections: { knowledge: { path: path.join(spaceDir, '3-knowledge'), pattern: '**/*.md' } } }),
    );
    const cols = resolveQmdCollections(spaceDir);
    expect(cols.knowledge.ignore).toEqual(QMD_IGNORE_PATTERNS);

    // Explicit ignore: [] in manifest is respected rather than overwritten
    fs.writeFileSync(
      path.join(spaceDir, '.datacore', 'qmd-collections.json'),
      JSON.stringify({ collections: { knowledge: { path: path.join(spaceDir, '3-knowledge'), pattern: '**/*.md', ignore: [] } } }),
    );
    const colsExplicitEmpty = resolveQmdCollections(spaceDir);
    expect(colsExplicitEmpty.knowledge.ignore).toEqual([]);

    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('promotes 1-hop typed neighbors and re-ranks by semantic + recency + centrality when expand=true', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'datacortex-expand-'));
    const spaceDir = path.join(root, '0-personal');
    const zettelDir = path.join(spaceDir, '3-knowledge', 'zettel');
    fs.mkdirSync(zettelDir, { recursive: true });

    const seedPath = path.join(zettelDir, 'legacy-proxy.md');
    fs.writeFileSync(
      seedPath,
      `---
title: Legacy Proxy Design
epistemic_tier: T3
---
# Legacy Proxy Design
Old proxy setup for outbound HTTP traffic.
conflicts_with: [[Direct Egress]] — bypasses audit trail
related: [[Minor Footnote]]
`,
    );

    const supersederPath = path.join(zettelDir, 'canonical-egress.md');
    fs.writeFileSync(
      supersederPath,
      `---
title: Canonical Egress Decision
epistemic_tier: T1
---
# Canonical Egress Decision
Authoritative architecture replacing the old gateway design.
supersedes: [[Legacy Proxy Design]] — replaces legacy squid gateway with signed policy proxy
`,
    );

    const conflictPath = path.join(zettelDir, 'direct-egress.md');
    fs.writeFileSync(
      conflictPath,
      `---
title: Direct Egress
epistemic_tier: T5
---
# Direct Egress
Unrestricted container network access.
`,
    );

    const footnotePath = path.join(zettelDir, 'minor-footnote.md');
    fs.writeFileSync(
      footnotePath,
      `---
title: Minor Footnote
---
# Minor Footnote
Tangential remark.
`,
    );

    // Expired edge must NOT be promoted when asOf is after valid_until
    const expiredPath = path.join(zettelDir, 'expired-note.md');
    fs.writeFileSync(
      expiredPath,
      `---
title: Expired Proposal
edges:
  - target: Legacy Proxy Design
    type: extends
    rationale: temporary experiment
    valid_until: 2026-06-01
---
# Expired Proposal
Old retired experiment.
`,
    );

    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const db = new Database(path.join(spaceDir, '.datacore', 'knowledge.db'), { readonly: true });

    const mockQmdSearch = async (): Promise<QmdSearchHit[]> => [
      {
        path: seedPath,
        score: 0.85,
        snippet: 'Old proxy setup for outbound HTTP traffic.',
      },
    ];

    const res = await hybridSearch({
      query: 'proxy',
      db,
      spaceDir,
      qmdSearch: mockQmdSearch,
      asOf: '2027-01-01',
      expand: true,
      limit: 5,
    });

    // Direct hit stays #1 thanks to 1.2x direct boost
    expect(res.results[0].title).toBe('Legacy Proxy Design');
    expect(res.results[0].expanded).toBe(false);
    expect(res.results[0].ranking?.directBoost).toBe(1.2);

    // Active 1-hop neighbors are promoted into ranked results
    const titles = res.results.map((r) => r.title);
    expect(titles).toContain('Canonical Egress Decision');
    expect(titles).toContain('Direct Egress');
    expect(titles).toContain('Minor Footnote');

    // Temporally expired neighbor is NOT promoted
    expect(titles).not.toContain('Expired Proposal');

    // Typed neighbors (conflicts_with 0.95 / supersedes 0.92) outrank bare `related` (0.65)
    const idxConflict = titles.indexOf('Direct Egress');
    const idxSuperseder = titles.indexOf('Canonical Egress Decision');
    const idxFootnote = titles.indexOf('Minor Footnote');
    expect(idxConflict).toBeLessThan(idxFootnote);
    expect(idxSuperseder).toBeLessThan(idxFootnote);

    const supersederHit = res.results[idxSuperseder];
    expect(supersederHit.expanded).toBe(true);
    expect(supersederHit.expandedFrom?.edgeType).toBe('supersedes');
    expect(supersederHit.expandedFrom?.title).toBe('Legacy Proxy Design');
    expect(supersederHit.epistemicTier).toBe('T1');
    expect(supersederHit.snippet).toContain('Authoritative architecture');

    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
