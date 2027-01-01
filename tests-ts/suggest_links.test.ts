import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { compileSpace } from '../src-ts/compiler.js';
import { suggestLinks } from '../src-ts/suggest_links.js';

describe('#625 Link-on-capture suggestion helper (read-only proposals)', () => {
  it('suggests >=1 outbound related note with draft edge type/rationale and >=1 inbound MOC/hub entry point without mutating files', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'datacortex-suggest-'));
    const spaceDir = path.join(root, '0-personal');
    const zettelDir = path.join(spaceDir, '3-knowledge', 'zettel');
    fs.mkdirSync(zettelDir, { recursive: true });

    const mocPath = path.join(spaceDir, '3-knowledge', '_index.md');
    const mocContent = `---\ntitle: Security & Infrastructure Index\ntype: moc\ntags: [security, infrastructure, egress]\n---\n# Security & Infrastructure Index\n- [[Egress Proxy Architecture]]\n- [[Tailscale Overlay]]\n`;
    fs.writeFileSync(mocPath, mocContent);

    fs.writeFileSync(
      path.join(zettelDir, 'Egress Proxy Architecture.md'),
      `---\ntitle: Egress Proxy Architecture\ntags: [security, egress]\n---\n# Egress Proxy Architecture\nAllowlisted squid egress proxy for container network isolation.\n`,
    );
    fs.writeFileSync(
      path.join(zettelDir, 'Tailscale Overlay.md'),
      `---\ntitle: Tailscale Overlay\ntags: [infrastructure, network]\n---\n# Tailscale Overlay\nPrivate mesh overlay connecting nodes.\n`,
    );

    const newNotePath = path.join(zettelDir, 'DNS Filtering Rules.md');
    const newNoteContent = `---\ntitle: DNS Filtering Rules\ntags: [security, egress]\n---\n# DNS Filtering Rules\nExtends egress proxy isolation by filtering outbound DNS queries to allowlisted domains only.\n`;
    fs.writeFileSync(newNotePath, newNoteContent);

    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const db = new Database(path.join(spaceDir, '.datacore', 'knowledge.db'), { readonly: true });

    const suggestions = await suggestLinks({
      db,
      spaceDir,
      notePath: newNotePath,
      limit: 5,
    });

    expect(suggestions.noteTitle).toBe('DNS Filtering Rules');
    expect(suggestions.outbound.length).toBeGreaterThanOrEqual(1);
    expect(suggestions.outbound[0].targetTitle).toBe('Egress Proxy Architecture');
    expect(suggestions.outbound[0].suggestedType).toBeTruthy();
    expect(suggestions.outbound[0].snippet).toContain('[[Egress Proxy Architecture]]');

    expect(suggestions.inbound.length).toBeGreaterThanOrEqual(1);
    expect(suggestions.inbound[0].hubTitle).toBe('Security & Infrastructure Index');
    expect(suggestions.inbound[0].snippet).toContain('[[DNS Filtering Rules]]');

    // Strictly read-only: neither the new note nor the MOC was modified
    expect(fs.readFileSync(newNotePath, 'utf8')).toBe(newNoteContent);
    expect(fs.readFileSync(mocPath, 'utf8')).toBe(mocContent);

    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('enforces spaceDir containment (rejecting traversal, symlinks, non-md) and allows high-degree content notes as outbound targets (C3, H5, M8)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'datacortex-suggest-sec-'));
    const spaceDir = path.join(root, '0-personal');
    const outsideDir = path.join(root, 'outside');
    const zettelDir = path.join(spaceDir, '3-knowledge', 'zettel');
    fs.mkdirSync(zettelDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const outsideSecret = path.join(outsideDir, 'secret.md');
    fs.writeFileSync(outsideSecret, `---\ntitle: Secret Outside\n---\nPrivate.\n`);
    const symlinkEscape = path.join(zettelDir, 'escape.md');
    fs.symlinkSync(outsideSecret, symlinkEscape);
    const nonMdFile = path.join(zettelDir, 'data.txt');
    fs.writeFileSync(nonMdFile, 'plain text');

    // Create a well-connected content note (outDegree >= 5, NOT an MOC/index)
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(path.join(zettelDir, `leaf-${i}.md`), `---\ntitle: Leaf ${i}\n---\nLeaf.\n`);
    }
    fs.writeFileSync(
      path.join(zettelDir, 'core-egress.md'),
      `---\ntitle: Core Egress Design\ntags: [security, egress]\n---\nLinks [[Leaf 1]] [[Leaf 2]] [[Leaf 3]] [[Leaf 4]] [[Leaf 5]].\n`,
    );

    compileSpace({ dataRoot: root, space: 'personal', spaceDir });
    const db = new Database(path.join(spaceDir, '.datacore', 'knowledge.db'), { readonly: true });

    // C3: absolute outside path, traversal, symlink escape, non-md, and in-space symlink to non-md all rejected
    const inSpaceNonMdSymlink = path.join(zettelDir, 'alias.md');
    fs.symlinkSync(nonMdFile, inSpaceNonMdSymlink);
    await expect(suggestLinks({ db, spaceDir, notePath: outsideSecret })).rejects.toThrow(/space|outside/i);
    await expect(suggestLinks({ db, spaceDir, notePath: path.join(zettelDir, '../../../outside/secret.md') })).rejects.toThrow(/space|outside/i);
    await expect(suggestLinks({ db, spaceDir, notePath: symlinkEscape })).rejects.toThrow(/space|outside/i);
    await expect(suggestLinks({ db, spaceDir, notePath: nonMdFile })).rejects.toThrow(/\.md|markdown/i);
    await expect(suggestLinks({ db, spaceDir, notePath: inSpaceNonMdSymlink })).rejects.toThrow(/\.md|markdown/i);

    // M8: well-connected content note (outDegree >= 5) is STILL suggested as an outbound target
    const res = await suggestLinks({
      db,
      spaceDir,
      title: 'New Egress Policy',
      content: 'Extends Core Egress Design with security rules.',
    });
    expect(res.outbound.map((o) => o.targetTitle)).toContain('Core Egress Design');

    db.close();

    // H5: uncompiled DB throws clear message instead of raw SQLite no such table
    const emptyDb = new Database(':memory:');
    await expect(
      suggestLinks({ db: emptyDb, spaceDir, title: 'T', content: 'C' }),
    ).rejects.toThrow(/compile/i);
    emptyDb.close();

    fs.rmSync(root, { recursive: true, force: true });
  });
});
