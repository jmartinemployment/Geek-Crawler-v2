#!/usr/bin/env node
import { config as loadEnv } from 'dotenv';
loadEnv();
loadEnv({ path: '.env.local', override: true });
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createCrawlApiServer } from './api/server.js';
import { startScheduleWakeSubscriber } from './api/schedule-wake.js';
import {
  isPrepareDuplicate,
  isPrepareFailure,
  startCrawl,
} from './crawl/orchestrator.js';
import { openProcessLog } from './crawl/run-log.js';
import { CrawlTypes } from './crawl/types.js';
import { formatNewsSummary, runNewsBatch } from './news/news-batch.js';
import { requireGeekApiEnv } from './storage/geek-api-client.js';
import { renderFailures, summarizeFailures } from './storage/failures-report.js';

function usage(): never {
  console.log(`Geek-Crawler v2 (standalone — does not use Geek-Crawler v1)

Usage:
  npm run crawl -- --seed <url> [--seed <url>...] [--type partner|competitors|local|project-site|consultancy-competitors|receptionist|prospect] [--max N]
  npm run news -- [--file <export.jsonl>] [--topic <topic>]   one news crawl per article; reads stdin when no --file
  npm run serve
  npm run failures [-- --data-dir <dir>]   what failed, and why

Env: see .env.example (GEEK_API_URL, EGRESS_MODE, PROXY_URL, DATA_DIR)
`);
  process.exit(1);
}

function parseArgs(argv: string[]) {
  const seeds: string[] = [];
  let crawlType = 'partner';
  let maxRequestsPerCrawl: number | undefined;
  let dataDir: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--seed' || a === '-s') {
      const v = argv[++i];
      if (!v) usage();
      seeds.push(v);
    } else if (a === '--type' || a === '-t') {
      crawlType = argv[++i] ?? crawlType;
    } else if (a === '--max') {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) maxRequestsPerCrawl = n;
    } else if (a === '--data-dir') {
      dataDir = argv[++i];
    } else if (a === '--help' || a === '-h') {
      usage();
    }
  }

  return { seeds, crawlType, maxRequestsPerCrawl, dataDir };
}

async function cmdCrawl(argv: string[]) {
  const { seeds, crawlType, maxRequestsPerCrawl, dataDir } = parseArgs(argv);
  if (!requireProcessLog(dataDir)) return;
  if (seeds.length === 0) {
    console.error('At least one --seed is required');
    usage();
  }

  console.log(
    `Starting crawl type=${crawlType} seeds=${seeds.join(', ')} max=${maxRequestsPerCrawl ?? 'auto(sitemap)'}`,
  );
  console.log(`EGRESS_MODE=${process.env.EGRESS_MODE ?? 'off'}`);
  const result = await startCrawl({
    seeds,
    crawlType,
    maxRequestsPerCrawl,
    dataDir,
  });
  if (isPrepareDuplicate(result)) {
    // Only a news create can be a duplicate, and `crawl` does not start news runs, so this is a refusal to report, not a result.
    console.error(JSON.stringify({ ok: false, runId: result.runId, error: 'GeekAPI already holds this run' }, null, 2));
    process.exitCode = 1;
    return;
  }
  if (isPrepareFailure(result)) {
    console.error(JSON.stringify({ ok: false, runId: result.runId, error: result.failure }, null, 2));
    process.exitCode = 1;
    return;
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        runId: result.runId,
        pagesSaved: result.pagesSaved,
        linksSaved: result.linksSaved,
        pagesRejectedLocale: result.pagesRejectedLocale,
        pagesRejectedChallenge: result.pagesRejectedChallenge,
        pagesRejectedExtractEmpty: result.pagesRejectedExtractEmpty,
        dataDir: result.dataDir,
        persistMode: result.persistMode,
      },
      null,
      2,
    ),
  );
}

