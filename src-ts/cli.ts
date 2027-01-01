#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { discoverSpaces, ensureGraphSchema, VALID_EDGE_TYPE_SET, type EdgeType } from './schema.js';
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

function getDataRoot(): string {
  return process.env.DATACORE_ROOT ?? path.join(os.homedir(), 'Data');
}

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const space = getArg(args, '--space') ?? 'personal';
  const asOf = getArg(args, '--as-of');
  const limit = Number(getArg(args, '--limit') ?? '10');
  const dataRoot = getDataRoot();
  const spaces = discoverSpaces(dataRoot);
  const spaceInfo = spaces[space];

  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(
      [
        'Usage: datacortex-graph <command> [arg] [options]',
        'Commands:',
        '  compile                        Compile markdown files into derived SQLite edges + graph.json',
        '  qmd-index [--embed]            Index space markdown into per-space QMD SQLite store',
        '  search <query>                 Hybrid search (QMD recall + 1-hop typed edges + conflicts)',
        '  lineage <node>                 Deterministic extends/implements/supersedes/requires chains',
        '  conflicts <node>               Active conflicts_with edges (honoring temporal bounds)',
        '  backlinks <node>               Inbound links with edge type and rationale',
        '  health                         Link-health report (orphans, unresolved + repair suggestions)',
        '  embed-edges [--typed-only]     P2: Compute derived edge-context embeddings (local GGUF)',
        '  search-edges <query>           P2: Semantic relation search over embedded edges',
        '  conflicts-propose              P3: Stage pending candidate conflicts (never auto-asserts)',
        '  conflicts-list [--status X]    P3: List conflict proposals (pending|ratified|rejected|all)',
        '  conflicts-ratify <id>          P3: Ratify/reject proposal (requires --human-confirmed)',
        '  suggest-links <notePath>       #625: Read-only outbound + inbound MOC link suggestions',
        'Options: --space <key> --as-of YYYY-MM-DD --limit N --mode hybrid|lex|vector',
      ].join('\n'),
    );
    return;
  }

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
    const res = await indexSpaceWithQmd(spaceInfo.spaceDir, { embed, collectionRoot });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const db = new Database(spaceInfo.dbPath, { readonly: false });
  ensureGraphSchema(db);

  try {
    if (cmd === 'health') {
      const report = getLinkHealth(db, { topOrphans: limit, topUnresolved: limit });
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    if (cmd === 'embed-edges') {
      const onlyTyped = args.includes('--typed-only');
      const onlyResolved = args.includes('--resolved-only');
      const force = args.includes('--force');
      const maxEdges = getArg(args, '--max-edges') ? Number(getArg(args, '--max-edges')) : undefined;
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
      const minSim = Number(getArg(args, '--min-similarity') ?? '0.72');
      const minConf = Number(getArg(args, '--min-confidence') ?? '0.5');
      const judgeKind = getArg(args, '--judge') ?? 'heuristic';
      let judge;
      if (judgeKind === 'gemini') {
        const apiKey = process.env.GEMINI_API_KEY ?? '';
        if (!apiKey.trim()) {
          console.error('GEMINI_API_KEY environment variable is required for --judge gemini (supply via `creds get gemini-api-key`).');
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
      const status = (getArg(args, '--status') as 'pending' | 'ratified' | 'rejected' | 'all' | undefined) ?? 'pending';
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
      const proposalId = Number(target);
      const decision = (getArg(args, '--decision') as 'ratify' | 'reject' | undefined) ?? 'ratify';
      const humanConfirmed = args.includes('--human-confirmed');
      const rationaleOverride = getArg(args, '--rationale');
      const reviewedBy = getArg(args, '--by') ?? 'owner';
      const res = ratifyConflictProposal(db, {
        proposalId,
        decision,
        humanConfirmed,
        rationaleOverride,
        reviewedBy,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === 'search-edges') {
      const typesRaw = getArg(args, '--types');
      const edgeTypes = typesRaw
        ? (typesRaw
            .split(',')
            .map((s) => s.trim())
            .filter((s) => VALID_EDGE_TYPE_SET.has(s)) as EdgeType[])
        : undefined;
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
      const dir = (getArg(args, '--direction') as 'outbound' | 'inbound' | 'both' | undefined) ?? 'both';
      console.log(JSON.stringify(getLineage(db, target, { direction: dir, asOf }), null, 2));
      return;
    }

    if (cmd === 'conflicts') {
      console.log(JSON.stringify(getConflicts(db, target, { asOf }), null, 2));
      return;
    }

    if (cmd === 'backlinks') {
      console.log(JSON.stringify(getBacklinks(db, target, { asOf }), null, 2));
      return;
    }

    if (cmd === 'search') {
      const mode = (getArg(args, '--mode') as 'hybrid' | 'lex' | 'vector' | undefined) ?? 'hybrid';
      const rerank = !args.includes('--no-rerank');
      const res = await hybridSearch({
        query: target,
        db,
        spaceDir: spaceInfo.spaceDir,
        limit,
        asOf,
        mode,
        rerank,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    console.error(`Unknown command '${cmd}'`);
    process.exit(1);
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
