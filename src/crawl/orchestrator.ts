import path from 'node:path';
import { prepareCheerioCrawl, runCheerioCrawl } from './cheerio-runner.js';
export {
  isPrepareDuplicate,
  isPrepareFailure,
  type PrepareDuplicate,
  type PrepareFailure,
} from './cheerio-runner.js';
import { CrawlTypes, parseCrawlType, type CrawlType } from './types.js';
import { requireGeekApiEnv, type NewsSource } from '../storage/geek-api-client.js';

export type StartCrawlOptions = {
  seeds: string[];
  crawlType?: string;
  dataDir?: string;
  maxRequestsPerCrawl?: number;
  maxConcurrency?: number;
  /**
   * The batch and the article a news run is for. Required for `news` and refused for every other type, so a news run
   * can only be started with the article it crawls.
   */
  news?: { batchId: string; source: NewsSource };
};

/** The news pairing both start paths enforce: `news` needs its article, and no other type takes one. */
export function newsOptionsFor(crawlType: CrawlType, news: StartCrawlOptions['news']) {
  if (crawlType === CrawlTypes.News && !news) {
    throw new Error('A news crawl starts with its article: use `npm run news`, which supplies it.');
  }
  if (crawlType !== CrawlTypes.News && news) {
    throw new Error(`News options belong to a news crawl only, not to ${crawlType}.`);
  }
  return news;
}

export async function startCrawl(options: StartCrawlOptions) {
  requireGeekApiEnv();
  const crawlType: CrawlType = parseCrawlType(options.crawlType);
  const dataDir = path.resolve(options.dataDir ?? process.env.DATA_DIR ?? './data');

  return runCheerioCrawl({
    crawlType,
    seeds: options.seeds,
    dataDir,
    maxRequestsPerCrawl: options.maxRequestsPerCrawl,
    maxConcurrency: options.maxConcurrency,
    news: newsOptionsFor(crawlType, options.news),
  });
}

/** Begin persist (GeekAPI run id) then return; caller schedules `run()`. */
export async function prepareCrawl(options: StartCrawlOptions) {
  requireGeekApiEnv();
  const crawlType: CrawlType = parseCrawlType(options.crawlType);
  const dataDir = path.resolve(options.dataDir ?? process.env.DATA_DIR ?? './data');

  return prepareCheerioCrawl({
    crawlType,
    seeds: options.seeds,
    dataDir,
    maxRequestsPerCrawl: options.maxRequestsPerCrawl,
    maxConcurrency: options.maxConcurrency,
    news: newsOptionsFor(crawlType, options.news),
  });
}