/**
 * `news`: one news crawl per verified article in a Geek-News-Aggregator export. Each article's run is started through startCrawl,
 * the same path `crawl` uses, with the article's batch and source. Exits 1 if any article failed, any line was malformed, or the
 * batch stopped with articles not attempted; a duplicate is an answer, not a failure, and exits 0.
 */
async function cmdNews(argv: string[]) {
  const { file, topic, dataDir } = parseNewsArgs(argv);
  if (!requireProcessLog(dataDir)) return;
  requireGeekApiEnv();

  const text = file === undefined ? await readStdin() : await readFile(file, 'utf8');
  console.log(`Starting news batch from ${file ?? 'stdin'}${topic ? ` topic=${topic}` : ''}`);

  const summary = await runNewsBatch({
    lines: text.split(/\r?\n/),
    topic,
    start: async (article) => {
      const result = await startCrawl({
        seeds: [article.url],
        crawlType: CrawlTypes.News,
        dataDir,
        news: { batchId: article.collectionRunId, source: article.source },
      });
      if (isPrepareDuplicate(result)) return { kind: 'duplicate', runId: result.runId };
      if (isPrepareFailure(result)) return { kind: 'failed', runId: result.runId, reason: result.failure };
      return { kind: 'created', runId: result.runId };
    },
    report: (message) => console.log(message),
    warn: (message) => console.error(message),
  });

  console.log(formatNewsSummary(summary));
  if (summary.malformed + summary.failed + summary.notAttempted > 0) process.exitCode = 1;
}

function parseNewsArgs(argv: string[]) {
  let file: string | undefined;
  let topic: string | undefined;
  let dataDir: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--file') {
      file = argv[++i] ?? usage();
    } else if (a === '--topic') {
      topic = argv[++i] ?? usage();
    } else if (a === '--data-dir') {
      dataDir = argv[++i];
    } else if (a === '--help' || a === '-h') {
      usage();
    } else {
      console.error(`Unknown argument for news: ${a}`);
      usage();
    }
  }

  return { file, topic, dataDir };
}

async function readStdin(): Promise<string> {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/**
 * The archive had 15 post-mortems and nothing read it, so ~4,000 discarded pages went unnoticed
 * until someone happened to look. This is the thing that looks.
 */
async function cmdFailures(argv: string[]) {
  const { dataDir } = parseArgs(argv);
  if (!requireProcessLog(dataDir)) return;
  const resolved = path.resolve(dataDir ?? process.env.DATA_DIR ?? './data');
  const summary = await summarizeFailures(resolved);
  if (summary === null) {
    console.error(`cannot list ${resolved}/failures; RECORD_UNREADABLE above names the cause`);
    process.exitCode = 1;
    return;
  }
  console.log(renderFailures(summary, resolved));
}

async function cmdServe() {
  const api = createCrawlApiServer();
  const started = await api.listen();
  if (!started.ok) {
    console.error(started.reason);
    process.exitCode = 1;
    return;
  }
  const geekApiUrl = process.env.GEEK_API_URL?.trim();
  const apiKey = process.env.GEEK_BACKEND_API_KEY?.trim();
  if (geekApiUrl && apiKey) {
    startScheduleWakeSubscriber({
      geekApiUrl,
      apiKey,
      dataDir: api.dataDir,
      inFlightSlots: api.inFlightSlots,
    });
  }
}

/** Every command opens the process log before it does anything, and does not run without it. */
function requireProcessLog(dataDir: string | undefined): boolean {
  const opened = openProcessLog(path.resolve(dataDir ?? process.env.DATA_DIR ?? './data'));
  if (opened.ok) return true;
  console.error(`process log could not be opened: ${opened.reason}`);
  process.exitCode = 1;
  return false;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'crawl') return cmdCrawl(rest);
  if (cmd === 'news') return cmdNews(rest);
  if (cmd === 'serve') return cmdServe();
  if (cmd === 'failures') return cmdFailures(rest);
  usage();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
