import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { GeekApiClient, type NewsSource } from './geek-api-client.js';
import { PersistenceError } from './errors.js';

// createRun's news path: a news create that GeekAPI answers 409 for, naming the run that already holds the article, is a
// duplicate outcome and not an error. Every other 409 is still thrown. These run against a local HTTP server, as the other
// client tests do, so the request body and the answer are both real.

const ARTICLE = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const BATCH = '9a4b1f2e-0c3d-4e5f-8a6b-7c8d9e0f1a2b';
const SEED = 'https://example.com/story-1';
const SOURCE: NewsSource = {
  aggregatorArticleId: ARTICLE,
  schemaType: 'NewsArticle',
  headline: 'A story',
  datePublished: '2026-12-04T14:00:00Z',
  authors: [],
  publisher: { name: 'Example News' },
};

type Answer = { status: number; body: unknown; contentType?: string };
type Captured = { path: string; body: Record<string, unknown> | undefined };

/** Runs `fn` against a server that answers every request with `answer` and records each request it gets. */
async function withServer(
  answer: Answer,
  fn: (client: GeekApiClient, requests: Captured[]) => Promise<void>,
): Promise<void> {
  const requests: Captured[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    requests.push({ path: req.url ?? '', body: raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined });
    res.statusCode = answer.status;
    res.setHeader('content-type', answer.contentType ?? 'application/problem+json');
    res.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const client = new GeekApiClient(`http://127.0.0.1:${address.port}`, 'test-key', 'test-user', { retryDelayMs: 10 });
  try {
    await fn(client, requests);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('a news create GeekAPI answers 409 for, naming its run, is a duplicate and not an error', async () => {
  await withServer({ status: 409, body: { title: 'already crawled', runId: 'run-7' } }, async (client, requests) => {
    const outcome = await client.createRun({ crawlType: 'news', seeds: [SEED], newsBatchId: BATCH, newsSource: SOURCE });

    assert.deepEqual(outcome, { kind: 'duplicate', runId: 'run-7' });
    assert.equal(requests.length, 1, 'one request, not a retry');
    assert.equal(requests[0]!.path, '/api/geek-crawler/ingest/runs');
    assert.deepEqual(requests[0]!.body, {
      crawlType: 'news',
      seeds: [SEED],
      newsBatchId: BATCH,
      newsSource: SOURCE,
    });
  });
});

test('a news create that GeekAPI accepts returns the run it made', async () => {
  await withServer(
    {
      status: 201,
      contentType: 'application/json',
      body: {
        run: { runId: 'run-9', crawlType: 'news', status: 'pending', seedUrls: [SEED] },
        seedsAccepted: 1,
        rejected: [],
      },
    },
    async (client) => {
      const outcome = await client.createRun({ crawlType: 'news', seeds: [SEED], newsBatchId: BATCH, newsSource: SOURCE });

      assert.equal(outcome.kind, 'created');
      assert.equal(outcome.runId, 'run-9');
    },
  );
});

test('a 409 on a news create that does not name its run is still an error', async () => {
  await withServer({ status: 409, body: { title: 'conflict' } }, async (client) => {
    await assert.rejects(
      client.createRun({ crawlType: 'news', seeds: [SEED], newsBatchId: BATCH, newsSource: SOURCE }),
      (err: unknown) => err instanceof PersistenceError && err.status === 409,
    );
  });
});

test('a 409 naming a run is still an error for a type that is not news', async () => {
  await withServer({ status: 409, body: { title: 'already crawled', runId: 'run-7' } }, async (client, requests) => {
    await assert.rejects(
      client.createRun({ crawlType: 'prospect', seeds: [SEED] }),
      (err: unknown) => err instanceof PersistenceError && err.status === 409,
    );
    assert.equal(requests[0]!.body?.newsBatchId, undefined, 'a non-news create sends no news fields');
  });
});

test('a news create without its batch or source is refused before any request is sent', async () => {
  await withServer({ status: 201, body: {} }, async (client, requests) => {
    await assert.rejects(
      client.createRun({ crawlType: 'news', seeds: [SEED] }),
      /newsBatchId and newsSource/,
    );
    assert.equal(requests.length, 0);
  });
});

test('a non-news create given a batch or source is refused before any request is sent', async () => {
  await withServer({ status: 201, body: {} }, async (client, requests) => {
    await assert.rejects(
      client.createRun({ crawlType: 'prospect', seeds: [SEED], newsBatchId: BATCH }),
      /belong to a news run only/,
    );
    assert.equal(requests.length, 0);
  });
});
