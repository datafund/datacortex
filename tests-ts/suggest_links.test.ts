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
});
