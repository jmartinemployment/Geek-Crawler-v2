/**
 * GeekAPI ingest client: one canonical schema, and a save that failed in transit is sent once more.
 *
 * A request GeekAPI did not answer for itself (a transport failure, a 5xx, a proxy's 404) is sent a
 * second time after the retry delay (GEEK_API_RETRY_DELAY_MS, 15 s by default), once, and both
 * attempts are logged. A request GeekAPI refused in
 * its own shape (400, 404, 409) is final and is not sent again: the same request gets the same
 * answer. Creating a run is never sent twice (createRun). The server writes a repeated page or link
 * batch once, so a save whose acknowledgment was lost does not land twice (GeekRepository
 * MongoGeekCrawlerService, 2026-10-24).
 *
 * Why (Jeff, 2026-10-24): a power loss of about a second on 2026-10-23 cost five crawls one lost save
 * each, 2,106 saved pages were purged, and the hubspot run's purge failed on the same outage and left
 * its row behind. "Retrying a save will not have a cost ... change to retry once, if it fails again,
 * delete and of course log all of this."
 *
 * Auth: X-API-Key (GEEK_BACKEND_API_KEY) + X-Geek-User-Id (GEEK_USER_ID).
 */

import type { Block } from '../crawl/extract-content.js';
import { CrawlTypes } from '../crawl/types.js';
import { ConfigError, PersistenceError, describeTransportError } from './errors.js';
import {
  MAX_BATCH_BODY_BYTES,
  MAX_LINKS_PER_BATCH,
  MAX_PAGE_DOCUMENT_BYTES,
  MAX_PAGES_PER_BATCH,
  applyHtmlOmit,
  estimatePageDocumentBytes,
} from './ingest-limits.js';

export type ApiRunSnapshot = {
  runId: string;
  crawlType: string;
  status: string;
  seedUrls?: string[];
};

/**
 * The article a news run is for, as Geek-News-Aggregator verified it. GeekAPI stores it on the run; a field the
 * source did not publish is left out, never filled in.
 */
export type NewsSource = {
  aggregatorArticleId: string;
  schemaType: string;
  headline: string;
  datePublished: string;
  authors: string[];
  publisher: { name: string; url?: string };
};

/** The run was created here. */
export type CreatedRun = ApiRunSnapshot & { kind: 'created' };

/**
 * GeekAPI answered 409 for a news create because a news run already holds this seed URL. Nothing was created; `runId` is the run
 * that holds it. Not an error: the article was crawled already.
 */
export type DuplicateRun = { kind: 'duplicate'; runId: string };

export type CreateRunOutcome = CreatedRun | DuplicateRun;

export type CreatedPage = { url: string; pageId: string };

export type { Block } from '../crawl/extract-content.js';

export type IngestPageInput = {
  origin: string;
  url: string;
  finalUrl?: string | null;
  statusCode: number;
  robotsAllowed: boolean;
  html?: string | null;
  contentHtml?: string | null;
  /**
   * The same content as typed blocks, in document order. Optional on purpose: a
   * request_failed or robots-rejected page has no body at all, and requiring
   * this would turn every failure row into a validation error and take the
   * post-mortem with it.
   */
  blocks?: Block[];
  title?: string | null;
  excerpt?: string | null;
  failureReason?: string | null;
};

export { MAX_LINKS_PER_BATCH, MAX_PAGE_DOCUMENT_BYTES, MAX_BATCH_BODY_BYTES };

