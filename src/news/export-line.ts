import type { NewsSource } from '../storage/geek-api-client.js';

/**
 * One line of Geek-News-Aggregator's `export --topic <topic> --since <iso>`: a verified article, the collection run that found
 * it, and the source the aggregator proved. The shape is the aggregator's contract (its ExportLine, camelCase), not this repo's.
 *
 * `collectionRunId` is the batch: GeekAPI stores it on every news run the batch creates, so the batch can be found again.
 */
export type ExportedArticle = {
  topic: string;
  collectionRunId: string;
  /** The article's resolved address. The news run's seed. */
  url: string;
  source: NewsSource;
};

export type ExportLineResult = { ok: true; article: ExportedArticle } | { ok: false; reason: string };

/** Raised inside the parser for the first field that does not match; never escapes parseExportLine. */
class MalformedLine extends Error {}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Validates one export line. A line that is not JSON, or lacks a field the news run needs, is reported with the field and
 * skipped by the caller; it never aborts the batch. A field that is optional in the source (a publisher's url) is left out of
 * the result, not filled in.
 */
export function parseExportLine(line: string): ExportLineResult {
  try {
    return { ok: true, article: parseArticle(line) };
  } catch (err) {
    if (err instanceof MalformedLine) return { ok: false, reason: err.message };
    throw err;
  }
}

function parseArticle(line: string): ExportedArticle {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    throw new MalformedLine('not JSON');
  }
  const root = objectAt(json, 'line');
  const topic = textAt(root, 'topic', 'line');
  const collectionRunId = guidAt(root, 'collectionRunId', 'line');

  const article = objectAt(root.article, 'article');
  const url = httpUrlAt(article, 'url', 'article');
  const aggregatorArticleId = guidAt(article, 'aggregatorArticleId', 'article');

  const source = objectAt(article.source, 'article.source');
  const publisher = objectAt(source.publisher, 'article.source.publisher');
  const publisherUrl = optionalTextAt(publisher, 'url', 'article.source.publisher');

  const datePublished = textAt(source, 'datePublished', 'article.source');
  if (Number.isNaN(Date.parse(datePublished))) {
    throw new MalformedLine('article.source.datePublished is not a date');
  }

  return {
    topic,
    collectionRunId,
    url,
    source: {
      aggregatorArticleId,
      schemaType: textAt(source, 'schemaType', 'article.source'),
      headline: textAt(source, 'headline', 'article.source'),
      datePublished,
      authors: stringArrayAt(source, 'authors', 'article.source'),
      publisher: {
        name: textAt(publisher, 'name', 'article.source.publisher'),
        ...(publisherUrl === undefined ? {} : { url: publisherUrl }),
      },
    },
  };
}

function objectAt(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new MalformedLine(`${where} is not an object`);
  }
  return value as Record<string, unknown>;
}

function textAt(record: Record<string, unknown>, key: string, where: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new MalformedLine(`${where}.${key} is missing or empty`);
  }
  return value.trim();
}

/** A field that may be absent or null in the source. Absent and null are both "not published" and read as undefined. */
function optionalTextAt(record: Record<string, unknown>, key: string, where: string): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new MalformedLine(`${where}.${key} is not text`);
  return value.trim() === '' ? undefined : value.trim();
}

function guidAt(record: Record<string, unknown>, key: string, where: string): string {
  const value = textAt(record, key, where);
  if (!GUID.test(value)) throw new MalformedLine(`${where}.${key} is not a GUID`);
  return value;
}

function httpUrlAt(record: Record<string, unknown>, key: string, where: string): string {
  const value = textAt(record, key, where);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new MalformedLine(`${where}.${key} is not a URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new MalformedLine(`${where}.${key} is not an http(s) URL`);
  }
  return value;
}

function stringArrayAt(record: Record<string, unknown>, key: string, where: string): string[] {
  const value = record[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new MalformedLine(`${where}.${key} is not a list of names`);
  }
  return (value as string[]).map((name) => name.trim()).filter((name) => name !== '');
}
