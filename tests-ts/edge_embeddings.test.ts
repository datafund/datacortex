import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { compileSpace } from '../src-ts/compiler.js';
import {
  formatEdgeContext,
  compileEdgeEmbeddings,
  searchEdgesSemantic,
  type EdgeEmbedder,
} from '../src-ts/edge_embeddings.js';

/**
 * Deterministic bag-of-concepts test embedder so unit tests run offline in <50ms
 * without loading GGUF models, while proving real cosine ranking semantics.
 */
function createMockEmbedder(): EdgeEmbedder & { calls: string[] } {
  const vocab = [
    'egress',
    'proxy',
    'audit',
    'security',
    'conflict',
    'bypass',
    'ledger',
    'actor',
    'extends',
    'supersedes',
    'temporal',
    'cache',
  ];
  const calls: string[] = [];
  const encode = (text: string): number[] => {
    const lower = text.toLowerCase();
    const vec = vocab.map((tok) => (lower.includes(tok) ? 1 : 0));
    const norm = Math.hypot(...vec) || 1;
    return vec.map((v) => v / norm);
  };
  return {
    model: 'mock-concept-12d',
    calls,
    async embedBatch(texts: string[]): Promise<number[][]> {
      calls.push(...texts);
      return texts.map(encode);
    },
  };
}

