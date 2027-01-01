import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { compileSpace } from '../src-ts/compiler.js';
import {
  getLineage,
  getConflicts,
  getBacklinks,
  getLinkHealth,
  getNeighbors,
} from '../src-ts/queries.js';

function makeTempVault(): { root: string; spaceDir: string; dbPath: string; graphJsonPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'datacortex-v2-'));
  const spaceDir = path.join(root, '0-personal');
  const zettelDir = path.join(spaceDir, '3-knowledge', 'zettel');
  const pagesDir = path.join(spaceDir, '3-knowledge', 'pages');
  fs.mkdirSync(zettelDir, { recursive: true });
  fs.mkdirSync(pagesDir, { recursive: true });

  fs.writeFileSync(
    path.join(zettelDir, 'base-protocol.md'),
    `---
title: Base Protocol
epistemic_tier: T1
---
# Base Protocol
Core foundational design with enough words to not be treated as a stub note in the knowledge base.
`,
  );

  fs.writeFileSync(
    path.join(zettelDir, 'v1-architecture.md'),
    `---
title: V1 Architecture
epistemic_tier: T3
---
# V1 Architecture
implements: [[base-protocol.md]] — first implementation of base protocol
See also [[Missing Concept]].
`,
  );

  fs.writeFileSync(
    path.join(zettelDir, 'v2-architecture.md'),
    `---
title: V2 Architecture
epistemic_tier: T2
edges:
  - target: "[[V1 Architecture]]"
    type: supersedes
    rationale: "Fixes 500-char truncation and adds hybrid RRF"
    valid_from: "2027-01-01"
  - target: "[[Old Conflict Target]]"
    type: conflicts_with
    rationale: "Historical conflict that expired after migration"
    valid_from: "2026-01-01"
    valid_until: "2026-06-01"
---
# V2 Architecture
extends: [[Base_Protocol#overview]] — adds typed temporal edges
conflicts_with: [[Monolith Design]] — cannot share single SQLite lock across processes
`,
  );

  fs.writeFileSync(
    path.join(pagesDir, 'Monolith Design.md'),
    `---
title: Monolith Design
epistemic_tier: T4
---
# Monolith Design
Alternative design advocating one giant process for everything in the workspace.
`,
  );

  fs.writeFileSync(
    path.join(pagesDir, 'Old Conflict Target.md'),
    `---
title: Old Conflict Target
---
# Old Conflict Target
Deprecated note used to test temporal expiration of conflict edges.
`,
  );

  fs.writeFileSync(
    path.join(zettelDir, 'lonely-orphan.md'),
    `---
title: Lonely Orphan
---
# Lonely Orphan
A note with zero inbound and zero outbound document edges. #just-a-tag
`,
  );

  return {
    root,
    spaceDir,
    dbPath: path.join(spaceDir, '.datacore', 'knowledge.db'),
    graphJsonPath: path.join(spaceDir, '.datacore', 'graph.json'),
  };
}

describe('Datacortex v2 compiler & deterministic queries (P1)', () => {
  it('compiles derived SQLite edges table + graph.json and preserves legacy links rows', () => {
    const { root, spaceDir, dbPath, graphJsonPath } = makeTempVault();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    // Seed a legacy links table row to verify compiler does NOT mass-retag or delete it
    const seed = new Database(dbPath);
    seed.exec(`
      CREATE TABLE links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id TEXT NOT NULL,
        target_id TEXT,
        target_title TEXT NOT NULL,
        link_type TEXT DEFAULT 'related',
        syntax TEXT DEFAULT 'wiki-link',
        resolved BOOLEAN DEFAULT 0,
        created_at TEXT
      );
      INSERT INTO links (source_id, target_id, target_title, link_type, syntax, resolved, created_at)
      VALUES ('legacy-src', NULL, 'Legacy Target', 'related', 'wiki-link', 0, '2026-01-01');
    `);
    seed.close();

    const summary = compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    expect(summary.filesIndexed).toBe(6);
    expect(summary.edgesCompiled).toBeGreaterThanOrEqual(5);
    expect(summary.unresolvedEdges).toBe(1); // Only "Missing Concept"
    expect(fs.existsSync(graphJsonPath)).toBe(true);

    // Legacy links table row untouched
    const db = new Database(dbPath, { readonly: true });
    const legacy = db.prepare('SELECT link_type, target_title FROM links').all() as Array<{
      link_type: string;
      target_title: string;
    }>;
    expect(legacy).toEqual([{ link_type: 'related', target_title: 'Legacy Target' }]);

    // graph.json matches compiled counts
    const graphJson = JSON.parse(fs.readFileSync(graphJsonPath, 'utf-8'));
    expect(graphJson.nodes.length).toBe(6);
    expect(graphJson.edges.length).toBe(summary.edgesCompiled);

    // Deterministic lineage: V2 Architecture -> supersedes V1 -> implements Base Protocol (and directly extends Base Protocol)
    const v2Node = graphJson.nodes.find((n: { title: string }) => n.title === 'V2 Architecture');
    const lineage = getLineage(db, v2Node.id, { direction: 'outbound', maxDepth: 4, asOf: '2027-01-01' });
    const edgeTypes = lineage.map((hop) => `${hop.edgeType}:${hop.targetTitle}`);
    expect(edgeTypes).toContain('supersedes:V1 Architecture');
    expect(edgeTypes).toContain('extends:Base Protocol');
    expect(edgeTypes).toContain('implements:Base Protocol');

    // Deterministic conflicts with GateMem temporal honoring (valid_until)
    const activeConflicts = getConflicts(db, v2Node.id, { asOf: '2027-01-01' });
    expect(activeConflicts.length).toBe(1);
    expect(activeConflicts[0].otherTitle).toBe('Monolith Design');
    expect(activeConflicts[0].rationale).toContain('SQLite lock');

    const historicalConflicts = getConflicts(db, v2Node.id, { asOf: '2026-03-01' });
    expect(historicalConflicts.map((c) => c.otherTitle).sort()).toEqual([
      'Monolith Design',
      'Old Conflict Target',
    ]);

    // Backlinks to Base Protocol carry edge type + rationale
    const baseNode = graphJson.nodes.find((n: { title: string }) => n.title === 'Base Protocol');
    const backlinks = getBacklinks(db, baseNode.id);
    expect(backlinks.length).toBe(2);
    expect(backlinks.find((b) => b.sourceTitle === 'V2 Architecture')?.edgeType).toBe('extends');

    // Link-health report detects lonely-orphan & unresolved Missing Concept
    const health = getLinkHealth(db);
    expect(health.orphans.map((o) => o.title)).toContain('Lonely Orphan');
    expect(health.unresolved.map((u) => u.targetTitle)).toContain('Missing Concept');
    expect(health.unresolved[0].suggestion).toBe('create_note');

    // 1-hop neighbors helper for hybrid retrieval
    const neighbors = getNeighbors(db, v2Node.id, { asOf: '2027-01-01' });
    expect(neighbors.map((n) => n.otherTitle)).toContain('Monolith Design');
    expect(neighbors.map((n) => n.otherTitle)).not.toContain('Old Conflict Target');

    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
