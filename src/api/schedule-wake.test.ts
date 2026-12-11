import assert from 'node:assert/strict';
import test from 'node:test';
import {
  handleWakeCrawlSchedule,
  startScheduleWakeSubscriber,
  type MinimalHubSocket,
  type WakeCrawlSchedulePayload,
  type WakeDispatchOutcome,
} from './schedule-wake.js';
import type { StartCrawlOptions } from '../crawl/orchestrator.js';
import { computeSeedKey, normalizeSeeds } from '../storage/seed-key.js';

const RS = '\u001e';

class FakeHubSocket implements MinimalHubSocket {
  public readonly sent: string[] = [];
  public closed = false;
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.emit('close', {});
  }

  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  emit(type: string, event: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
}

const publicDns = async () => [{ address: '93.184.216.34', family: 4 as const }];

test('schedule-wake negotiates with X-API-Key, joins ScheduleWake, answers pings, and dispatches WakeCrawlSchedule', async () => {
  const fetchCalls: Array<{ url: string; apiKey: string | null }> = [];
  const sockets: Array<{ url: string; headers: Record<string, string>; socket: FakeHubSocket }> = [];
  const crawlCalls: StartCrawlOptions[] = [];
  const outcomes: WakeDispatchOutcome[] = [];

  const inFlightSlots = new Map<string, string>();
  const handle = startScheduleWakeSubscriber({
    geekApiUrl: 'https://api.geekatyourspot.com',
    apiKey: 'secret-crawler-key',
    dataDir: '/tmp/crawler-test-data',
    inFlightSlots,
    ssrfOptions: { allowLoopback: false, resolveHost: publicDns },
    fetchFn: async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      fetchCalls.push({ url, apiKey: headers.get('X-API-Key') });
      return new Response(JSON.stringify({ connectionToken: 'tok-123' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    socketFactory: (url, headers) => {
      const socket = new FakeHubSocket();
      sockets.push({ url, headers, socket });
      return socket;
    },
    runCrawl: async (opts) => {
      crawlCalls.push(opts);
      return {
        runId: 'run-wake-1',
        pagesSaved: 12,
        linksSaved: 40,
        pagesRejectedLocale: 0,
        pagesRejectedChallenge: 0,
        pagesRejectedExtractEmpty: 0,
        pagesRejectedRobots: 0,
        pagesRejectedRequestFailed: 0,
        duplicatePagesSkipped: 0,
        dataDir: opts.dataDir ?? '/tmp/crawler-test-data',
        persistMode: 'geekapi',
      };
    },
    report: () => {},
    warn: () => {},
    onWakeOutcome: (_payload, outcome) => outcomes.push(outcome),
  });

  await new Promise((r) => setImmediate(r));
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0]!.url, 'https://api.geekatyourspot.com/hubs/geek-crawler-realtime/negotiate?negotiateVersion=1');
  assert.equal(fetchCalls[0]!.apiKey, 'secret-crawler-key');

  assert.equal(sockets.length, 1);
  assert.equal(sockets[0]!.url, 'wss://api.geekatyourspot.com/hubs/geek-crawler-realtime?id=tok-123');
  assert.equal(sockets[0]!.headers['X-API-Key'], 'secret-crawler-key');

  const sock = sockets[0]!.socket;
  sock.emit('open', {});
  assert.equal(sock.sent[0], JSON.stringify({ protocol: 'json', version: 1 }) + RS);

  // Handshake ack triggers JoinScheduleWake
  sock.emit('message', { data: '{}' + RS });
  assert.equal(sock.sent[1], JSON.stringify({ type: 1, target: 'JoinScheduleWake', arguments: [] }) + RS);

  // Ping frame answered with Ping
  sock.emit('message', { data: JSON.stringify({ type: 6 }) + RS });
  assert.equal(sock.sent[2], JSON.stringify({ type: 6 }) + RS);

  // Server pushes WakeCrawlSchedule
  const wake: WakeCrawlSchedulePayload = {
    scheduleId: 'sched-1',
    ownerUserId: 'owner-1',
    crawlType: 'partner',
    seedUrl: 'https://geekatyourspot.com',
    maxPages: 150,
    triggeredAtUtc: '2026-12-11T18:00:00Z',
  };
  sock.emit('message', {
    data: JSON.stringify({ type: 1, target: 'WakeCrawlSchedule', arguments: [wake] }) + RS,
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(crawlCalls.length, 1);
  assert.deepEqual(crawlCalls[0]!.seeds, ['https://geekatyourspot.com']);
  assert.equal(crawlCalls[0]!.crawlType, 'partner');
  assert.equal(crawlCalls[0]!.maxRequestsPerCrawl, 150);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0]!.kind, 'started');
  assert.equal(inFlightSlots.size, 0);

  handle.stop();
  assert.equal(handle.stopped, true);
});

test('handleWakeCrawlSchedule refuses SSRF private/loopback URLs without starting a crawl', async () => {
  let crawlCalls = 0;
  const outcome = await handleWakeCrawlSchedule(
    {
      scheduleId: 'sched-ssrf',
      ownerUserId: 'owner-1',
      crawlType: 'competitors',
      seedUrl: 'http://169.254.169.254/latest/meta-data',
      triggeredAtUtc: '2026-12-11T18:00:00Z',
    },
    {
      dataDir: '/tmp/crawler-test-data',
      inFlightSlots: new Map(),
      ssrfOptions: { allowLoopback: false },
      runCrawl: async () => {
        crawlCalls++;
        throw new Error('must not be called');
      },
      report: () => {},
      warn: () => {},
    },
  );

  assert.equal(outcome.kind, 'refused');
  assert.equal(crawlCalls, 0);
});

test('handleWakeCrawlSchedule refuses duplicate slot wake when slot is already in flight without retrying', async () => {
  const seedUrl = 'https://example.com';
  const slotKey = `partner:${computeSeedKey(normalizeSeeds([seedUrl]))}`;
  const inFlightSlots = new Map<string, string>([[slotKey, 'existing-run-99']]);

  let crawlCalls = 0;
  const outcome = await handleWakeCrawlSchedule(
    {
      scheduleId: 'sched-dup',
      ownerUserId: 'owner-1',
      crawlType: 'partner',
      seedUrl,
      triggeredAtUtc: '2026-12-11T18:00:00Z',
    },
    {
      dataDir: '/tmp/crawler-test-data',
      inFlightSlots,
      ssrfOptions: { allowLoopback: false, resolveHost: publicDns },
      runCrawl: async () => {
        crawlCalls++;
        throw new Error('must not be called');
      },
      report: () => {},
      warn: () => {},
    },
  );

  assert.equal(outcome.kind, 'conflict_in_flight');
  assert.equal(crawlCalls, 0);
  // Existing slot holder stays untouched
  assert.equal(inFlightSlots.get(slotKey), 'existing-run-99');
});

test('schedule-wake stops immediately on 401/403 without reconnecting', async () => {
  for (const status of [401, 403]) {
    let attempts = 0;
    let stoppedStatus: number | null = null;
    const handle = startScheduleWakeSubscriber({
      geekApiUrl: 'https://api.geekatyourspot.com',
      apiKey: 'bad-key',
      dataDir: '/tmp/crawler-test-data',
      inFlightSlots: new Map(),
      reconnectDelaysMs: [5],
      fetchFn: async () => {
        attempts++;
        return new Response('refused', { status });
      },
      report: () => {},
      warn: () => {},
      onAuthStopped: (s) => {
        stoppedStatus = s;
      },
    });

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(attempts, 1);
    assert.equal(stoppedStatus, status);
    assert.equal(handle.stopped, true);
  }
});
