import dns, { type LookupAddress } from 'node:dns';
import net, { type LookupFunction } from 'node:net';
import { SsrfBlockedError } from '../storage/errors.js';

export type SsrfBlockReason =
  | 'invalid_url'
  | 'disallowed_protocol'
  | 'blocked_hostname'
  | 'dns_lookup_failed'
  | 'dns_empty'
  | 'invalid_ip'
  | 'unspecified'
  | 'loopback'
  | 'rfc1918'
  | 'cgnat'
  | 'link_local_or_metadata'
  | 'ipv6_ula'
  | 'ipv6_site_local'
  | 'multicast'
  | 'documentation'
  | 'benchmark'
  | 'reserved'
  | 'too_many_redirects';

export type IpClassification =
  | { allowed: true; ip: string }
  | { allowed: false; reason: SsrfBlockReason; ip: string };

export type ResolvedAddress = { address: string; family: 4 | 6 };

export type DnsResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export type SafeUrlOptions = {
  /** Override ALLOW_LOOPBACK_TEST=1 env check. When omitted, reads process.env.ALLOW_LOOPBACK_TEST === '1'. */
  allowLoopback?: boolean;
  /** Injectable DNS resolver for deterministic unit tests. */
  resolveHost?: DnsResolver;
};

export type SafeFetchOptions = SafeUrlOptions & {
  maxRedirects?: number;
};

const BLOCKED_METADATA_HOSTS = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'instance-data',
  'instance-data.ec2.internal',
]);

/** Explicit opt-in for local integration tests that serve fixture sites on 127.0.0.1 / ::1. */
export function isLoopbackTestAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ALLOW_LOOPBACK_TEST === '1';
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function stripZoneId(ip: string): string {
  const pct = ip.indexOf('%');
  return pct >= 0 ? ip.slice(0, pct) : ip;
}

function parseIpv4Bytes(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    bytes.push(n);
  }
  return [bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!];
}

function parseIpv6Bytes(raw: string): Uint8Array | null {
  const clean = stripZoneId(raw).toLowerCase();
  if (!clean) return null;

  // Handle trailing embedded IPv4 (e.g. ::ffff:127.0.0.1 or ::10.0.0.1)
  let work = clean;
  const lastColon = work.lastIndexOf(':');
  if (lastColon >= 0 && work.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Bytes(work.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = work.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (segment === '') return [];
    const groups = segment.split(':');
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };

  const left = parseGroups(halves[0]!);
  const right = halves.length === 2 ? parseGroups(halves[1]!) : [];
  if (!left || !right) return null;

  let full: number[];
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    full = [...left, ...Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    full = left;
  }

  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    out[i * 2] = (full[i]! >> 8) & 0xff;
    out[i * 2 + 1] = full[i]! & 0xff;
  }
  return out;
}

function classifyIpv4Bytes(
  b: readonly [number, number, number, number],
  originalIp: string,
  allowLoopback: boolean,
): IpClassification {
  const [b0, b1, b2] = b;

  if (b0 === 0) return { allowed: false, reason: 'unspecified', ip: originalIp };
  if (b0 === 10) return { allowed: false, reason: 'rfc1918', ip: originalIp };
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return { allowed: false, reason: 'cgnat', ip: originalIp };
  if (b0 === 127) {
    return allowLoopback
      ? { allowed: true, ip: originalIp }
      : { allowed: false, reason: 'loopback', ip: originalIp };
  }
  if (b0 === 169 && b1 === 254) {
    return { allowed: false, reason: 'link_local_or_metadata', ip: originalIp };
  }
  if (b0 === 172 && b1 >= 16 && b1 <= 31) {
    return { allowed: false, reason: 'rfc1918', ip: originalIp };
  }
  if (b0 === 192 && b1 === 0 && b2 === 0) return { allowed: false, reason: 'reserved', ip: originalIp };
  if (b0 === 192 && b1 === 0 && b2 === 2) return { allowed: false, reason: 'documentation', ip: originalIp };
  if (b0 === 192 && b1 === 168) return { allowed: false, reason: 'rfc1918', ip: originalIp };
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return { allowed: false, reason: 'benchmark', ip: originalIp };
  if (b0 === 198 && b1 === 51 && b2 === 100) return { allowed: false, reason: 'documentation', ip: originalIp };
  if (b0 === 203 && b1 === 0 && b2 === 113) return { allowed: false, reason: 'documentation', ip: originalIp };
  if (b0 >= 224 && b0 <= 239) return { allowed: false, reason: 'multicast', ip: originalIp };
  if (b0 >= 240) return { allowed: false, reason: 'reserved', ip: originalIp };

  return { allowed: true, ip: originalIp };
}

