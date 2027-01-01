import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tools } from '../tools/index.js';

describe('Datacortex v2 MCP tools (tools/index.js)', () => {
  it('registers all v2 graph & search tools cleanly and executes end-to-end', async () => {
    const names = tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'search',
        'compile',
        'stats',
        'backlinks',
        'lineage',
        'conflicts',
        'health',
        'orphans',
        'search_edges',
        'propose_conflicts',
        'list_conflict_proposals',
        'suggest_links',
        'tasks',
        'patterns',
        'find_by_skill',
      ]),
    );
    // H1: Conflict ratification is CLI-only — never exposed on autonomous MCP surface
    expect(names).not.toContain('ratify_conflict');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'datacortex-mcp-'));
    const zettelDir = path.join(root, '0-personal', '3-knowledge', 'zettel');
    fs.mkdirSync(zettelDir, { recursive: true });
    fs.writeFileSync(
      path.join(zettelDir, 'alpha.md'),
      `---\ntitle: Alpha\nepistemic_tier: T1\n---\n# Alpha\nCore architecture note.\n`,
    );
    fs.writeFileSync(
      path.join(zettelDir, 'beta.md'),
      `---\ntitle: Beta\nepistemic_tier: T2\n---\n# Beta\nextends: [[Alpha]] — adds temporal edges\nconflicts_with: [[Gamma]] — incompatible lock model\n`,
    );
    fs.writeFileSync(
      path.join(zettelDir, 'gamma.md'),
      `---\ntitle: Gamma\n---\n# Gamma\nCompeting lock model.\n`,
    );

    const ctx = { storage: { basePath: root } };
    const byName = new Map(tools.map((t: { name: string; handler: Function }) => [t.name, t.handler]));

    const compiled = await byName.get('compile')!({ space: 'personal' }, ctx);
    expect(compiled.filesIndexed).toBe(3);
    expect(compiled.typedEdges).toBe(2);

    const stats = await byName.get('stats')!({ space: 'personal' }, ctx);
    expect(stats.total_nodes).toBe(3);
    expect(stats.typed_edges).toBe(2);

    const lineage = await byName.get('lineage')!({ target: 'Beta', space: 'personal' }, ctx);
    expect(lineage.count).toBe(1);
    expect(lineage.hops[0].edgeType).toBe('extends');
    expect(lineage.hops[0].targetTitle).toBe('Alpha');

    const conflicts = await byName.get('conflicts')!({ target: 'Beta', space: 'personal' }, ctx);
    expect(conflicts.count).toBe(1);
    expect(conflicts.conflicts[0].otherTitle).toBe('Gamma');
    expect(conflicts.conflicts[0].rationale).toContain('incompatible lock model');

    const backlinks = await byName.get('backlinks')!({ target: 'Alpha', space: 'personal' }, ctx);
    expect(backlinks.count).toBe(1);
    expect(backlinks.backlinks[0].sourceTitle).toBe('Beta');

    const health = await byName.get('health')!({ space: 'personal', limit: 10 }, ctx);
    expect(health.totalNodes).toBe(3);
    expect(health.unresolvedEdges).toBe(0);

    const proposals = await byName.get('list_conflict_proposals')!({ space: 'personal' }, ctx);
    expect(proposals.count).toBe(0);

    const suggested = await byName.get('suggest_links')!(
      {
        space: 'personal',
        title: 'Delta Lock Extension',
        content: 'Extends Alpha lock model for temporal edges.',
        limit: 5,
      },
      ctx,
    );
    expect(suggested.readOnly).toBe(true);
    expect(suggested.outbound.length).toBeGreaterThanOrEqual(1);

    // C3: MCP suggest_links rejects note_path outside spaceDir
    const outsidePath = path.join(root, 'outside.md');
    fs.writeFileSync(outsidePath, '# Outside\n');
    const blocked = await byName.get('suggest_links')!(
      { space: 'personal', note_path: outsidePath },
      ctx,
    );
    expect(blocked.error).toMatch(/space|outside/i);

    fs.rmSync(root, { recursive: true, force: true });
  });
});
