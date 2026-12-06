import { PersistenceError } from '../storage/errors.js';
import { parseExportLine, type ExportedArticle } from './export-line.js';

/**
 * What became of one article's news run. `created` and `failed` are the run's own end; `duplicate` is GeekAPI's answer that a
 * news run already holds the article, so nothing was created here.
 */
export type NewsStartOutcome =
  | { kind: 'created'; runId: string }
  | { kind: 'duplicate'; runId: string }
  | { kind: 'failed'; runId: string | null; reason: string };

export type NewsBatchSummary = {
  /** Non-blank lines read. */
  lines: number;
  created: number;
  duplicate: number;
  /** Lines that were not valid export lines. Each was reported and skipped. */
  malformed: number;
  failed: number;
  /** Valid articles never started, because GeekAPI could not be reached and the batch stopped. */
  notAttempted: number;
  /** Valid lines for another topic than the one asked for. */
  otherTopic: number;
};

export type NewsBatchInput = {
  /** The export lines, in order. */
  lines: readonly string[];
  /** Only articles of this topic are started. Undefined starts every topic in the input. */
  topic?: string;
  /** Starts one news crawl for one article. Called sequentially, once per valid article. */
  start: (article: ExportedArticle) => Promise<NewsStartOutcome>;
  /** One line per article outcome, and the line that ends the batch when it stops. */
  report: (message: string) => void;
  /** One line per malformed input line. */
  warn: (message: string) => void;
};

/**
 * Starts one news crawl per verified article, one after another. A malformed line is reported and skipped. An article whose run
 * ends in failure is counted and the batch goes on: each article is its own run. GeekAPI being unreachable is different: it is
 * the first persistence failure, so the batch stops and the articles after it are counted as not attempted, not started against
 * a store that cannot be written.
 */
export async function runNewsBatch(input: NewsBatchInput): Promise<NewsBatchSummary> {
  const summary: NewsBatchSummary = {
    lines: 0,
    created: 0,
    duplicate: 0,
    malformed: 0,
    failed: 0,
    notAttempted: 0,
    otherTopic: 0,
  };

  const articles: ExportedArticle[] = [];
  input.lines.forEach((raw, index) => {
    const line = raw.trim();
    if (line === '') return;
    summary.lines += 1;
    const parsed = parseExportLine(line);
    if (!parsed.ok) {
      summary.malformed += 1;
      input.warn(`line ${index + 1}: ${parsed.reason}; skipped`);
      return;
    }
    if (input.topic !== undefined && parsed.article.topic !== input.topic) {
      summary.otherTopic += 1;
      return;
    }
    articles.push(parsed.article);
  });

  for (let i = 0; i < articles.length; i += 1) {
    const article = articles[i]!;
    let outcome: NewsStartOutcome;
    let unreachable = false;
    try {
      outcome = await input.start(article);
    } catch (err) {
      unreachable = err instanceof PersistenceError && err.unreachable;
      outcome = { kind: 'failed', runId: null, reason: err instanceof Error ? err.message : String(err) };
    }

    if (outcome.kind === 'created') {
      summary.created += 1;
      input.report(`created ${article.url} as run ${outcome.runId}`);
    } else if (outcome.kind === 'duplicate') {
      summary.duplicate += 1;
      input.report(`already crawled as run ${outcome.runId}: ${article.url}`);
    } else {
      summary.failed += 1;
      const run = outcome.runId ? ` (run ${outcome.runId})` : '';
      input.report(`failed ${article.url}${run}: ${outcome.reason}`);
    }

    if (unreachable) {
      summary.notAttempted = articles.length - i - 1;
      input.report(`GeekAPI could not be reached; stopping with ${summary.notAttempted} article(s) not attempted.`);
      break;
    }
  }

  return summary;
}

/** The one line that ends a news batch: every count, so nothing is silently skipped. */
export function formatNewsSummary(summary: NewsBatchSummary): string {
  return (
    `news: ${summary.lines} lines: created ${summary.created}, duplicate ${summary.duplicate}, ` +
    `malformed ${summary.malformed}, failed ${summary.failed}, not attempted ${summary.notAttempted}, ` +
    `other topic ${summary.otherTopic}.`
  );
}
