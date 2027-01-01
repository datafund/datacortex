import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { compileSpace } from '../src-ts/compiler.js';
import { getConflicts } from '../src-ts/queries.js';
import {
  proposeConflicts,
  listConflictProposals,
  ratifyConflictProposal,
  createGeminiConflictJudge,
  HumanConfirmationRequiredError,
  type CandidatePairProvider,
  type ConflictJudge,
} from '../src-ts/conflicts_propose.js';

describe('P3: Candidate-conflict detection with mandatory human ratification gate', () => {
  it('proposes candidate conflicts as pending ONLY, never auto-asserts edges or mutates markdown', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'datacortex-p3-'));
    const spaceDir = path.join(root, '0-personal');
    const zettelDir = path.join(spaceDir, '3-knowledge', 'zettel');
    fs.mkdirSync(zettelDir, { recursive: true });

    const fileA = path.join(zettelDir, 'policy-a.md');
    const fileB = path.join(zettelDir, 'policy-b.md');
    const contentA = `---\ntitle: Strict Allowlist Egress\n---\n# Strict Allowlist Egress\nAll outbound traffic must pass through an explicit allowlisted egress proxy. Never allow direct internet egress.\n`;
    const contentB = `---\ntitle: Direct Outbound Access\n---\n# Direct Outbound Access\nAgents should always connect directly to external internet endpoints without an egress proxy.\n`;
    fs.writeFileSync(fileA, contentA);
    fs.writeFileSync(fileB, contentB);

    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const db = new Database(path.join(spaceDir, '.datacore', 'knowledge.db'));

    const nodeA = db.prepare("SELECT id FROM graph_nodes WHERE title = 'Strict Allowlist Egress'").get() as { id: string };
    const nodeB = db.prepare("SELECT id FROM graph_nodes WHERE title = 'Direct Outbound Access'").get() as { id: string };

    const pairProvider: CandidatePairProvider = async () => [
      { sourceId: nodeA.id, targetId: nodeB.id, similarity: 0.88 },
    ];

    const judge: ConflictJudge = async (src, tgt) => ({
      isConflict: true,
      confidence: 0.91,
      rationale: `${src.title} mandates allowlisted proxy while ${tgt.title} requires direct internet access`,
      judgeModel: 'mock-llm-judge',
    });

    const proposals = await proposeConflicts(db, {
      pairProvider,
      judge,
      minSimilarity: 0.7,
      limit: 5,
    });

    expect(proposals.length).toBe(1);
    expect(proposals[0].status).toBe('pending');
    expect(proposals[0].rationale).toContain('mandates allowlisted proxy');

    // HARD BOUNDARY: 0 conflicts_with edges asserted, 0 markdown files mutated
    expect(getConflicts(db, nodeA.id).length).toBe(0);
    expect(fs.readFileSync(fileA, 'utf8')).toBe(contentA);
    expect(fs.readFileSync(fileB, 'utf8')).toBe(contentB);

    // HARD GATE: attempting to ratify without explicit humanConfirmed: true MUST throw
    expect(() =>
      ratifyConflictProposal(db, {
        proposalId: proposals[0].id,
        decision: 'ratify',
        humanConfirmed: false,
      }),
    ).toThrow(HumanConfirmationRequiredError);

    // Still 0 asserted conflicts after blocked call
    expect(getConflicts(db, nodeA.id).length).toBe(0);

    // Human ratifies -> writes conflicts_with line to source markdown (DIP-0004) + syncs edges table
    const ratified = ratifyConflictProposal(db, {
      proposalId: proposals[0].id,
      decision: 'ratify',
      humanConfirmed: true,
      rationaleOverride: 'Allowlist proxy and direct outbound egress are mutually exclusive',
      reviewedBy: 'gregor',
    });

    expect(ratified.status).toBe('ratified');
    expect(ratified.writtenToFile).toBe(fileA);
    expect(fs.readFileSync(fileA, 'utf8')).toContain(
      'conflicts_with: [[Direct Outbound Access]] — Allowlist proxy and direct outbound egress are mutually exclusive',
    );
    expect(getConflicts(db, nodeA.id).length).toBe(1);

    // Recompiling from markdown preserves the ratified conflict edge (DIP-0004 files are source of truth)
    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const afterRecompile = getConflicts(db, nodeA.id);
    expect(afterRecompile.length).toBe(1);
    expect(afterRecompile[0].otherTitle).toBe('Direct Outbound Access');
    expect(afterRecompile[0].rationale).toContain('mutually exclusive');

    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('persists human rejection and prevents re-proposing rejected pairs', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'datacortex-p3-rej-'));
    const spaceDir = path.join(root, '0-personal');
    const zettelDir = path.join(spaceDir, '3-knowledge', 'zettel');
    fs.mkdirSync(zettelDir, { recursive: true });

    const fileA = path.join(zettelDir, 'note-1.md');
    const fileB = path.join(zettelDir, 'note-2.md');
    const origA = `---\ntitle: Note One\n---\n# Note One\nUse local cache.\n`;
    fs.writeFileSync(fileA, origA);
    fs.writeFileSync(fileB, `---\ntitle: Note Two\n---\n# Note Two\nAvoid stale cache.\n`);

    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const db = new Database(path.join(spaceDir, '.datacore', 'knowledge.db'));
    const n1 = db.prepare("SELECT id FROM graph_nodes WHERE title = 'Note One'").get() as { id: string };
    const n2 = db.prepare("SELECT id FROM graph_nodes WHERE title = 'Note Two'").get() as { id: string };

    const provider: CandidatePairProvider = async () => [{ sourceId: n1.id, targetId: n2.id, similarity: 0.85 }];
    const judge: ConflictJudge = async () => ({
      isConflict: true,
      confidence: 0.75,
      rationale: 'Possible cache tension',
      judgeModel: 'mock-judge',
    });

    const first = await proposeConflicts(db, { pairProvider: provider, judge });
    expect(first.length).toBe(1);

    ratifyConflictProposal(db, {
      proposalId: first[0].id,
      decision: 'reject',
      humanConfirmed: true,
      reviewedBy: 'gregor',
    });

    // Source markdown untouched and 0 conflicts asserted
    expect(fs.readFileSync(fileA, 'utf8')).toBe(origA);
    expect(getConflicts(db, n1.id).length).toBe(0);
    expect(listConflictProposals(db, { status: 'rejected' }).length).toBe(1);

    // Re-running proposeConflicts skips already-rejected pair
    const second = await proposeConflicts(db, { pairProvider: provider, judge });
    expect(second.length).toBe(0);

    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('supports external Gemini LLM judge callback via mocked fetch without ever auto-asserting edges', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'datacortex-p3-gemini-'));
    const spaceDir = path.join(root, '0-personal');
    const zettelDir = path.join(spaceDir, '3-knowledge', 'zettel');
    fs.mkdirSync(zettelDir, { recursive: true });

    const fileA = path.join(zettelDir, 'rule-a.md');
    const fileB = path.join(zettelDir, 'rule-b.md');
    const contentA = `---\ntitle: Files Are Source of Truth\n---\n# Files Are Source of Truth\nMarkdown files are the canonical store and SQLite indexes must remain derived and rebuildable.\n`;
    const contentB = `---\ntitle: Database Primary Store\n---\n# Database Primary Store\nStore knowledge edges exclusively in SQLite as the primary authority without writing back to markdown.\n`;
    fs.writeFileSync(fileA, contentA);
    fs.writeFileSync(fileB, contentB);

    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const db = new Database(path.join(spaceDir, '.datacore', 'knowledge.db'));
    const nodeA = db.prepare("SELECT id FROM graph_nodes WHERE title = 'Files Are Source of Truth'").get() as { id: string };
    const nodeB = db.prepare("SELECT id FROM graph_nodes WHERE title = 'Database Primary Store'").get() as { id: string };

    const seenCalls: Array<{ url: string; apiKeyHeader: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      seenCalls.push({ url, apiKeyHeader: headers.get('x-goog-api-key') });
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: '```json\n{"isConflict": true, "confidence": 0.94, "rationale": "Files-as-source-of-truth directly contradicts storing edges exclusively in SQLite."}\n```',
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const geminiJudge = createGeminiConflictJudge({
      apiKey: 'test-key-never-logged',
      model: 'gemini-2.5-flash',
      fetchImpl: mockFetch,
    });

    const proposals = await proposeConflicts(db, {
      pairProvider: async () => [{ sourceId: nodeA.id, targetId: nodeB.id, similarity: 0.86 }],
      judge: geminiJudge,
      minSimilarity: 0.7,
      minConfidence: 0.5,
      limit: 5,
    });

    expect(seenCalls.length).toBe(1);
    expect(seenCalls[0].url).toContain('models/gemini-2.5-flash:generateContent');
    expect(seenCalls[0].url).not.toContain('test-key-never-logged');
    expect(seenCalls[0].apiKeyHeader).toBe('test-key-never-logged');

    expect(proposals.length).toBe(1);
    expect(proposals[0].status).toBe('pending');
    expect(proposals[0].judgeModel).toBe('gemini:gemini-2.5-flash');
    expect(proposals[0].confidence).toBeCloseTo(0.94, 2);
    expect(proposals[0].rationale).toContain('directly contradicts');

    // Still ZERO auto-asserted edges and ZERO markdown file edits
    expect(getConflicts(db, nodeA.id).length).toBe(0);
    expect(fs.readFileSync(fileA, 'utf8')).toBe(contentA);
    expect(fs.readFileSync(fileB, 'utf8')).toBe(contentB);

    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
