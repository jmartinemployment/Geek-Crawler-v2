import { isPrepareDuplicate, isPrepareFailure, startCrawl, type StartCrawlOptions } from '../crawl/orchestrator.js';
import { assertSafeUrl, type SafeUrlOptions } from '../crawl/ssrf.js';
import { CRAWL_TYPE_VALUES, CrawlTypes } from '../crawl/types.js';
import { computeSeedKey, normalizeSeeds } from '../storage/seed-key.js';

const RECORD_SEPARATOR = '\u001e';
const RECONNECT_DELAYS_MS = [1_000, 3_000, 10_000, 30_000];

export interface WakeCrawlSchedulePayload {
  scheduleId: string;
  ownerUserId: string;
  crawlType: string;
  seedUrl: string;
  maxPages?: number | null;
  triggeredAtUtc: string;
}

export interface MinimalHubSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void): void;
}

export type HubSocketFactory = (url: string, headers: Record<string, string>) => MinimalHubSocket;

export type WakeDispatchOutcome =
  | { kind: 'started'; runId?: string }
  | { kind: 'conflict_in_flight'; slotKey: string; holder: string }
  | { kind: 'refused'; reason: string }
  | { kind: 'failed'; reason: string };

export interface ScheduleWakeSubscriberOptions {
  geekApiUrl: string;
  apiKey: string;
  dataDir: string;
  inFlightSlots: Map<string, string>;
  fetchFn?: typeof fetch;
  socketFactory?: HubSocketFactory;
  ssrfOptions?: SafeUrlOptions;
  runCrawl?: (opts: StartCrawlOptions) => ReturnType<typeof startCrawl>;
  reconnectDelaysMs?: readonly number[];
  report?: (message: string) => void;
  warn?: (message: string) => void;
  onAuthStopped?: (status: number, reason: string) => void;
  onWakeOutcome?: (payload: WakeCrawlSchedulePayload, outcome: WakeDispatchOutcome) => void;
}

export interface ScheduleWakeSubscriberHandle {
  stop(): void;
  readonly stopped: boolean;
}

function defaultSocketFactory(url: string, headers: Record<string, string>): MinimalHubSocket {
  // Node 24+ native WebSocket (Undici) accepts custom upgrade headers via the second init argument.
  const Ctor = WebSocket as unknown as new (u: string, opts?: { headers?: Record<string, string> }) => MinimalHubSocket;
  return new Ctor(url, { headers });
}

function toWebSocketUrl(httpBase: string, connectionToken: string): string {
  const base = httpBase.replace(/\/+$/, '');
  const wsBase = base.startsWith('https://')
    ? 'wss://' + base.slice('https://'.length)
    : base.startsWith('http://')
      ? 'ws://' + base.slice('http://'.length)
      : base;
  return `${wsBase}/hubs/geek-crawler-realtime?id=${encodeURIComponent(connectionToken)}`;
}

function isValidWakePayload(value: unknown): value is WakeCrawlSchedulePayload {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.scheduleId === 'string' &&
    v.scheduleId.trim().length > 0 &&
    typeof v.crawlType === 'string' &&
    v.crawlType.trim().length > 0 &&
    typeof v.seedUrl === 'string' &&
    v.seedUrl.trim().length > 0
  );
}

/**
 * Handles a single WakeCrawlSchedule event pushed from GeekAPI:
 * validates crawlType, enforces SSRF admission, checks shared in-flight slot lock (no retries),
 * and invokes startCrawl for the single seed URL.
 */