function env(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

export function requireGeekApiEnv(): {
  baseUrl: string;
  apiKey: string;
  userId: string;
} {
  const baseUrl = env('GEEK_API_URL')?.replace(/\/$/, '') ?? '';
  const apiKey = env('GEEK_BACKEND_API_KEY') ?? '';
  const userId = env('GEEK_USER_ID') ?? '';
  if (!baseUrl || !apiKey || !userId) {
    throw new ConfigError(
      'GEEK_API_URL, GEEK_BACKEND_API_KEY, and GEEK_USER_ID are required',
    );
  }
  return { baseUrl, apiKey, userId };
}

export function isGeekApiConfigured(): boolean {
  try {
    requireGeekApiEnv();
    return true;
  } catch {
    return false;
  }
}

/**
 * How long a save waits before it is sent the second time. Long enough for a reset connection or a
 * Railway swap; short enough to fit a crawl request's 60 second handler budget beside the fetch and
 * the first attempt's own 10 second connect timeout (cheerio-runner.ts requestHandlerTimeoutSecs).
 * An outage longer than this still fails the crawl after the retry; lengthening it means raising
 * that budget too. Operator override: GEEK_API_RETRY_DELAY_MS.
 */
export const DEFAULT_RETRY_DELAY_MS = 15_000;

export function retryDelayFromEnv(): number {
  const raw = env('GEEK_API_RETRY_DELAY_MS');
  if (raw === undefined) return DEFAULT_RETRY_DELAY_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new ConfigError(
      `GEEK_API_RETRY_DELAY_MS must be a non-negative number of milliseconds, got "${raw}"`,
    );
  }
  return parsed;
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * What a crawl did, as the crawler saw it.
 *
 * Excluded is not failed: a page skipped because robots.txt disallows it, or because it duplicates
 * a page already held in the primary language, is policy working. Counting those as errors makes a
 * healthy crawl look broken and buries the real failures under them.
 */
export type CrawlReport = {
  linksStored: number;
  excludedByPolicy: {
    robotsDisallowed: number;
    localeExcluded: number;
    /** Under a directory that is never corpus: legal, privacy, terms, cookies, careers (non-content-path.ts). */
    nonContentDirectory: number;
    /** Redirected to another site: that site's page, not this crawl's (reject.ts, `scopeUrl`). */
    offSiteRedirect: number;
    /** Needs JavaScript to render. Out of scope for a static crawler, not broken. */
    requiresJavascript: number;
  };
  failed: {
    /** Transport: DNS, reset, timeout, non-2xx. */
    requestFailed: number;
    /** Bot detection served an interstitial. Retrying cannot fix it — kept separate for that reason. */
    challengePage: number;
    /** Fetched, but extraction produced nothing usable. */
    extractEmpty: number;
  };
  samples: Array<{ reason: string; url: string; detail?: string }>;
};

/**
 * present  GeekAPI answered and has the run. status is the run status it
 *          reported, or null when the 200 body carried none.
 * absent   GeekAPI answered 404 - a newer crawl of this seed replaced it, or it
 *          was deleted. The only state that justifies removing local data.
 * unknown  No answer worth acting on. Never delete on this.
 */
export type RunPresence =
  | { kind: 'present'; status: string | null }
  | { kind: 'absent' }
  | { kind: 'unknown'; reason: string };

/**
 * JSON by media type: application/json, or the problem+json that ASP.NET sends for a ProblemDetails
 * body. GeekAPI's own 404 for a run it no longer holds arrives as application/problem+json; until
 * 2026-10-11 only application/json was accepted, so every such answer read as no answer and 107
 * replaced runs kept their local records.
 */
function isJsonContentType(contentType: string): boolean {
  return contentType.includes('application/json') || contentType.includes('application/problem+json');
}

/**
 * Whether a 404 came from GeekAPI or from something in front of it.
 *
 * An allowlist, deliberately, and not a match on the proxy's wording. Railway can reword
 * "Application not found" whenever it likes; what will not change is that GeekAPI answers with its
 * own JSON error contract. So absence has to be proven, and everything unproven is unknown --
 * because unknown keeps the data and absent destroys it.
 *
 * Three conditions, all required:
 *   1. the status is 404 (the caller has established this),
 *   2. the content type is JSON, and
 *   3. the body parses and carries GeekAPI's error shape.
 *
 * An HTML error page, an empty body, a proxy's JSON that is not our contract, or a body that will
 * not parse all mean the same thing here: we did not hear from GeekAPI, so we do not know.
 */
async function classify404(res: Response): Promise<RunPresence> {
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  if (!isJsonContentType(contentType)) {
    return {
      kind: 'unknown',
      reason: `HTTP 404 with content-type ${contentType || '(none)'} — not GeekAPI's error shape, ` +
        'so the application may simply be unreachable',
    };
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { kind: 'unknown', reason: 'HTTP 404 with an unparseable JSON body' };
  }

  if (!isGeekApiError(body)) {
    return {
      kind: 'unknown',
      reason: `HTTP 404 from something that is not GeekAPI: ${JSON.stringify(body).slice(0, 200)}`,
    };
  }

  return { kind: 'absent' };
}

/**
 * GeekAPI's own error contract, as ASP.NET produces it.
 *
 * Railway's 404 body carries `status`, `code`, `message` and `request_id` and would pass a loose
 * check, so the discriminator is a field GeekAPI emits and the proxy does not: ProblemDetails'
 * `title`/`type`/`traceId`, or a bare string body from a `NotFound("...")`.
 */
function isGeekApiError(body: unknown): boolean {
  if (typeof body === 'string') return true;
  if (typeof body !== 'object' || body === null) return false;
  const o = body as Record<string, unknown>;
  if ('request_id' in o && 'code' in o && 'status' in o) return false; // platform proxy shape
  return 'title' in o || 'type' in o || 'traceId' in o || 'detail' in o || 'error' in o;
}

/**
 * Whether a non-2xx came from GeekAPI itself, rather than from something standing in front of it.
 *
 * Only a determinate answer justifies destroying a finished crawl. 4xx that GeekAPI produced --
 * 400 for pages with no extracted content, 409 for a run reported complete with nothing usable --
 * are its judgements and are final. A 5xx, or a 404 carrying a proxy's body, is the deployment
 * being absent; the crawl is likely fine and the data must be kept.
 *
 * An allowlist on purpose. Railway can reword "Application not found" at any time; what will not
 * change is that GeekAPI answers JSON in its own error shape.
 */
function answeredByGeekApi(res: Response, body: string): boolean {
  if (res.status >= 500) return false;
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  if (!isJsonContentType(contentType)) {
    // A bare string body from NotFound("...") or BadRequest("...") is still GeekAPI answering.
    return res.status < 500 && body.trim().length > 0 && !body.trimStart().startsWith('<');
  }
  try {
    const parsed = JSON.parse(body) as unknown;
    return isGeekApiError(parsed);
  } catch {
    return false;
  }
}

export class GeekApiClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly userId: string;
  private readonly retryDelayMs: number;

  constructor(
    baseUrl?: string,
    apiKey?: string,
    userId?: string,
    options?: { retryDelayMs?: number },
  ) {
    this.retryDelayMs = options?.retryDelayMs ?? retryDelayFromEnv();
    if (baseUrl !== undefined || apiKey !== undefined || userId !== undefined) {
      this.baseUrl = (baseUrl ?? '').replace(/\/$/, '');
      this.apiKey = apiKey ?? '';
      this.userId = userId ?? '';
      if (!this.baseUrl || !this.apiKey || !this.userId) {
        throw new ConfigError(
          'GEEK_API_URL, GEEK_BACKEND_API_KEY, and GEEK_USER_ID are required',
        );
      }
      return;
    }
    const required = requireGeekApiEnv();
    this.baseUrl = required.baseUrl;
    this.apiKey = required.apiKey;
    this.userId = required.userId;
  }

  /**
   * Whether GeekAPI still holds this run.
   *
   * Deliberately not routed through request(): that throws a PersistenceError
   * with the status folded into a message string, and deciding whether to
   * delete local data by matching on message text is exactly the kind of
   * inference this codebase keeps getting burned by. Everything except a 404 that
   * GeekAPI itself produced - transport failure, 5xx, an auth problem, a proxy
   * page - is unknown, and a caller must never treat unknown as gone.
   *
   * "An explicit 404 is absence" was the rule until 2026-09-30 and it cost 603
   * pages in one minute. Railway's edge answers 404 with
   * {"status":"error","code":404,"message":"Application not found","request_id":...}
   * when the application is not running, which is what a redeploy looks like from
   * out here. Three finished crawls - parseur 180 pages, quickbooks 81,
   * zoneandco 342 - read that as "the run was deleted" and purged themselves.
   * See classify404.
   */
  async runPresence(runId: string): Promise<RunPresence> {
    let res: Response;
    try {
      res = await fetch(
        `${this.baseUrl}/api/geek-crawler/crawls/${encodeURIComponent(runId)}`,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'X-API-Key': this.apiKey,
            'X-Geek-User-Id': this.userId,
          },
        },
      );
    } catch (err) {
      return {
        kind: 'unknown',
        reason: `transport: ${describeTransportError(err)}`,
      };
    }
    if (res.ok) {
      // The status rides along because the orphan pass must not delete a run
      // GeekAPI shows complete. A body without one is still presence, but the
      // status is unknown and says so.
      let status: string | null = null;
      try {
        const body = (await res.json()) as unknown;
        if (typeof body === 'object' && body !== null) {
          const value = (body as Record<string, unknown>).status;
          if (typeof value === 'string') status = value;
        }
      } catch {
        status = null;
      }
      return { kind: 'present', status };
    }
    if (res.status === 404) return await classify404(res);
    return { kind: 'unknown', reason: `HTTP ${res.status}` };
  }

  /**
   * Send a request, and send it once more if GeekAPI did not answer for itself.
   *
   * Retried: a transport failure, a 5xx, a 404 in a proxy's shape (PersistenceError.unreachable).
   * Not retried: an answer in GeekAPI's own shape, which is its judgement and would be the same
   * again; and any request sent with `retry: false` (createRun). Every attempt is logged, and a
   * failure after the retry names both attempts.
   */
  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options?: { retry?: boolean },
  ): Promise<T> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    let first: PersistenceError;
    try {
      return await this.send<T>(method, path, payload, 1);
    } catch (err) {
      if (!(err instanceof PersistenceError) || !err.unreachable || options?.retry === false) {
        throw err;
      }
      first = err;
    }
    // Logged before the wait, so a run log read while the crawler is paused says why it is.
    console.warn(
      JSON.stringify({
        event: 'save_retry',
        method,
        path,
        attempt: 1,
        failure: first.message.slice(0, 500),
        retryInMs: this.retryDelayMs,
      }),
    );
    await sleep(this.retryDelayMs);
    try {
      const result = await this.send<T>(method, path, payload, 2);
      console.info(JSON.stringify({ event: 'save_retry_succeeded', method, path, attempt: 2 }));
      return result;
    } catch (err) {
      const second =
        err instanceof PersistenceError
          ? err
          : new PersistenceError(err instanceof Error ? err.message : String(err), {
              cause: err,
              attempts: 2,
            });
      const prefix = `${method} ${path} → `;
      const secondDetail = second.message.startsWith(prefix)
        ? second.message.slice(prefix.length)
        : second.message;
      const message = `${first.message}; sent once more after ${this.retryDelayMs}ms → ${secondDetail}`;
      console.error(
        JSON.stringify({
          event: 'save_retry_failed',
          method,
          path,
          attempt: 2,
          failure: secondDetail.slice(0, 500),
        }),
      );
      throw new PersistenceError(message, {
        cause: second,
        unreachable: second.unreachable,
        status: second.status,
        attempts: 2,
      });
    }
  }

  /** One send. The error it raises says whether GeekAPI answered, with what status, and which attempt this was. */
  private async send<T>(
    method: string,
    path: string,
    payload: string | undefined,
    attempt: number,
  ): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          Accept: 'application/json',
          'X-API-Key': this.apiKey,
          'X-Geek-User-Id': this.userId,
        },
        body: payload,
      });
    } catch (err) {
      // The cause chain, not the message: the message is "fetch failed" whatever happened.
      const detail = describeTransportError(err);
      // Never reached the sink at all. Says nothing about the run.
      throw new PersistenceError(`${method} ${path} → transport: ${detail.slice(0, 500)}`, {
        cause: err,
        unreachable: true,
        status: null,
        attempts: attempt,
      });
    }
    const text = await res.text();
    if (!res.ok) {
      throw new PersistenceError(formatIngestFailure(method, path, res.status, text), {
        unreachable: !answeredByGeekApi(res, text),
        status: res.status,
        attempts: attempt,
        body: text,
      });
    }
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch (err) {
      throw new PersistenceError(
        `${method} ${path} → invalid JSON acknowledgment: ${text.slice(0, 200)}`,
        { cause: err, status: res.status, attempts: attempt },
      );
    }
  }

  /**
   * Create the run. One attempt, one schema, and never sent twice: a create that landed and lost
   * its acknowledgment would start a second staging run beside the first, which is the stranded
   * row this client's retry exists to prevent. A create that failed leaves nothing behind, and the
   * operator queues the crawl again.
   *
   * This is the only ingest response that wraps the run: `{ run, seedsAccepted, rejected }`.
   * `patchRun` returns the snapshot flat. The envelope is read here, once, so nothing downstream
   * has to guess which shape it holds.
   *
   * A seed the server rejected is not a crawlable run — it would fetch nothing and report
   * complete — so a short seed acceptance fails the run here rather than at the first empty batch.
   *
   * A news run (CrawlTypes.News) carries its `newsBatchId` and `newsSource` and no other type does. GeekAPI answers 409 when
   * a news run already holds the seed URL; that answer is returned as `{ kind: 'duplicate', runId }`, not thrown, and nothing is
   * created. Any other 409, and every other refusal, is thrown as before.
   */
  async createRun(input: {
    crawlType: string;
    seeds: string[];
    newsBatchId?: string;
    newsSource?: NewsSource;
  }): Promise<CreateRunOutcome> {
    const isNews = input.crawlType === CrawlTypes.News;
    if (isNews && (!input.newsBatchId || !input.newsSource)) {
      throw new Error('A news run is created with its newsBatchId and newsSource; one was not given.');
    }
    if (!isNews && (input.newsBatchId !== undefined || input.newsSource !== undefined)) {
      throw new Error(`newsBatchId and newsSource belong to a news run only, not to ${input.crawlType}.`);
    }

    let ack: {
      run?: ApiRunSnapshot;
      seedsAccepted?: number;
      rejected?: Array<{ url?: string; reason?: string }>;
    };
    try {
      ack = await this.request<{
        run?: ApiRunSnapshot;
        seedsAccepted?: number;
        rejected?: Array<{ url?: string; reason?: string }>;
      }>(
        'POST',
        '/api/geek-crawler/ingest/runs',
        isNews
          ? {
              crawlType: input.crawlType,
              seeds: input.seeds,
              newsBatchId: input.newsBatchId,
              newsSource: input.newsSource,
            }
          : {
              crawlType: input.crawlType,
              seeds: input.seeds,
            },
        { retry: false },
      );
    } catch (err) {
      const existing = isNews ? duplicateNewsRunId(err) : null;
      if (existing) return { kind: 'duplicate', runId: existing };
      throw err;
    }

    const run = ack?.run;
    const runId = typeof run?.runId === 'string' ? run.runId.trim() : '';
    if (!run || !runId) {
      throw new PersistenceError('runs acknowledgment missing run.runId');
    }
    if (ack.seedsAccepted !== input.seeds.length) {
      const rejected = Array.isArray(ack.rejected)
        ? ack.rejected
            .map((r) => `${r?.url ?? '?'}: ${r?.reason ?? 'rejected'}`)
            .join('; ')
            .slice(0, 300)
        : '';
      throw new PersistenceError(
        `runs accepted ${ack.seedsAccepted ?? 0} of ${input.seeds.length} seeds${rejected ? ` — ${rejected}` : ''}`,
      );
    }

    return {
      kind: 'created',
      runId,
      crawlType: run.crawlType,
      status: run.status,
      seedUrls: run.seedUrls,
    };
  }

  patchRun(
    runId: string,
    patch: {
      status?: string;
      errorSummary?: string | null;
      hostProgressJson?: string | null;
      startedAtUtc?: string | null;
      completedAtUtc?: string | null;
      contentReadyAt?: string | null;
      clearContentReadyAt?: boolean;
      /**
       * Completion report. Sent only on a terminal transition.
       *
       * This crawler is the only component that sees each fetch, so its classification of why a
       * page did not become corpus is the authoritative one. It was written to local disk and never
       * transmitted, leaving GeekAPI to re-derive a cruder count from whatever arrived in a batch —
       * so "2,000 pages did not make it, why?" had no answer on the server at all.
       */
      report?: CrawlReport;
    },
  ): Promise<ApiRunSnapshot> {
    return this.request<ApiRunSnapshot>('PATCH', `/api/geek-crawler/ingest/runs/${runId}`, patch);
  }

  async createPagesBatch(runId: string, pages: IngestPageInput[]): Promise<CreatedPage[]> {
    if (pages.length === 0) {
      throw new PersistenceError('pages/batch must not be called with an empty pages array');
    }
    if (pages.length > MAX_PAGES_PER_BATCH) {
      throw new PersistenceError(
        `pages/batch size ${pages.length} exceeds atomic max ${MAX_PAGES_PER_BATCH}`,
      );
    }

    const prepared: IngestPageInput[] = [];
    for (const page of pages) {
      const omit = applyHtmlOmit(page);
      if (!omit.fits) {
        throw new PersistenceError(
          `pages/batch page_document_too_large url=${page.url} estimatedBytes=${omit.estimatedBytes} max=${MAX_PAGE_DOCUMENT_BYTES}`,
        );
      }
      if (omit.htmlOmittedBytes > 0) {
        console.info(
          JSON.stringify({
            event: 'ingest_html_omitted',
            runId,
            url: page.url,
            htmlOmittedBytes: omit.htmlOmittedBytes,
            estimatedBytes: omit.estimatedBytes,
          }),
        );
      }
      prepared.push({ ...page, html: omit.html });
    }

    const body = { pages: prepared };
    const bodyBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
    if (bodyBytes > MAX_BATCH_BODY_BYTES) {
      throw new PersistenceError(
        `pages/batch body ${bodyBytes} exceeds max ${MAX_BATCH_BODY_BYTES} (split before network)`,
      );
    }

    const result = await this.request<{
      pages?: Array<{ url?: string; pageId?: string }>;
    }>('POST', `/api/geek-crawler/ingest/runs/${runId}/pages/batch`, body);

    if (!result || !Array.isArray(result.pages)) {
      throw new PersistenceError('pages/batch acknowledgment missing pages array');
    }
    if (result.pages.length !== pages.length) {
      throw new PersistenceError(
        `pages/batch acknowledgment length ${result.pages.length} !== submitted ${pages.length}`,
      );
    }
    return result.pages.map((p, i) => {
      const pageId = typeof p.pageId === 'string' ? p.pageId.trim() : '';
      const url = typeof p.url === 'string' ? p.url : pages[i]!.url;
      if (!pageId) {
        throw new PersistenceError(`pages/batch acknowledgment missing pageId at index ${i}`);
      }
      return { url, pageId };
    });
  }

  async createLinksBatch(
    runId: string,
    links: Array<{
      pageId: string;
      fromUrl: string;
      linkUrl: string;
      isSameOrigin: boolean;
    }>,
  ): Promise<number> {
    if (links.length === 0) return 0;
    if (links.length > MAX_LINKS_PER_BATCH) {
      throw new PersistenceError(
        `links/batch size ${links.length} exceeds max ${MAX_LINKS_PER_BATCH}`,
      );
    }
    const body = { links };
    // The count cap is calibrated against this ceiling, not instead of it. Raising the
    // count without checking bytes only moves the failure: 10,000 links of ordinary
    // length is ~1.8 MiB, but 10,000 carrying long query strings can pass the count
    // check and still exceed what the server will accept, which surfaces as an opaque
    // transport error rather than a stated limit.
    const bodyBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
    if (bodyBytes > MAX_BATCH_BODY_BYTES) {
      throw new PersistenceError(
        `links/batch body ${bodyBytes} exceeds max ${MAX_BATCH_BODY_BYTES} ` +
          `(${links.length} links)`,
      );
    }
    const result = await this.request<{ count?: number }>(
      'POST',
      `/api/geek-crawler/ingest/runs/${runId}/links/batch`,
      body,
    );
    if (!result || typeof result.count !== 'number' || !Number.isFinite(result.count)) {
      throw new PersistenceError('links/batch acknowledgment missing numeric count');
    }
    if (result.count !== links.length) {
      throw new PersistenceError(
        `links/batch count ${result.count} !== submitted ${links.length}`,
      );
    }
    return result.count;
  }

  /**
   * Delete a run and its pages and links. Sent once more if it failed in transit, like any save.
   * Requires `DELETE /api/geek-crawler/ingest/runs/{runId}` on GeekAPI.
   *
   * A run GeekAPI itself says it does not hold is gone, and a delete of it is done: GeekAPI purges a
   * run's vectors before it deletes its rows, so a run it no longer holds has had both, and there is
   * nothing left on the server for this delete to do. That is read from GeekAPI's own 404 on either
   * attempt. On the second it is the first delete having landed and lost its acknowledgment. On the
   * first it is a run gone some other way: ramp.com 4563f7ec was retired on the server when its
   * re-crawl of 2026-10-08 committed, and its local record said running until 2026-10-24 because
   * every delete of it, by the operator and by the orphan pass at each startup, was refused here on
   * that 404. Only GeekAPI's own 404 is read this way; a proxy's 404 is unreachable and still an error.
   *
   * The server reports what it purged as booleans, not row counts. Reporting counts it never sent
   * meant every delete claimed "0 pages, 0 links" no matter what it removed.
   */
  async deleteRun(
    runId: string,
  ): Promise<{ vectorsPurged: boolean; crawlDataDeleted: boolean }> {
    let result: { vectorsPurged?: boolean; crawlDataDeleted?: boolean } | undefined;
    try {
      result = await this.request<{
        vectorsPurged?: boolean;
        crawlDataDeleted?: boolean;
      }>('DELETE', `/api/geek-crawler/ingest/runs/${runId}`, undefined);
    } catch (err) {
      if (err instanceof PersistenceError && err.status === 404 && !err.unreachable) {
        console.info(
          JSON.stringify({
            event: 'delete_run_absent',
            runId,
            attempts: err.attempts,
            detail:
              err.attempts === 2
                ? 'GeekAPI no longer holds the run: the first delete landed and its answer was lost'
                : 'GeekAPI does not hold the run: nothing is left on the server to delete',
          }),
        );
        return { vectorsPurged: true, crawlDataDeleted: true };
      }
      throw err;
    }

    if (typeof result?.crawlDataDeleted !== 'boolean') {
      throw new PersistenceError('delete acknowledgment missing crawlDataDeleted');
    }
    return {
      vectorsPurged: result.vectorsPurged === true,
      crawlDataDeleted: result.crawlDataDeleted,
    };
  }
}

