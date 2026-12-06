import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ExportedArticle } from './export-line.js';
import { formatNewsSummary, runNewsBatch, type NewsStartOutcome } from './news-batch.js';
import { PersistenceError } from '../storage/errors.js';

const ARTICLE_GUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BATCH = '9a4b1f2e-0c3d-4e5f-8a6b-7c8d9e0f1a2b';

/** A valid export line for article `n` in `topic`. */
function line(n: number, topic = 'ai'): string {
  return JSON.stringify({
    topic,
    collectionRunId: BATCH,
    article: {
      url: `https://example.com/story-${n}`,
      aggregatorArticleId: ARTICLE_GUID(n),
      source: {
        schemaType: 'NewsArticle',
        headline: `Story ${n}`,
        datePublished: '2026-12-04T14:00:00Z',
        authors: [],
        publisher: { name: 'Example News' },
      },
    },
  });
}

/**
 * A `start` that answers from a script, one entry per call. An Error entry is thrown; anything else is returned. Records the
 * URL of every article it is asked to start, in order.
 */
function scripted(script: Array<NewsStartOutcome | Error>) {
  const started: string[] = [];
  const start = async (article: ExportedArticle): Promise<NewsStartOutcome> => {
    started.push(article.url);
    const next = script.shift();
    if (next === undefined) throw new Error('no outcome was scripted for this call');
    if (next instanceof Error) throw next;
    return next;
  };
  return { start, started };
}

function run(lines: string[], start: ReturnType<typeof scripted>['start'], topic?: string) {
  const reported: string[] = [];
  const warned: string[] = [];
  const summaryPromise = runNewsBatch({
    lines,
    topic,
    start,
    report: (message) => reported.push(message),
    warn: (message) => warned.push(message),
  });
  return { summaryPromise, reported, warned };
}

describe('news batch: one crawl per article, outcomes counted', () => {
  it('starts each article in order and counts created, duplicate and failed', async () => {
    const { start, started } = scripted([
      { kind: 'created', runId: 'run-1' },
      { kind: 'duplicate', runId: 'run-2' },
      { kind: 'failed', runId: 'run-3', reason: 'Crawl failed' },
    ]);
    const { summaryPromise, reported } = run([line(1), line(2), line(3)], start);
    const summary = await summaryPromise;

    assert.deepEqual(started, ['https://example.com/story-1', 'https://example.com/story-2', 'https://example.com/story-3']);
    assert.deepEqual(summary, {
      lines: 3,
      created: 1,
      duplicate: 1,
      malformed: 0,
      failed: 1,
      notAttempted: 0,
      otherTopic: 0,
    });
    assert.deepEqual(reported, [
      'created https://example.com/story-1 as run run-1',
      'already crawled as run run-2: https://example.com/story-2',
      'failed https://example.com/story-3 (run run-3): Crawl failed',
    ]);
  });

  it('does not count blank lines, and warns about a malformed line with its line number', async () => {
    const { start, started } = scripted([{ kind: 'created', runId: 'run-1' }]);
    const { summaryPromise, warned } = run(['', 'not json', line(1)], start);
    const summary = await summaryPromise;

    assert.equal(summary.lines, 2);
    assert.equal(summary.malformed, 1);
    assert.equal(summary.created, 1);
    assert.deepEqual(warned, ['line 2: not JSON; skipped']);
    assert.deepEqual(started, ['https://example.com/story-1']);
  });

  it('with a topic, starts only that topic and counts the others', async () => {
    const { start, started } = scripted([{ kind: 'created', runId: 'run-1' }]);
    const { summaryPromise } = run([line(1, 'ai'), line(2, 'accounting')], start, 'ai');
    const summary = await summaryPromise;

    assert.deepEqual(started, ['https://example.com/story-1']);
    assert.equal(summary.otherTopic, 1);
    assert.equal(summary.lines, 2);
  });

  it('a failed article does not stop the batch, and its reason is reported', async () => {
    const { start, started } = scripted([new Error('boom'), { kind: 'created', runId: 'run-2' }]);
    const { summaryPromise, reported } = run([line(1), line(2)], start);
    const summary = await summaryPromise;

    assert.equal(summary.failed, 1);
    assert.equal(summary.created, 1);
    assert.deepEqual(started, ['https://example.com/story-1', 'https://example.com/story-2']);
    assert.equal(reported[0], 'failed https://example.com/story-1: boom');
  });

  it('a refusal that is not "unreachable" is a failure, and the batch goes on', async () => {
    const { start, started } = scripted([
      new PersistenceError('GeekAPI refused the create', { status: 400 }),
      { kind: 'created', runId: 'run-2' },
    ]);
    const { summaryPromise } = run([line(1), line(2)], start);
    const summary = await summaryPromise;

    assert.equal(summary.failed, 1);
    assert.equal(summary.created, 1);
    assert.equal(started.length, 2);
  });
});

describe('news batch: GeekAPI unreachable stops the batch', () => {
  it('counts the articles after the unreachable one as not attempted, and starts none of them', async () => {
    const { start, started } = scripted([
      { kind: 'created', runId: 'run-1' },
      new PersistenceError('connection refused', { unreachable: true }),
    ]);
    const { summaryPromise, reported } = run([line(1), line(2), line(3), line(4)], start);
    const summary = await summaryPromise;

    assert.deepEqual(started, ['https://example.com/story-1', 'https://example.com/story-2']);
    assert.equal(summary.created, 1);
    assert.equal(summary.failed, 1);
    assert.equal(summary.notAttempted, 2);
    assert.equal(
      reported[reported.length - 1],
      'GeekAPI could not be reached; stopping with 2 article(s) not attempted.',
    );
  });

  it('when the unreachable article is the last one, nothing is not attempted', async () => {
    const { start } = scripted([new PersistenceError('down', { unreachable: true })]);
    const { summaryPromise } = run([line(1)], start);
    const summary = await summaryPromise;

    assert.equal(summary.failed, 1);
    assert.equal(summary.notAttempted, 0);
  });
});

describe('news batch: the summary line', () => {
  it('names every count, so nothing is silently skipped', () => {
    assert.equal(
      formatNewsSummary({
        lines: 5,
        created: 1,
        duplicate: 1,
        malformed: 1,
        failed: 1,
        notAttempted: 0,
        otherTopic: 1,
      }),
      'news: 5 lines: created 1, duplicate 1, malformed 1, failed 1, not attempted 0, other topic 1.',
    );
  });
});