/**
 * Deterministic IP denylist classifier.
 * Denies RFC1918, loopback (unless allowLoopback is true), link-local & cloud metadata,
 * CGNAT, IPv6 ULA (fc00::/7), site-local, unspecified, multicast, documentation, benchmark,
 * reserved ranges, and embedded IPv4 forms (IPv4-mapped, IPv4-compatible, NAT64, 6to4).
 */
export function classifyIp(
  rawIp: string,
  opts?: { allowLoopback?: boolean },
): IpClassification {
  const allowLoopback = opts?.allowLoopback ?? isLoopbackTestAllowed();
  const ip = stripZoneId(stripIpv6Brackets(rawIp.trim()));
  const family = net.isIP(ip);

  if (family === 4) {
    const bytes = parseIpv4Bytes(ip);
    if (!bytes) return { allowed: false, reason: 'invalid_ip', ip };
    return classifyIpv4Bytes(bytes, ip, allowLoopback);
  }

  if (family === 6) {
    const b = parseIpv6Bytes(ip);
    if (!b) return { allowed: false, reason: 'invalid_ip', ip };

    const allZero = b.every((v) => v === 0);
    if (allZero) return { allowed: false, reason: 'unspecified', ip };

    // ::1 loopback
    let isLoopbackV6 = b[15] === 1;
    for (let i = 0; i < 15 && isLoopbackV6; i++) {
      if (b[i] !== 0) isLoopbackV6 = false;
    }
    if (isLoopbackV6) {
      return allowLoopback
        ? { allowed: true, ip }
        : { allowed: false, reason: 'loopback', ip };
    }

    // ::ffff:0:0/96 IPv4-mapped IPv6
    const isIpv4Mapped =
      b[0] === 0 && b[1] === 0 && b[2] === 0 && b[3] === 0 &&
      b[4] === 0 && b[5] === 0 && b[6] === 0 && b[7] === 0 &&
      b[8] === 0 && b[9] === 0 && b[10] === 0xff && b[11] === 0xff;
    if (isIpv4Mapped) {
      return classifyIpv4Bytes([b[12]!, b[13]!, b[14]!, b[15]!], ip, allowLoopback);
    }

    // ::/96 IPv4-compatible IPv6 (deprecated; first 12 bytes zero)
    let first12Zero = true;
    for (let i = 0; i < 12; i++) {
      if (b[i] !== 0) {
        first12Zero = false;
        break;
      }
    }
    if (first12Zero) {
      return classifyIpv4Bytes([b[12]!, b[13]!, b[14]!, b[15]!], ip, allowLoopback);
    }

    // 64:ff9b::/96 (NAT64 well-known prefix) and 64:ff9b:1::/48 (local-use NAT64)
    if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
      if (b[4] === 0x00 && b[5] === 0x01) {
        return { allowed: false, reason: 'rfc1918', ip };
      }
      if (
        b[4] === 0 && b[5] === 0 && b[6] === 0 && b[7] === 0 &&
        b[8] === 0 && b[9] === 0 && b[10] === 0 && b[11] === 0
      ) {
        return classifyIpv4Bytes([b[12]!, b[13]!, b[14]!, b[15]!], ip, allowLoopback);
      }
    }

    // 2002::/16 (6to4 embeds IPv4 in bytes 2..5)
    if (b[0] === 0x20 && b[1] === 0x02) {
      const embedded = classifyIpv4Bytes([b[2]!, b[3]!, b[4]!, b[5]!], ip, allowLoopback);
      if (!embedded.allowed) return embedded;
    }

    // fc00::/7 Unique Local Addresses (includes AWS IMDSv6 fd00:ec2::254)
    if ((b[0]! & 0xfe) === 0xfc) {
      return { allowed: false, reason: 'ipv6_ula', ip };
    }

    // fe80::/10 Link-Local
    if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) {
      return { allowed: false, reason: 'link_local_or_metadata', ip };
    }

    // fec0::/10 deprecated Site-Local
    if (b[0] === 0xfe && (b[1]! & 0xc0) === 0xc0) {
      return { allowed: false, reason: 'ipv6_site_local', ip };
    }

    // ff00::/8 Multicast
    if (b[0] === 0xff) {
      return { allowed: false, reason: 'multicast', ip };
    }

    // 2001:db8::/32 Documentation
    if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) {
      return { allowed: false, reason: 'documentation', ip };
    }

    // 100::/64 Discard-Only
    if (
      b[0] === 0x01 && b[1] === 0x00 &&
      b[2] === 0 && b[3] === 0 && b[4] === 0 && b[5] === 0 && b[6] === 0 && b[7] === 0
    ) {
      return { allowed: false, reason: 'reserved', ip };
    }

    // 0000::/8 reserved
    if (b[0] === 0x00) {
      return { allowed: false, reason: 'reserved', ip };
    }

    return { allowed: true, ip };
  }

  return { allowed: false, reason: 'invalid_ip', ip: rawIp };
}