/** GeekAPI is required — never returns null. */
export function createGeekApiClient(): GeekApiClient {
  return new GeekApiClient();
}

/**
 * The run a news create was refused for, when GeekAPI refused it with 409 in its own shape and named the run (`runId` at the top
 * of its problem+json). Null for any other error: a 409 without it is still an error.
 */
function duplicateNewsRunId(err: unknown): string | null {
  if (!(err instanceof PersistenceError) || err.status !== 409 || err.unreachable || err.body === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(err.body);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const runId = (parsed as Record<string, unknown>).runId;
  return typeof runId === 'string' && runId.trim() ? runId.trim() : null;
}

function formatIngestFailure(
  method: string,
  path: string,
  status: number,
  text: string,
): string {
  const snippet = text.slice(0, 500);
  try {
    const parsed = JSON.parse(text) as {
      error?: { code?: string; message?: string; requestId?: string };
    };
    const err = parsed?.error;
    if (err && typeof err === 'object') {
      const parts = [
        `${method} ${path} → ${status}`,
        err.code ? `code=${err.code}` : null,
        err.requestId ? `requestId=${err.requestId}` : null,
        err.message ?? snippet,
      ].filter(Boolean);
      return parts.join(': ');
    }
  } catch {
    // not JSON — fall through
  }
  return `${method} ${path} → ${status}: ${snippet}`;
}

/** Exported for tests / preflight callers. */
export { applyHtmlOmit, estimatePageDocumentBytes };
