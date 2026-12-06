import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { newsOptionsFor } from '../crawl/orchestrator.js';
import { CrawlTypes } from '../crawl/types.js';

const NEWS = {
  batchId: '9a4b1f2e-0c3d-4e5f-8a6b-7c8d9e0f1a2b',
  source: {
    aggregatorArticleId: '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f',
    schemaType: 'NewsArticle',
    headline: 'A story',
    datePublished: '2026-12-04T14:00:00Z',
    authors: [],
    publisher: { name: 'Example News' },
  },
};

describe('news start path: a news run needs its article, and no other type takes one', () => {
  it('refuses a news run that has no article', () => {
    assert.throws(() => newsOptionsFor(CrawlTypes.News, undefined), /use `npm run news`/);
  });

  it('refuses an article given to any other type', () => {
    assert.throws(
      () => newsOptionsFor(CrawlTypes.Prospect, NEWS),
      /News options belong to a news crawl only, not to prospect/,
    );
  });

  it('passes a news run its article unchanged', () => {
    assert.deepEqual(newsOptionsFor(CrawlTypes.News, NEWS), NEWS);
  });

  it('leaves another type with no article alone', () => {
    assert.equal(newsOptionsFor(CrawlTypes.Prospect, undefined), undefined);
  });
});