export async function handleWakeCrawlSchedule(
  payload: WakeCrawlSchedulePayload,
  opts: Pick<
    ScheduleWakeSubscriberOptions,
    'dataDir' | 'inFlightSlots' | 'ssrfOptions' | 'runCrawl' | 'report' | 'warn'
  >,
): Promise<WakeDispatchOutcome> {
  const report = opts.report ?? ((msg) => console.log(msg));
  const warn = opts.warn ?? ((msg) => console.error(msg));
  const runCrawl = opts.runCrawl ?? startCrawl;

  const crawlType = payload.crawlType.trim().toLowerCase();
  if (!(CRAWL_TYPE_VALUES as readonly string[]).includes(crawlType) || crawlType === CrawlTypes.News) {
    const reason = `Unsupported wake crawlType "${payload.crawlType}" for schedule ${payload.scheduleId}.`;
    warn(`schedule-wake: ${reason}`);
    return { kind: 'refused', reason };
  }

  const seedUrl = payload.seedUrl.trim();
  try {
    await assertSafeUrl(seedUrl, opts.ssrfOptions);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    warn(`schedule-wake: SSRF refused seed "${seedUrl}" for schedule ${payload.scheduleId}: ${reason}`);
    return { kind: 'refused', reason };
  }

  const normalized = normalizeSeeds([seedUrl]);
  if (normalized.length !== 1) {
    const reason = `Seed URL "${seedUrl}" could not be normalized.`;
    warn(`schedule-wake: ${reason}`);
    return { kind: 'refused', reason };
  }

  const slotKey = `${crawlType}:${computeSeedKey(normalized)}`;
  const existingHolder = opts.inFlightSlots.get(slotKey);
  if (existingHolder) {
    report(
      `schedule-wake: slot ${slotKey} is already in flight (${existingHolder}); refusing duplicate wake for schedule ${payload.scheduleId} without retry.`,
    );
    return { kind: 'conflict_in_flight', slotKey, holder: existingHolder };
  }

  opts.inFlightSlots.set(slotKey, `wake:${payload.scheduleId}`);
  try {
    const maxPages =
      typeof payload.maxPages === 'number' && Number.isFinite(payload.maxPages) && payload.maxPages > 0
        ? Math.floor(payload.maxPages)
        : undefined;

    report(`schedule-wake: starting ${crawlType} crawl for ${seedUrl} (schedule ${payload.scheduleId})`);
    const result = await runCrawl({
      seeds: [seedUrl],
      crawlType,
      dataDir: opts.dataDir,
      maxRequestsPerCrawl: maxPages,
    });

    if (isPrepareDuplicate(result)) {
      report(`schedule-wake: GeekAPI already holds run ${result.runId} for ${seedUrl}; skipping without retry.`);
      return { kind: 'conflict_in_flight', slotKey, holder: result.runId };
    }
    if (isPrepareFailure(result)) {
      warn(`schedule-wake: crawl failed for ${seedUrl} (run ${result.runId}): ${result.failure}`);
      return { kind: 'failed', reason: result.failure };
    }

    report(
      `schedule-wake: completed crawl ${result.runId} for ${seedUrl} (${result.pagesSaved} pages saved).`,
    );
    return { kind: 'started', runId: result.runId };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    warn(`schedule-wake: crawl threw for ${seedUrl} (schedule ${payload.scheduleId}): ${reason}`);
    return { kind: 'failed', reason };
  } finally {
    opts.inFlightSlots.delete(slotKey);
  }
}

/**
 * Event-driven SignalR subscriber connecting Geek-Crawler-v2 to GeekAPI's `/hubs/geek-crawler-realtime`.
 * Zero polling: waits for server-pushed `WakeCrawlSchedule` messages and stops immediately on 401/403.
 */
