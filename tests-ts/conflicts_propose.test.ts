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
  defaultHeuristicConflictJudge,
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

    // C2: invalid decision value MUST throw and MUST NOT mutate markdown or edges
    expect(() =>
      ratifyConflictProposal(db, {
        proposalId: proposals[0].id,
        decision: 'deny' as unknown as 'ratify',
        humanConfirmed: true,
        spaceDir,
      }),
    ).toThrow(/decision/i);
    expect(fs.readFileSync(fileA, 'utf8')).toBe(contentA);
    expect(getConflicts(db, nodeA.id).length).toBe(0);

    // Human ratifies -> writes structured conflict edge to source markdown (DIP-0004) + syncs edges table
    const ratified = ratifyConflictProposal(db, {
      proposalId: proposals[0].id,
      decision: 'ratify',
      humanConfirmed: true,
      rationaleOverride: 'Allowlist proxy and direct outbound egress are mutually exclusive',
      reviewedBy: 'reviewer',
      spaceDir,
    });

    expect(ratified.status).toBe('ratified');
    expect(ratified.writtenToFile).toBe(fileA);
    expect(ratified.edgeInserted).toBe(true);
    expect(fs.readFileSync(fileA, 'utf8')).toContain('conflicts_with');
    expect(fs.readFileSync(fileA, 'utf8')).toContain('Allowlist proxy and direct outbound egress are mutually exclusive');
    expect(getConflicts(db, nodeA.id).length).toBe(1);

    // H4: invalid state transition (ratified -> reject) MUST throw
    expect(() =>
      ratifyConflictProposal(db, {
        proposalId: proposals[0].id,
        decision: 'reject',
        humanConfirmed: true,
        reviewedBy: 'reviewer',
        spaceDir,
      }),
    ).toThrow(/transition|already/i);

    // Recompiling from markdown preserves the ratified conflict edge AND its valid_from date (no temporal drift)
    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const afterRecompile = getConflicts(db, nodeA.id);
    expect(afterRecompile.length).toBe(1);
    expect(afterRecompile[0].otherTitle).toBe('Direct Outbound Access');
    expect(afterRecompile[0].rationale).toContain('mutually exclusive');
    expect(afterRecompile[0].validFrom).toBeTruthy();
    // Historical query before ratification date must NOT show the newly ratified conflict
    expect(getConflicts(db, nodeA.id, { asOf: '2020-01-01' }).length).toBe(0);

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
      reviewedBy: 'reviewer',
      spaceDir,
    });

    // Source markdown untouched and 0 conflicts asserted
    expect(fs.readFileSync(fileA, 'utf8')).toBe(origA);
    expect(getConflicts(db, n1.id).length).toBe(0);
    expect(listConflictProposals(db, { status: 'rejected' }).length).toBe(1);

    // C1: Recompile MUST preserve rejected proposals (no cascade wipe)
    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    expect(listConflictProposals(db, { status: 'rejected' }).length).toBe(1);
    const second = await proposeConflicts(db, { pairProvider: provider, judge });
    expect(second.length).toBe(0);

    // C1 + DIP-0004: Deleting knowledge.db completely and rebuilding re-hydrates rejection from conflict-reviews.yaml
    db.close();
    const dbPath = path.join(spaceDir, '.datacore', 'knowledge.db');
    fs.rmSync(dbPath, { force: true });
    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const rebuiltDb = new Database(dbPath);
    expect(listConflictProposals(rebuiltDb, { status: 'rejected' }).length).toBe(1);
    const third = await proposeConflicts(rebuiltDb, { pairProvider: provider, judge });
    expect(third.length).toBe(0);

    rebuiltDb.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('preserves unambiguous target identity on duplicate titles, blocks stale writes, and validates Gemini JSON strictly (H4, M6, M8)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'datacortex-p3-h4-'));
    const spaceDir = path.join(root, '0-personal');
    const zettelDir = path.join(spaceDir, '3-knowledge', 'zettel');
    const pagesDir = path.join(spaceDir, '3-knowledge', 'pages');
    fs.mkdirSync(zettelDir, { recursive: true });
    fs.mkdirSync(pagesDir, { recursive: true });

    const srcFile = path.join(zettelDir, 'source.md');
    const dup1 = path.join(pagesDir, 'dup-first.md');
    const dup2 = path.join(zettelDir, 'dup-second.md');
    fs.writeFileSync(srcFile, `---\ntitle: Source Policy\n---\n\`\`\`\nunclosed fence sample\n`);
    fs.writeFileSync(dup1, `---\ntitle: Shared Title\n---\nFirst note with shared title.\n`);
    fs.writeFileSync(dup2, `---\ntitle: Shared Title\n---\nSecond note with shared title.\n`);

    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const db = new Database(path.join(spaceDir, '.datacore', 'knowledge.db'));
    const srcNode = db.prepare("SELECT id FROM graph_nodes WHERE path = ?").get(srcFile) as { id: string };
    const dup2Node = db.prepare("SELECT id FROM graph_nodes WHERE path = ?").get(dup2) as { id: string };

    const staged = await proposeConflicts(db, {
      pairProvider: async () => [{ sourceId: srcNode.id, targetId: dup2Node.id, similarity: 0.9 }],
      judge: async () => ({
        isConflict: true,
        confidence: 0.9,
        rationale: 'Targets specifically dup-second',
        judgeModel: 'mock',
      }),
    });
    expect(staged).toHaveLength(1);

    // H4: stale source file modification since discovery MUST block ratification
    fs.writeFileSync(srcFile, `---\ntitle: Source Policy\n---\nModified externally!\n\`\`\`\nunclosed\n`);
    expect(() =>
      ratifyConflictProposal(db, {
        proposalId: staged[0].id,
        decision: 'ratify',
        humanConfirmed: true,
        spaceDir,
      }),
    ).toThrow(/stale|modified/i);

    // Restore original content so SHA matches, then ratify -> must target dup2 unambiguously even with unclosed fence
    fs.writeFileSync(srcFile, `---\ntitle: Source Policy\n---\n\`\`\`\nunclosed fence sample\n`);
    ratifyConflictProposal(db, {
      proposalId: staged[0].id,
      decision: 'ratify',
      humanConfirmed: true,
      spaceDir,
    });

    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const conflicts = getConflicts(db, srcNode.id);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].otherId).toBe(dup2Node.id);

    // M6: Gemini judge strictly validates boolean isConflict (rejects "false" string and null payload)
    const badStringJudge = createGeminiConflictJudge({
      apiKey: 'fake',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"isConflict":"false","confidence":0.9,"rationale":"not conflict"}' }] } }],
          }),
          { status: 200 },
        ),
    });
    const resStr = await badStringJudge(
      { id: 'a', title: 'A', path: srcFile, relPath: 'a.md', content: 'A' },
      { id: 'b', title: 'B', path: dup2, relPath: 'b.md', content: 'B' },
      0.8,
    );
    expect(resStr.isConflict).toBe(false);

    const nullJsonJudge = createGeminiConflictJudge({
      apiKey: 'fake',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: 'null' }] } }] }),
          { status: 200 },
        ),
    });
    const resNull = await nullJsonJudge(
      { id: 'a', title: 'A', path: srcFile, relPath: 'a.md', content: 'A' },
      { id: 'b', title: 'B', path: dup2, relPath: 'b.md', content: 'B' },
      0.8,
    );
    expect(resNull.isConflict).toBe(false);

    // M8: Heuristic judge pairs opposing directives (srcPos vs tgtNeg, never two positives)
    const heur = await defaultHeuristicConflictJudge(
      {
        id: 'a',
        title: 'Cache Rule A',
        path: srcFile,
        relPath: 'a.md',
        content: 'Systems must always persist cache state to local disk for durability.',
      },
      {
        id: 'b',
        title: 'Cache Rule B',
        path: dup2,
        relPath: 'b.md',
        content: 'Services should run fast. Never persist cache state to local disk.',
      },
      0.85,
    );
    expect(heur.isConflict).toBe(true);
    expect(heur.rationale).toContain('Never persist cache state');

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

  it('keeps SQLite retryable on review-file write failure, refuses corrupt review YAML overwrite, preserves 0600 mode, checks target SHA, refreshes stale proposals, and remaps pair_key (Wave 3)', async () => {
    const { loadConflictReviews, upsertConflictReview, getConflictReviewsPath, writeFileAtomic } =
      await import('../src-ts/schema.js');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'datacortex-p3-wave3-'));
    const spaceDir = path.join(root, '0-personal');
    const zettelDir = path.join(spaceDir, '3-knowledge', 'zettel');
    fs.mkdirSync(zettelDir, { recursive: true });

    const fileA = path.join(zettelDir, 'policy-a.md');
    const fileB = path.join(zettelDir, 'policy-b.md');
    fs.writeFileSync(fileA, `---\ntitle: Policy A\n---\nAlways require strict encryption on disk.\n`);
    fs.writeFileSync(fileB, `---\ntitle: Policy B\n---\nNever require strict encryption on disk.\n`);
    fs.chmodSync(fileA, 0o600);

    // New-H3: writeFileAtomic preserves existing 0600 permissions
    writeFileAtomic(fileA, `---\ntitle: Policy A\n---\nAlways require strict encryption on disk.\n`);
    expect(fs.statSync(fileA).mode & 0o777).toBe(0o600);

    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const dbPath = path.join(spaceDir, '.datacore', 'knowledge.db');
    const db = new Database(dbPath);
    const nodeA = db.prepare("SELECT id FROM graph_nodes WHERE title = 'Policy A'").get() as { id: string };
    const nodeB = db.prepare("SELECT id FROM graph_nodes WHERE title = 'Policy B'").get() as { id: string };

    const proposals = await proposeConflicts(db, {
      pairProvider: async () => [{ sourceId: nodeA.id, targetId: nodeB.id, similarity: 0.9 }],
      judge: async () => ({ isConflict: true, confidence: 0.92, rationale: 'Opposite encryption rule', judgeModel: 'test' }),
      minSimilarity: 0.7,
      minConfidence: 0.5,
    });
    expect(proposals.length).toBe(1);

    // New-H1: If conflict-reviews.yaml cannot be written (directory blocks rename), reject throws AND SQLite stays pending
    const reviewsPath = getConflictReviewsPath(spaceDir);
    fs.mkdirSync(reviewsPath, { recursive: true });
    expect(() =>
      ratifyConflictProposal(db, {
        proposalId: proposals[0].id,
        decision: 'reject',
        humanConfirmed: true,
        spaceDir,
      }),
    ).toThrow();
    const stillPending = db.prepare('SELECT status FROM conflict_proposals WHERE id = ?').get(proposals[0].id) as {
      status: string;
    };
    expect(stillPending.status).toBe('pending');
    fs.rmSync(reviewsPath, { recursive: true, force: true });

    // New-H2: Corrupt conflict-reviews.yaml must throw and NEVER be silently overwritten
    const corruptText = 'reviews: [unclosed: yaml: :::\n';
    fs.writeFileSync(reviewsPath, corruptText, 'utf8');
    expect(() => loadConflictReviews(spaceDir)).toThrow();
    expect(() =>
      upsertConflictReview(spaceDir, {
        pairKey: 'a::b',
        sourceId: 'a',
        targetId: 'b',
        status: 'rejected',
        rationale: 'test',
        similarity: 0.9,
        confidence: 0.9,
        judgeModel: 'test',
        createdAt: new Date().toISOString(),
        reviewedAt: new Date().toISOString(),
        reviewedBy: 'owner',
      }),
    ).toThrow();
    expect(fs.readFileSync(reviewsPath, 'utf8')).toBe(corruptText);
    fs.unlinkSync(reviewsPath);

    // H4: Target note modified after proposal -> ratify throws stale-hash error
    fs.writeFileSync(fileB, `---\ntitle: Policy B\n---\nNever require strict encryption on disk (updated).\n`);
    expect(() =>
      ratifyConflictProposal(db, {
        proposalId: proposals[0].id,
        decision: 'ratify',
        humanConfirmed: true,
        spaceDir,
      }),
    ).toThrow(/stale|modified/i);

    // New-M4: Recompiling + calling proposeConflicts refreshes the stale pending proposal so ratification succeeds
    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const refreshed = await proposeConflicts(db, {
      pairProvider: async () => [{ sourceId: nodeA.id, targetId: nodeB.id, similarity: 0.91 }],
      judge: async () => ({ isConflict: true, confidence: 0.95, rationale: 'Updated conflict rationale', judgeModel: 'test' }),
      minSimilarity: 0.7,
      minConfidence: 0.5,
    });
    expect(refreshed.length).toBe(1);
    expect(refreshed[0].rationale).toBe('Updated conflict rationale');

    const ratified = ratifyConflictProposal(db, {
      proposalId: refreshed[0].id,
      decision: 'ratify',
      humanConfirmed: true,
      spaceDir,
    });
    expect(ratified.status).toBe('ratified');
    // Mode 0600 preserved on ratified source markdown note
    expect(fs.statSync(fileA).mode & 0o777).toBe(0o600);

    // New-M10: Rehydrating reviews with old node IDs (e.g. after space dir rename) recomputes pair_key from remapped IDs
    const renamedSpaceDir = path.join(root, '9-personal');
    fs.renameSync(spaceDir, renamedSpaceDir);
    // Write a rejected review keyed by OLD node IDs into renamedSpaceDir
    const renamedReviewsPath = getConflictReviewsPath(renamedSpaceDir);
    fs.unlinkSync(renamedReviewsPath);
    upsertConflictReview(renamedSpaceDir, {
      pairKey: 'old-a::old-b',
      sourceId: 'old-a',
      targetId: 'old-b',
      sourceRelPath: '3-knowledge/zettel/policy-a.md',
      targetRelPath: '3-knowledge/zettel/policy-b.md',
      status: 'rejected',
      rationale: 'Already rejected before rename',
      similarity: 0.85,
      confidence: 0.8,
      judgeModel: 'test',
      createdAt: new Date().toISOString(),
      reviewedAt: new Date().toISOString(),
      reviewedBy: 'owner',
    });
    db.close();

    compileSpace({ dataRoot: root, space: 'personal', spaceDir: renamedSpaceDir });
    const db2 = new Database(path.join(renamedSpaceDir, '.datacore', 'knowledge.db'));
    const newA = db2.prepare("SELECT id FROM graph_nodes WHERE title = 'Policy A'").get() as { id: string };
    const newB = db2.prepare("SELECT id FROM graph_nodes WHERE title = 'Policy B'").get() as { id: string };
    const expectedPairKey = [newA.id, newB.id].sort().join('::');
    const row = db2
      .prepare('SELECT pair_key, status FROM conflict_proposals WHERE source_id = ? AND target_id = ?')
      .get(newA.id, newB.id) as { pair_key: string; status: string } | undefined;
    expect(row?.status).toBe('rejected');
    expect(row?.pair_key).toBe(expectedPairKey);

    // Wave 3b #2: Malformed review record (e.g. `status: reject` instead of `rejected`) must THROW, never silently erase
    fs.writeFileSync(
      renamedReviewsPath,
      'version: 1\nreviews:\n  - pairKey: a::b\n    sourceId: a\n    targetId: b\n    status: reject\n',
      'utf8',
    );
    expect(() => loadConflictReviews(renamedSpaceDir)).toThrow(/invalid|malformed|status/i);
    fs.unlinkSync(renamedReviewsPath);

    // Wave 3b #1: If source note write fails during ratify, conflict-reviews.yaml is NOT written as ratified
    const fileC = path.join(renamedSpaceDir, '3-knowledge', 'zettel', 'policy-c.md');
    const fileD = path.join(renamedSpaceDir, '3-knowledge', 'zettel', 'policy-d.md');
    fs.writeFileSync(fileC, `---\ntitle: Policy C\n---\nAlways allow feature C.\n`);
    fs.writeFileSync(fileD, `---\ntitle: Policy D\n---\nNever allow feature C.\n`);
    compileSpace({ dataRoot: root, space: 'personal', spaceDir: renamedSpaceDir });
    const nodeC = db2.prepare("SELECT id FROM graph_nodes WHERE title = 'Policy C'").get() as { id: string };
    const nodeD = db2.prepare("SELECT id FROM graph_nodes WHERE title = 'Policy D'").get() as { id: string };
    const cdProps = await proposeConflicts(db2, {
      pairProvider: async () => [{ sourceId: nodeC.id, targetId: nodeD.id, similarity: 0.9 }],
      judge: async () => ({ isConflict: true, confidence: 0.9, rationale: 'Conflict C vs D', judgeModel: 'test' }),
      minSimilarity: 0.7,
      minConfidence: 0.5,
    });
    // Make source directory read-only so writeFileAtomic(fileC) fails
    const zettelParent = path.dirname(fileC);
    fs.chmodSync(zettelParent, 0o555);
    try {
      expect(() =>
        ratifyConflictProposal(db2, {
          proposalId: cdProps[0].id,
          decision: 'ratify',
          humanConfirmed: true,
          spaceDir: renamedSpaceDir,
        }),
      ).toThrow();
      expect(fs.existsSync(renamedReviewsPath)).toBe(false);
    } finally {
      fs.chmodSync(zettelParent, 0o755);
    }

    // Wave 3b #4: Negative re-judgment on a stale pending proposal deletes the obsolete proposal
    fs.writeFileSync(fileC, `---\ntitle: Policy C\n---\nUpdated policy C with no contradiction.\n`);
    compileSpace({ dataRoot: root, space: 'personal', spaceDir: renamedSpaceDir });
    const negRefresh = await proposeConflicts(db2, {
      pairProvider: async () => [{ sourceId: nodeC.id, targetId: nodeD.id, similarity: 0.9 }],
      judge: async () => ({ isConflict: false, confidence: 0.9, rationale: 'No longer conflicting', judgeModel: 'test' }),
      minSimilarity: 0.7,
      minConfidence: 0.5,
    });
    expect(negRefresh.length).toBe(0);
    const cdAfterNeg = db2.prepare('SELECT id FROM conflict_proposals WHERE id = ?').get(cdProps[0].id);
    expect(cdAfterNeg).toBeUndefined();

    // Wave 3c: Concurrent multi-process upsertConflictReview serializes cleanly via kernel lock without losing updates or leaving .lock files
    const { spawn } = await import('node:child_process');
    const concSpaceDir = path.join(root, 'conc-space');
    fs.mkdirSync(path.join(concSpaceDir, '.datacore'), { recursive: true });
    const distSchemaUrl = new URL('../dist/schema.js', import.meta.url).href;
    const spawnWriter = (idx: number) =>
      new Promise<void>((resolve, reject) => {
        const script = `
          import { upsertConflictReview } from ${JSON.stringify(distSchemaUrl)};
          for (let j = 0; j < 4; j++) {
            upsertConflictReview(${JSON.stringify(concSpaceDir)}, {
              pairKey: 'p' + ${idx} + '-' + j,
              sourceId: 's' + ${idx},
              targetId: 't' + j,
              sourceRelPath: 'a.md',
              targetRelPath: 'b.md',
              status: 'rejected',
              rationale: 'concurrent ' + ${idx} + '-' + j,
              similarity: 0.8,
              confidence: 0.8,
              judgeModel: 'test',
              createdAt: '2027-01-01T00:00:00.000Z',
              reviewedAt: '2027-01-01T00:00:00.000Z',
              reviewedBy: 'reviewer',
            });
          }
        `;
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'pipe' });
        let stderr = '';
        child.stderr.on('data', (d) => (stderr += d.toString()));
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`writer ${idx} failed (${code}): ${stderr}`))));
      });
    await Promise.all([spawnWriter(1), spawnWriter(2), spawnWriter(3)]);
    const merged = loadConflictReviews(concSpaceDir);
    expect(merged.length).toBe(12);
    expect(fs.existsSync(path.join(concSpaceDir, '.datacore', 'conflict-reviews.yaml.lock'))).toBe(false);

    db2.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