describe('P2: Edge-context embeddings and semantic relation search', () => {
  it('formats edge context with source title, relation, target title, and rationale (never bare label)', () => {
    const ctx = formatEdgeContext({
      sourceTitle: 'Egress Proxy Architecture',
      edgeType: 'conflicts_with',
      targetTitle: 'Direct Internet Egress',
      rationale: 'bypasses audit trail and egress enforcement',
    });
    expect(ctx).toContain('Egress Proxy Architecture');
    expect(ctx).toContain('conflicts_with');
    expect(ctx).toContain('Direct Internet Egress');
    expect(ctx).toContain('bypasses audit trail');
    expect(ctx.length).toBeGreaterThan('conflicts_with'.length + 20);
  });

  it('compiles derived edge embeddings incrementally, prunes orphans, and searches semantically with temporal & type filters', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'datacortex-p2-'));
    const spaceDir = path.join(root, '0-personal');
    const zettelDir = path.join(spaceDir, '3-knowledge', 'zettel');
    fs.mkdirSync(zettelDir, { recursive: true });

    fs.writeFileSync(
      path.join(zettelDir, 'egress-proxy.md'),
      `---
title: Egress Proxy Architecture
edges:
  - target: Direct Internet Egress
    type: conflicts_with
    rationale: bypasses audit trail and egress security enforcement
    valid_from: 2026-01-01
  - target: Legacy Firewall Proxy
    type: conflicts_with
    rationale: old egress proxy conflict expired after migration
    valid_from: 2025-01-01
    valid_until: 2025-12-31
---
# Egress Proxy Architecture
Routes all outbound traffic through an allowlisted egress proxy.
`,
    );
    fs.writeFileSync(
      path.join(zettelDir, 'Direct Internet Egress.md'),
      `---\ntitle: Direct Internet Egress\n---\n# Direct Internet Egress\nDirect outbound access.\n`,
    );
    fs.writeFileSync(
      path.join(zettelDir, 'Legacy Firewall Proxy.md'),
      `---\ntitle: Legacy Firewall Proxy\n---\n# Legacy Firewall Proxy\nRetired firewall.\n`,
    );
    fs.writeFileSync(
      path.join(zettelDir, 'ledger-v2.md'),
      `---
title: Ledger Actor Guard
---
# Ledger Actor Guard
extends: [[Ledger Base]] — adds actor identity checks to ledger cache
`,
    );
    fs.writeFileSync(
      path.join(zettelDir, 'Ledger Base.md'),
      `---\ntitle: Ledger Base\n---\n# Ledger Base\nBase event ledger.\n`,
    );

    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const db = new Database(path.join(spaceDir, '.datacore', 'knowledge.db'));
    const embedder = createMockEmbedder();

    const first = await compileEdgeEmbeddings(db, embedder, { onlyTyped: true });
    expect(first.embedded).toBe(3);
    expect(first.skipped).toBe(0);
    expect(first.totalStored).toBe(3);
    expect(first.derived).toBe(true);

    // Second run with no changes skips everything (incremental cache hit)
    const beforeCalls = embedder.calls.length;
    const second = await compileEdgeEmbeddings(db, embedder, { onlyTyped: true });
    expect(second.embedded).toBe(0);
    expect(second.skipped).toBe(3);
    expect(embedder.calls.length).toBe(beforeCalls);

    // C1: Recompiling the space MUST NOT wipe cached edge embeddings
    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const afterRecompile = await compileEdgeEmbeddings(db, embedder, { onlyTyped: true });
    expect(afterRecompile.embedded).toBe(0);
    expect(afterRecompile.skipped).toBe(3);
    expect(afterRecompile.pruned).toBe(0);
    expect(afterRecompile.totalStored).toBe(3);

    // H2: Partial run with `limit: 1` MUST NOT prune other live cached embeddings as orphans
    const limited = await compileEdgeEmbeddings(db, embedder, { onlyTyped: true, limit: 1 });
    expect(limited.pruned).toBe(0);
    expect(limited.totalStored).toBe(3);

    // Semantic relation search for egress proxy conflicts on 2027-01-01 excludes expired 2025 conflict
    const hits = await searchEdgesSemantic(db, embedder, 'everything that conflicts with egress proxy audit bypass', {
      edgeTypes: ['conflicts_with'],
      asOf: '2027-01-01',
      limit: 5,
    });
    expect(hits.length).toBe(1);
    expect(hits[0].sourceTitle).toBe('Egress Proxy Architecture');
    expect(hits[0].targetTitle).toBe('Direct Internet Egress');
    expect(hits[0].edgeType).toBe('conflicts_with');
    expect(hits[0].score).toBeGreaterThan(0.5);

    // Historical query asOf 2025-06-01 includes the then-active legacy conflict
    const historical = await searchEdgesSemantic(db, embedder, 'egress proxy conflict', {
      edgeTypes: ['conflicts_with'],
      asOf: '2025-06-01',
      limit: 5,
    });
    expect(historical.map((h) => h.targetTitle)).toContain('Legacy Firewall Proxy');

    // Rebuildable: force recompute works cleanly and prunes stale edge_ids after removing an edge
    fs.writeFileSync(
      path.join(zettelDir, 'ledger-v2.md'),
      `---\ntitle: Ledger Actor Guard\n---\n# Ledger Actor Guard\nNo links anymore.\n`,
    );
    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const pruned = await compileEdgeEmbeddings(db, embedder, { onlyTyped: true, force: true });
    expect(pruned.totalStored).toBe(2);

    // New-M7: fractional batchSize < 1 clamps safely to 1 instead of infinite loop
    const frac = await compileEdgeEmbeddings(db, embedder, { onlyTyped: true, force: true, batchSize: 0.5 });
    expect(frac.embedded).toBe(2);

    // New-M6: changing rationale + recompiling without re-embedding does NOT serve stale vector semantics
    fs.writeFileSync(
      path.join(zettelDir, 'egress-proxy.md'),
      `---\ntitle: Egress Proxy Architecture\nedges:\n  - target: "[[Direct Internet Egress]]"\n    type: conflicts_with\n    rationale: "Completely revised storage policy"\n    valid_from: "2026-06-01"\n---\n# Egress Proxy Architecture\n`,
    );
    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const staleHits = await searchEdgesSemantic(db, embedder, 'audit bypass', {
      edgeTypes: ['conflicts_with'],
      asOf: '2027-01-01',
      limit: 5,
    });
    expect(staleHits.length).toBe(0);

    // New-M5: same targetRaw with different syntax/resolved target produces distinct edge_keys
    const { computeEdgeKey } = await import('../src-ts/schema.js');
    const k1 = computeEdgeKey({
      sourceId: 'src',
      targetRaw: 'b.md',
      targetId: 'node-1',
      syntax: 'wiki-link',
      edgeType: 'related',
    });
    const k2 = computeEdgeKey({
      sourceId: 'src',
      targetRaw: 'b.md',
      targetId: 'node-2',
      syntax: 'markdown-link',
      edgeType: 'related',
    });
    expect(k1).not.toBe(k2);

    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
