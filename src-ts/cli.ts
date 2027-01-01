#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  discoverSpaces,
  ensureGraphSchema,
  hasGraphNodesTable,
  VALID_EDGE_TYPE_SET,
  type EdgeType,
} from './schema.js';
import { compileSpace } from './compiler.js';
import { getBacklinks, getConflicts, getLineage, getLinkHealth } from './queries.js';
import { hybridSearch, indexSpaceWithQmd } from './qmd.js';
import {
  compileEdgeEmbeddings,
  createLocalGgufEmbedder,
  searchEdgesSemantic,
} from './edge_embeddings.js';
import {
  createGeminiConflictJudge,
  listConflictProposals,
  proposeConflicts,
  ratifyConflictProposal,
} from './conflicts_propose.js';
import { suggestLinks } from './suggest_links.js';

const READONLY_COMMANDS = new Set([
  'health',
  'conflicts-list',
  'search-edges',
  'suggest-links',
  'lineage',
  'conflicts',
  'backlinks',
  'search',
]);

const WRITE_COMMANDS = new Set([
  'embed-edges',
  'conflicts-propose',
  'conflicts-ratify',
]);

const ALL_COMMANDS = new Set(['compile', 'qmd-index', ...READONLY_COMMANDS, ...WRITE_COMMANDS]);

function getDataRoot(): string {
  return process.env.DATACORE_ROOT ?? path.join(os.homedir(), 'Data');
}

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  if (val === undefined || val.startsWith('--')) {
    console.error(`Flag '${flag}' requires a value.`);
    process.exit(1);
  }
  return val;
}

function parsePositiveInt(raw: string | undefined, fallback: number, flagName: string): number {
  if (raw === undefined) return fallback;
  const val = Number(raw);
  if (!Number.isInteger(val) || val < 1) {
    console.error(`Invalid ${flagName} value '${raw}': expected a positive integer.`);
    process.exit(1);
  }
  return val;
}

