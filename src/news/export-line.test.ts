import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseExportLine } from './export-line.js';

const RUN = '9a4b1f2e-0c3d-4e5f-8a6b-7c8d9e0f1a2b';
const ARTICLE = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';

const BASE: Record<string, any> = {
  topic: 'ai',
  collectionRunId: RUN,
  article: {
    url: 'https://example.com/ai/story',
    aggregatorArticleId: ARTICLE,
    source: {
      schemaType: 'NewsArticle',
      headline: 'A story',
      datePublished: '2026-12-04T14:00:00Z',
      authors: ['Name One'],
      publisher: { name: 'Example News', url: 'https://example.com' },
    },
  },
};

/** One export line from BASE, changed by `mutate`. */
function exportLine(mutate?: (root: Record<string, any>) => void): string {
  const root: Record<string, any> = structuredClone(BASE);
  mutate?.(root);
  return JSON.stringify(root);
}

function refusalOf(line: string): string {
  const result = parseExportLine(line);
  assert.equal(result.ok, false, 'the line should have been refused');
  return result.ok ? '' : result.reason;
}

describe('export line: a valid line', () => {
  it('reads the article it crawls and the source it carries', () => {
    const result = parseExportLine(exportLine());
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.article.topic, 'ai');
    assert.equal(result.article.collectionRunId, RUN);
    assert.equal(result.article.url, 'https://example.com/ai/story');
    assert.deepEqual(result.article.source, {
      aggregatorArticleId: ARTICLE,
      schemaType: 'NewsArticle',
      headline: 'A story',
      datePublished: '2026-12-04T14:00:00Z',
      authors: ['Name One'],
      publisher: { name: 'Example News', url: 'https://example.com' },
    });
  });

  it('leaves out a publisher url that is absent, null or blank, and never fills it in', () => {
    for (const publisher of [
      { name: 'Example News' },
      { name: 'Example News', url: null },
      { name: 'Example News', url: '   ' },
    ]) {
      const result = parseExportLine(
        exportLine((root) => {
          root.article.source.publisher = publisher;
        }),
      );
      assert.equal(result.ok, true);
      if (result.ok) assert.deepEqual(result.article.source.publisher, { name: 'Example News' });
    }
  });

  it('drops blank author names and keeps the rest in order', () => {
    const result = parseExportLine(
      exportLine((root) => {
        root.article.source.authors = ['Name One', '   ', '', 'Name Two'];
      }),
    );
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.article.source.authors, ['Name One', 'Name Two']);
  });
});

describe('export line: a refused line gives the reason and the field', () => {
  it('refuses a line that is not JSON', () => {
    assert.equal(refusalOf('not json'), 'not JSON');
  });

  it('refuses a line whose article is not an object', () => {
    assert.equal(
      refusalOf(
        exportLine((root) => {
          delete root.article;
        }),
      ),
      'article is not an object',
    );
  });

  it('refuses a blank topic', () => {
    assert.equal(
      refusalOf(
        exportLine((root) => {
          root.topic = '   ';
        }),
      ),
      'line.topic is missing or empty',
    );
  });

  it('refuses a collectionRunId that is not a GUID', () => {
    assert.equal(
      refusalOf(
        exportLine((root) => {
          root.collectionRunId = 'batch-1';
        }),
      ),
      'line.collectionRunId is not a GUID',
    );
  });

  it('refuses an aggregatorArticleId that is not a GUID', () => {
    assert.equal(
      refusalOf(
        exportLine((root) => {
          root.article.aggregatorArticleId = 'article-1';
        }),
      ),
      'article.aggregatorArticleId is not a GUID',
    );
  });

  it('refuses a url that is not a URL', () => {
    assert.equal(
      refusalOf(
        exportLine((root) => {
          root.article.url = 'not a url';
        }),
      ),
      'article.url is not a URL',
    );
  });

  it('refuses a url that is not http or https', () => {
    assert.equal(
      refusalOf(
        exportLine((root) => {
          root.article.url = 'ftp://example.com/story';
        }),
      ),
      'article.url is not an http(s) URL',
    );
  });

  it('refuses a datePublished that is not a date', () => {
    assert.equal(
      refusalOf(
        exportLine((root) => {
          root.article.source.datePublished = 'yesterday';
        }),
      ),
      'article.source.datePublished is not a date',
    );
  });

  it('refuses an author that is not text', () => {
    assert.equal(
      refusalOf(
        exportLine((root) => {
          root.article.source.authors = ['Name One', 3];
        }),
      ),
      'article.source.authors is not a list of names',
    );
  });

  it('refuses a publisher with a blank name', () => {
    assert.equal(
      refusalOf(
        exportLine((root) => {
          root.article.source.publisher.name = '';
        }),
      ),
      'article.source.publisher.name is missing or empty',
    );
  });

  it('refuses a publisher url that is not text', () => {
    assert.equal(
      refusalOf(
        exportLine((root) => {
          root.article.source.publisher.url = 42;
        }),
      ),
      'article.source.publisher.url is not text',
    );
  });
});