function isLocalhostName(hostname: string): boolean {
  return hostname === 'localhost' || hostname.endsWith('.localhost');
}

function isBlockedMetadataHostname(hostname: string): boolean {
  return (
    BLOCKED_METADATA_HOSTS.has(hostname) ||
    hostname.endsWith('.metadata.google.internal') ||
    hostname.endsWith('.internal')
  );
}

async function defaultResolveHost(hostname: string): Promise<ResolvedAddress[]> {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
}

/**
 * Validates that a URL uses http(s), does not target a blocked hostname, and resolves
 * exclusively to allowed public IP addresses (or loopback when ALLOW_LOOPBACK_TEST=1).
 * Fails closed on invalid URLs, DNS failures, empty DNS responses, or any denied IP.
 */
export async function assertSafeUrl(
  rawUrl: string,
  opts?: SafeUrlOptions,
): Promise<{ url: URL; addresses: ResolvedAddress[] }> {
  const allowLoopback = opts?.allowLoopback ?? isLoopbackTestAllowed();
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError(rawUrl, 'invalid_url');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(rawUrl, 'disallowed_protocol');
  }

  const rawHost = stripIpv6Brackets(parsed.hostname.trim().toLowerCase()).replace(/\.$/, '');
  if (!rawHost) {
    throw new SsrfBlockedError(rawUrl, 'invalid_url');
  }

  if (isBlockedMetadataHostname(rawHost)) {
    throw new SsrfBlockedError(rawUrl, 'blocked_hostname');
  }

  if (isLocalhostName(rawHost) && !allowLoopback) {
    throw new SsrfBlockedError(rawUrl, 'loopback');
  }

  const ipFamily = net.isIP(stripZoneId(rawHost));
  if (ipFamily === 4 || ipFamily === 6) {
    const decision = classifyIp(rawHost, { allowLoopback });
    if (!decision.allowed) {
      throw new SsrfBlockedError(rawUrl, decision.reason, decision.ip);
    }
    return {
      url: parsed,
      addresses: [{ address: decision.ip, family: ipFamily }],
    };
  }

  const resolveHost = opts?.resolveHost ?? defaultResolveHost;
  let resolved: ResolvedAddress[];
  try {
    resolved = await resolveHost(rawHost);
  } catch {
    throw new SsrfBlockedError(rawUrl, 'dns_lookup_failed');
  }

  if (!resolved || resolved.length === 0) {
    throw new SsrfBlockedError(rawUrl, 'dns_empty');
  }

  for (const entry of resolved) {
    const decision = classifyIp(entry.address, { allowLoopback });
    if (!decision.allowed) {
      throw new SsrfBlockedError(rawUrl, decision.reason, decision.ip);
    }
  }

  return { url: parsed, addresses: resolved };
}

