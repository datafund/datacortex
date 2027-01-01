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
});