export function startScheduleWakeSubscriber(
  options: ScheduleWakeSubscriberOptions,
): ScheduleWakeSubscriberHandle {
  const fetchFn = options.fetchFn ?? fetch;
  const socketFactory = options.socketFactory ?? defaultSocketFactory;
  const delays = options.reconnectDelaysMs ?? RECONNECT_DELAYS_MS;
  const report = options.report ?? ((msg) => console.log(msg));
  const warn = options.warn ?? ((msg) => console.error(msg));

  const apiBase = options.geekApiUrl.trim().replace(/\/+$/, '');
  const apiKey = options.apiKey.trim();

  let stopped = false;
  let activeSocket: MinimalHubSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;

  const stopInternal = (reason?: string) => {
    if (stopped) return;
    stopped = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (activeSocket) {
      try {
        activeSocket.close(1000, reason ?? 'stopped');
      } catch {
        // Ignore close errors during shutdown.
      }
      activeSocket = null;
    }
  };

  const scheduleReconnect = () => {
    if (stopped) return;
    const delayMs = delays[Math.min(reconnectAttempt, delays.length - 1)] ?? 30_000;
    reconnectAttempt += 1;
    // One-shot reconnect timer after an unexpected transport drop (never polling).
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delayMs);
    if (typeof reconnectTimer === 'object' && 'unref' in reconnectTimer && typeof reconnectTimer.unref === 'function') {
      reconnectTimer.unref();
    }
  };

  const connect = async (): Promise<void> => {
    if (stopped) return;
    const headers = { 'X-API-Key': apiKey };
    const negotiateUrl = `${apiBase}/hubs/geek-crawler-realtime/negotiate?negotiateVersion=1`;

    let connectionToken: string;
    try {
      const res = await fetchFn(negotiateUrl, {
        method: 'POST',
        headers,
      });

      if (res.status === 401 || res.status === 403) {
        const reason = `SignalR schedule-wake refused with HTTP ${res.status}; stopping permanently.`;
        warn(`schedule-wake: ${reason}`);
        stopInternal(`http-${res.status}`);
        options.onAuthStopped?.(res.status, reason);
        return;
      }

      if (!res.ok) {
        warn(`schedule-wake: negotiate failed with HTTP ${res.status}; reconnecting after backoff.`);
        scheduleReconnect();
        return;
      }

      const json = (await res.json()) as { connectionToken?: string; connectionId?: string };
      const token = json.connectionToken ?? json.connectionId;
      if (!token) {
        warn('schedule-wake: negotiate response lacked connectionToken; reconnecting after backoff.');
        scheduleReconnect();
        return;
      }
      connectionToken = token;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      warn(`schedule-wake: negotiate error (${message}); reconnecting after backoff.`);
      scheduleReconnect();
      return;
    }

    if (stopped) return;

    const wsUrl = toWebSocketUrl(apiBase, connectionToken);
    let handshakeComplete = false;
    let buffer = '';
    const socket = socketFactory(wsUrl, headers);
    activeSocket = socket;

    socket.addEventListener('open', () => {
      if (stopped) {
        socket.close(1000, 'stopped');
        return;
      }
      socket.send(JSON.stringify({ protocol: 'json', version: 1 }) + RECORD_SEPARATOR);
    });

    socket.addEventListener('message', (event) => {
      const raw = typeof (event as { data?: unknown })?.data === 'string'
        ? (event as { data: string }).data
        : String((event as { data?: unknown })?.data ?? '');
      buffer += raw;
      const frames = buffer.split(RECORD_SEPARATOR);
      buffer = frames.pop() ?? '';

      for (const frame of frames) {
        if (!frame.trim()) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(frame) as Record<string, unknown>;
        } catch {
          continue;
        }

        if (!handshakeComplete) {
          if (typeof msg.error === 'string' && msg.error.length > 0) {
            warn(`schedule-wake: SignalR handshake refused: ${msg.error}`);
            socket.close(1008, 'handshake-error');
            return;
          }
          handshakeComplete = true;
          reconnectAttempt = 0;
          socket.send(
            JSON.stringify({ type: 1, target: 'JoinScheduleWake', arguments: [] }) + RECORD_SEPARATOR,
          );
          report(`schedule-wake: connected to ${apiBase}/hubs/geek-crawler-realtime`);
          continue;
        }

        // Type 6 = SignalR Ping; reply with Ping to keep the push socket alive.
        if (msg.type === 6) {
          socket.send(JSON.stringify({ type: 6 }) + RECORD_SEPARATOR);
          continue;
        }

        // Type 7 = SignalR Close frame
        if (msg.type === 7) {
          const errText = typeof msg.error === 'string' ? msg.error : '';
          if (/forbidden|unauthorized/i.test(errText)) {
            warn(`schedule-wake: hub closed with auth refusal (${errText}); stopping permanently.`);
            stopInternal('hub-auth-close');
            options.onAuthStopped?.(403, errText);
            return;
          }
          continue;
        }

        // Type 1 = Invocation from server
        if (msg.type === 1 && msg.target === 'WakeCrawlSchedule' && Array.isArray(msg.arguments)) {
          const payload = msg.arguments[0];
          if (!isValidWakePayload(payload)) {
            warn('schedule-wake: ignored malformed WakeCrawlSchedule payload.');
            continue;
          }
          void handleWakeCrawlSchedule(payload, options).then((outcome) => {
            options.onWakeOutcome?.(payload, outcome);
          });
        }
      }
    });

    socket.addEventListener('error', () => {
      // Close handler manages reconnect cleanly.
    });

    socket.addEventListener('close', () => {
      if (activeSocket === socket) activeSocket = null;
      if (!stopped) scheduleReconnect();
    });
  };

  void connect();

  return {
    stop: () => stopInternal('caller-stop'),
    get stopped() {
      return stopped;
    },
  };
}