/**
 * Node http.Agent / https.Agent custom lookup function that enforces the SSRF denylist
 * at socket-connect time (stopping DNS rebinding and HTTP redirects to private/metadata IPs).
 */
export function createSsrfSafeLookup(opts?: SafeUrlOptions): LookupFunction {
  return (hostname, lookupOptions, callback) => {
    const allowLoopback = opts?.allowLoopback ?? isLoopbackTestAllowed();
    const resolveHost = opts?.resolveHost ?? defaultResolveHost;
    const normalized = stripIpv6Brackets(hostname.trim().toLowerCase()).replace(/\.$/, '');
    const wantsAll = typeof lookupOptions === 'object' && lookupOptions !== null && lookupOptions.all === true;
    const requestedFamily =
      typeof lookupOptions === 'number'
        ? lookupOptions
        : typeof lookupOptions === 'object' && lookupOptions !== null
          ? lookupOptions.family
          : undefined;

    const fail = (err: Error) => {
      if (wantsAll) {
        (callback as (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void)(err, []);
      } else {
        (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(err, '', 4);
      }
    };

    const succeed = (addresses: ResolvedAddress[]) => {
      const filtered =
        requestedFamily === 4 || requestedFamily === 6
          ? addresses.filter((a) => a.family === requestedFamily)
          : addresses;
      if (filtered.length === 0) {
        fail(new SsrfBlockedError(hostname, 'dns_empty'));
        return;
      }
      if (wantsAll) {
        (callback as (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void)(
          null,
          filtered.map((a) => ({ address: a.address, family: a.family })),
        );
      } else {
        const first = filtered[0]!;
        (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
          null,
          first.address,
          first.family,
        );
      }
    };

    if (!normalized || isBlockedMetadataHostname(normalized)) {
      fail(new SsrfBlockedError(hostname, 'blocked_hostname'));
      return;
    }
    if (isLocalhostName(normalized) && !allowLoopback) {
      fail(new SsrfBlockedError(hostname, 'loopback'));
      return;
    }

    const literalFamily = net.isIP(stripZoneId(normalized));
    if (literalFamily === 4 || literalFamily === 6) {
      const decision = classifyIp(normalized, { allowLoopback });
      if (!decision.allowed) {
        fail(new SsrfBlockedError(hostname, decision.reason, decision.ip));
        return;
      }
      succeed([{ address: decision.ip, family: literalFamily }]);
      return;
    }

    void resolveHost(normalized).then(
      (resolved) => {
        if (!resolved || resolved.length === 0) {
          fail(new SsrfBlockedError(hostname, 'dns_empty'));
          return;
        }
        for (const entry of resolved) {
          const decision = classifyIp(entry.address, { allowLoopback });
          if (!decision.allowed) {
            fail(new SsrfBlockedError(hostname, decision.reason, decision.ip));
            return;
          }
        }
        succeed(resolved);
      },
      () => {
        fail(new SsrfBlockedError(hostname, 'dns_lookup_failed'));
      },
    );
  };
}

/**
 * SSRF-guarded fetch that validates the initial URL and every redirect hop against assertSafeUrl
 * before issuing the HTTP request.
 */
export async function safeFetch(
  url: string,
  init: RequestInit = {},
  opts?: SafeFetchOptions,
): Promise<Response> {
  const maxRedirects = opts?.maxRedirects ?? 5;
  let current = url;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertSafeUrl(current, opts);
    const res = await fetch(current, {
      ...init,
      redirect: 'manual',
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) return res;
      if (hop === maxRedirects) {
        throw new SsrfBlockedError(current, 'too_many_redirects');
      }
      current = new URL(location, current).toString();
      continue;
    }

    return res;
  }

  throw new SsrfBlockedError(current, 'too_many_redirects');
}