function parseUnitFloat(raw: string | undefined, fallback: number, flagName: string): number {
  if (raw === undefined) return fallback;
  const val = Number(raw);
  if (!Number.isFinite(val) || val < 0 || val > 1) {
    console.error(`Invalid ${flagName} value '${raw}': expected a number between 0 and 1.`);
    process.exit(1);
  }
  return val;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(
      [
        'Usage: datacortex-graph <command> [arg] [options]',
        'Commands:',
        '  compile                        Compile markdown files into derived SQLite edges + graph.json',
        '  qmd-index [--embed]            Index space markdown into per-space QMD SQLite store',
        '  search <query>                 Hybrid search (QMD recall + 1-hop typed-neighbor expansion + conflicts)',
        '  lineage <node>                 Deterministic extends/implements/supersedes/requires chains',
        '  conflicts <node>               Active conflicts_with edges (honoring temporal bounds)',
        '  backlinks <node>               Inbound links with edge type and rationale',
        '  health                         Link-health report (orphans, unresolved + repair suggestions)',
        '  embed-edges [--typed-only]     P2: Compute derived edge-context embeddings (local GGUF)',
        '  search-edges <query>           P2: Semantic relation search over embedded edges',
        '  conflicts-propose              P3: Stage pending candidate conflicts (never auto-asserts)',
        '  conflicts-list [--status X]    P3: List conflict proposals (pending|ratified|rejected|all)',
        '  conflicts-ratify <id>          P3: CLI-only human gate (requires --human-confirmed)',
        '  suggest-links <notePath>       #625: Read-only outbound + inbound MOC link suggestions',
        'Options: --space <key> --as-of YYYY-MM-DD --limit N --mode hybrid|lex|vector --no-expand --max-passes N',
      ].join('\n'),
    );
    return;
  }

  // M2: Validate command BEFORE opening or creating any SQLite database
  if (!ALL_COMMANDS.has(cmd)) {
    console.error(`Unknown command '${cmd}'. Run with --help for usage.`);
    process.exit(1);
  }

  const space = getArg(args, '--space') ?? 'personal';
  const asOf = getArg(args, '--as-of');
  const limit = parsePositiveInt(getArg(args, '--limit'), 10, '--limit');
  const dataRoot = getDataRoot();
  const spaces = discoverSpaces(dataRoot);
  const spaceInfo = spaces[space];

  if (!spaceInfo) {
    console.error(`Unknown space '${space}'. Available: ${Object.keys(spaces).join(', ')}`);
    process.exit(1);
  }

  if (cmd === 'compile') {
    const summary = compileSpace({ dataRoot, space });
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (cmd === 'qmd-index') {
    const embed = args.includes('--embed');
    const collectionRoot = getArg(args, '--path');
    const maxEmbedPasses = parsePositiveInt(getArg(args, '--max-passes'), 1, '--max-passes');
    const res = await indexSpaceWithQmd(spaceInfo.spaceDir, {
      embed,
      collectionRoot,
      maxEmbedPasses,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const isReadOnly = READONLY_COMMANDS.has(cmd);
  if (isReadOnly && !fs.existsSync(spaceInfo.dbPath)) {
    console.error(`Knowledge DB not found at ${spaceInfo.dbPath}. Run 'compile' first.`);
    process.exit(1);
  }

  const db = new Database(spaceInfo.dbPath, { readonly: isReadOnly });
  db.pragma('busy_timeout = 5000');
  if (!isReadOnly) {
    db.pragma('foreign_keys = ON');
    ensureGraphSchema(db);
  }

  try {
    if (cmd === 'health') {
      if (!hasGraphNodesTable(db)) {
        console.error('Compiled graph not built yet. Run compile first.');
        process.exit(1);
      }
      const report = getLinkHealth(db, { topOrphans: limit, topUnresolved: limit, asOf });
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    if (cmd === 'embed-edges') {
      const onlyTyped = args.includes('--typed-only');
      const onlyResolved = args.includes('--resolved-only');
      const force = args.includes('--force');
      const maxEdgesRaw = getArg(args, '--max-edges');
      const maxEdges = maxEdgesRaw !== undefined ? parsePositiveInt(maxEdgesRaw, 1, '--max-edges') : undefined;
      const embedder = await createLocalGgufEmbedder();
      try {
        const res = await compileEdgeEmbeddings(db, embedder, {
          onlyTyped,
          onlyResolved,
          force,
          limit: maxEdges,
        });
        console.log(JSON.stringify(res, null, 2));
      } finally {
        await embedder.dispose?.();
      }
      return;
    }

    if (cmd === 'conflicts-propose') {
      const minSim = parseUnitFloat(getArg(args, '--min-similarity'), 0.72, '--min-similarity');
      const minConf = parseUnitFloat(getArg(args, '--min-confidence'), 0.5, '--min-confidence');
      const judgeKind = getArg(args, '--judge') ?? 'heuristic';
      if (judgeKind !== 'heuristic' && judgeKind !== 'gemini') {
        console.error(`Invalid --judge '${judgeKind}'. Expected 'heuristic' or 'gemini'.`);
        process.exit(1);
      }
      let judge;
      if (judgeKind === 'gemini') {
        const apiKey = process.env.GEMINI_API_KEY ?? '';
        if (!apiKey.trim()) {
          console.error(
            'GEMINI_API_KEY environment variable is required for --judge gemini (supply via `creds get gemini-api-key`).',
          );
          process.exit(1);
        }
        judge = createGeminiConflictJudge({
          apiKey,
          model: getArg(args, '--gemini-model') ?? 'gemini-2.5-flash',
        });
      }
      const proposals = await proposeConflicts(db, {
        spaceDir: spaceInfo.spaceDir,
        judge,
        minSimilarity: minSim,
        minConfidence: minConf,
        limit,
      });
      console.log(JSON.stringify({ staged: proposals.length, judge: judgeKind, proposals }, null, 2));
      return;
    }

    if (cmd === 'conflicts-list') {
      const statusRaw = getArg(args, '--status') ?? 'pending';
      if (!['pending', 'ratified', 'rejected', 'all'].includes(statusRaw)) {
        console.error(`Invalid --status '${statusRaw}'. Expected pending|ratified|rejected|all.`);
        process.exit(1);
      }
      const status = statusRaw as 'pending' | 'ratified' | 'rejected' | 'all';
      const proposals = listConflictProposals(db, { status, limit });
      console.log(JSON.stringify({ status, count: proposals.length, proposals }, null, 2));
      return;
    }

    const target = args[1];
    if (!target || target.startsWith('--')) {
      console.error(`Command '${cmd}' requires a target/query/id argument.`);
      process.exit(1);
    }

    if (cmd === 'conflicts-ratify') {
      const proposalId = parsePositiveInt(target, 0, 'proposalId');
      const decisionRaw = getArg(args, '--decision') ?? 'ratify';
      if (decisionRaw !== 'ratify' && decisionRaw !== 'reject') {
        console.error(`Invalid --decision '${decisionRaw}'. Expected 'ratify' or 'reject'.`);
        process.exit(1);
      }
      const humanConfirmed = args.includes('--human-confirmed');
      const forceStale = args.includes('--force-stale');
      const rationaleOverride = getArg(args, '--rationale');
      const reviewedBy = getArg(args, '--by') ?? 'owner';
      const res = ratifyConflictProposal(db, {
        proposalId,
        decision: decisionRaw,
        humanConfirmed,
        forceStale,
        rationaleOverride,
        reviewedBy,
        spaceDir: spaceInfo.spaceDir,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === 'search-edges') {
      const typesRaw = getArg(args, '--types');
      let edgeTypes: EdgeType[] | undefined;
      if (typesRaw !== undefined) {
        const parts = typesRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const invalid = parts.filter((s) => !VALID_EDGE_TYPE_SET.has(s));
        if (parts.length === 0 || invalid.length > 0) {
          console.error(
            `Invalid --types value '${typesRaw}'. Valid types: ${[...VALID_EDGE_TYPE_SET].join(', ')}.`,
          );
          process.exit(1);
        }
        edgeTypes = parts as EdgeType[];
      }
      const embedder = await createLocalGgufEmbedder();
      try {
        const hits = await searchEdgesSemantic(db, embedder, target, {
          edgeTypes,
          asOf,
          limit,
        });
        console.log(JSON.stringify({ query: target, count: hits.length, hits }, null, 2));
      } finally {
        await embedder.dispose?.();
      }
      return;
    }

    if (cmd === 'suggest-links') {
      const suggestions = await suggestLinks({
        db,
        spaceDir: spaceInfo.spaceDir,
        notePath: target,
        limit,
      });
      console.log(JSON.stringify(suggestions, null, 2));
      return;
    }

    if (cmd === 'lineage') {
      if (!hasGraphNodesTable(db)) {
        console.error('Compiled graph not built yet. Run compile first.');
        process.exit(1);
      }
      const dirRaw = getArg(args, '--direction') ?? 'both';
      if (!['outbound', 'inbound', 'both'].includes(dirRaw)) {
        console.error(`Invalid --direction '${dirRaw}'. Expected outbound|inbound|both.`);
        process.exit(1);
      }
      console.log(
        JSON.stringify(
          getLineage(db, target, { direction: dirRaw as 'outbound' | 'inbound' | 'both', asOf }),
          null,
          2,
        ),
      );
      return;
    }

    if (cmd === 'conflicts') {
      if (!hasGraphNodesTable(db)) {
        console.error('Compiled graph not built yet. Run compile first.');
        process.exit(1);
      }
      console.log(JSON.stringify(getConflicts(db, target, { asOf }), null, 2));
      return;
    }

    if (cmd === 'backlinks') {
      if (!hasGraphNodesTable(db)) {
        console.error('Compiled graph not built yet. Run compile first.');
        process.exit(1);
      }
      console.log(JSON.stringify(getBacklinks(db, target, { asOf }), null, 2));
      return;
    }

    if (cmd === 'search') {
      const modeRaw = getArg(args, '--mode') ?? 'hybrid';
      if (!['hybrid', 'lex', 'vector'].includes(modeRaw)) {
        console.error(`Invalid --mode '${modeRaw}'. Expected hybrid|lex|vector.`);
        process.exit(1);
      }
      const rerank = !args.includes('--no-rerank');
      const expand = !args.includes('--no-expand');
      const res = await hybridSearch({
        query: target,
        db,
        spaceDir: spaceInfo.spaceDir,
        limit,
        asOf,
        mode: modeRaw as 'hybrid' | 'lex' | 'vector',
        rerank,
        expand,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
