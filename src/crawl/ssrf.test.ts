/**
 * Deterministic SSRF DNS and private-IP denylist unit tests.
 * Run: npx tsx --test src/crawl/ssrf.test.ts
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { describe, it } from 'node:test';
import { SsrfBlockedError } from '../storage/errors.js';
import {
  assertSafeUrl,
  classifyIp,
  createSsrfSafeLookup,
  isLoopbackTestAllowed,
  safeFetch,
  type ResolvedAddress,
} from './ssrf.js';

describe('classifyIp', () => {
  it('denies RFC1918 private IPv4 ranges', () => {
    for (const ip of ['10.0.0.1', '10.255.255.254', '172.16.0.1', '172.31.255.254', '192.168.0.1', '192.168.255.254']) {
      const res = classifyIp(ip, { allowLoopback: false });
      assert.equal(res.allowed, false, `${ip} must be denied`);
      assert.equal(res.reason, 'rfc1918');
    }
  });

  it('denies loopback by default and allows it only with allowLoopback=true', () => {
    for (const ip of ['127.0.0.1', '127.0.0.2', '127.255.255.254', '::1', '::ffff:127.0.0.1']) {
      const denied = classifyIp(ip, { allowLoopback: false });
      assert.equal(denied.allowed, false, `${ip} must be denied by default`);
      assert.equal(denied.reason, 'loopback');

      const allowed = classifyIp(ip, { allowLoopback: true });
      assert.equal(allowed.allowed, true, `${ip} must be allowed when ALLOW_LOOPBACK_TEST=1`);
    }
  });

  it('denies link-local and cloud metadata IPs even when allowLoopback=true', () => {
    for (const ip of ['169.254.169.254', '169.254.0.1', 'fe80::1', 'fe80::1%en0', '::ffff:169.254.169.254']) {
      for (const allowLoopback of [false, true]) {
        const res = classifyIp(ip, { allowLoopback });
        assert.equal(res.allowed, false, `${ip} must be denied (allowLoopback=${allowLoopback})`);
        assert.equal(res.reason, 'link_local_or_metadata');
      }
    }
  });

  it('denies IPv6 ULA (fc00::/7) including AWS IPv6 IMDS fd00:ec2::254 even when allowLoopback=true', () => {
    for (const ip of ['fc00::1', 'fd00::1', 'fd00:ec2::254', 'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff']) {
      for (const allowLoopback of [false, true]) {
        const res = classifyIp(ip, { allowLoopback });
        assert.equal(res.allowed, false, `${ip} must be denied`);
        assert.equal(res.reason, 'ipv6_ula');
      }
    }
  });

  it('denies CGNAT, unspecified, multicast, documentation, benchmark, and reserved ranges', () => {
    const cases: Array<[string, string]> = [
      ['0.0.0.0', 'unspecified'],
      ['0.1.2.3', 'unspecified'],
      ['::', 'unspecified'],
      ['100.64.0.1', 'cgnat'],
      ['100.100.100.200', 'cgnat'],
      ['192.0.0.1', 'reserved'],
      ['192.0.2.1', 'documentation'],
      ['198.18.0.1', 'benchmark'],
      ['198.51.100.1', 'documentation'],
      ['203.0.113.1', 'documentation'],
      ['224.0.0.1', 'multicast'],
      ['240.0.0.1', 'reserved'],
      ['255.255.255.255', 'reserved'],
      ['ff02::1', 'multicast'],
      ['fec0::1', 'ipv6_site_local'],
      ['2001:db8::1', 'documentation'],
      ['100::1', 'reserved'],
    ];
    for (const [ip, expectedReason] of cases) {
      const res = classifyIp(ip, { allowLoopback: true });
      assert.equal(res.allowed, false, `${ip} must be denied`);
      assert.equal(res.reason, expectedReason, `${ip} expected ${expectedReason}, got ${res.reason}`);
    }
  });

  it('denies private/metadata IPs embedded in IPv4-mapped, IPv4-compatible, NAT64, and 6to4 IPv6 forms', () => {
    for (const ip of [
      '::ffff:10.0.0.1',
      '::ffff:192.168.1.1',
      '::ffff:0a00:0001',
      '::10.0.0.1',
      '64:ff9b::169.254.169.254',
      '64:ff9b::10.0.0.1',
      '64:ff9b:1::1.1.1.1',
      '2002:0a00:0001::1',
      '2002:a9fe:a9fe::1',
    ]) {
      const res = classifyIp(ip, { allowLoopback: true });
      assert.equal(res.allowed, false, `${ip} must be denied`);
    }
  });

  it('allows public IPv4 and IPv6 addresses', () => {
    for (const ip of ['93.184.216.34', '1.1.1.1', '8.8.8.8', '172.32.0.1', '192.169.0.1', '2606:2800:220:1:248:1893:25c8:1946']) {
      const res = classifyIp(ip, { allowLoopback: false });
      assert.equal(res.allowed, true, `${ip} must be allowed`);
    }
  });
});

describe('assertSafeUrl', () => {
  it('blocks disallowed protocols, metadata hostnames, and numeric/hex loopback tricks', async () => {
    const blockedUrls = [
      'file:///etc/passwd',
      'ftp://example.com/a',
      'gopher://127.0.0.1:6379/',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.goog/',
      'http://127.0.0.1/',
      'http://[::1]/',
      'http://localhost/',
      'http://app.localhost/',
      'http://0x7f000001/',
      'http://2130706433/',
      'http://10.0.0.5/admin',
      'http://192.168.1.1/',
      'http://[fc00::1]/',
      'http://[fd00:ec2::254]/',
      'http://[fe80::1]/',
    ];
    for (const u of blockedUrls) {
      await assert.rejects(
        () => assertSafeUrl(u, { allowLoopback: false }),
        (err: unknown) => err instanceof SsrfBlockedError && err.code === 'SSRF_BLOCKED',
        `${u} must be blocked`,
      );
    }
  });

  it('respects ALLOW_LOOPBACK_TEST=1 for loopback only while keeping RFC1918/metadata/ULA blocked', async () => {
    const prev = process.env.ALLOW_LOOPBACK_TEST;
    try {
      delete process.env.ALLOW_LOOPBACK_TEST;
      assert.equal(isLoopbackTestAllowed(), false);
      await assert.rejects(() => assertSafeUrl('http://127.0.0.1:8080/'), SsrfBlockedError);

      process.env.ALLOW_LOOPBACK_TEST = '1';
      assert.equal(isLoopbackTestAllowed(), true);
      const v4 = await assertSafeUrl('http://127.0.0.1:8080/');
      assert.equal(v4.addresses[0]?.address, '127.0.0.1');
      const v6 = await assertSafeUrl('http://[::1]:8080/');
      assert.equal(v6.addresses[0]?.address, '::1');

      // Non-loopback private/metadata/ULA addresses remain strictly blocked even with ALLOW_LOOPBACK_TEST=1.
      for (const stillBlocked of [
        'http://10.0.0.1/',
        'http://172.16.0.1/',
        'http://192.168.1.1/',
        'http://169.254.169.254/latest/meta-data/',
        'http://metadata.google.internal/',
        'http://[fc00::1]/',
        'http://[fe80::1]/',
      ]) {
        await assert.rejects(() => assertSafeUrl(stillBlocked), SsrfBlockedError, `${stillBlocked} must stay blocked`);
      }
    } finally {
      if (prev === undefined) delete process.env.ALLOW_LOOPBACK_TEST;
      else process.env.ALLOW_LOOPBACK_TEST = prev;
    }
  });

  it('fails closed when DNS resolves to any private IP (mixed A/AAAA), empty, or errors', async () => {
    const publicOnly = async (): Promise<ResolvedAddress[]> => [{ address: '93.184.216.34', family: 4 }];
    const mixed = async (): Promise<ResolvedAddress[]> => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.2', family: 4 },
    ];
    const rebindMetadata = async (): Promise<ResolvedAddress[]> => [{ address: '169.254.169.254', family: 4 }];
    const rebindUla = async (): Promise<ResolvedAddress[]> => [{ address: 'fd12:3456:789a::1', family: 6 }];
    const empty = async (): Promise<ResolvedAddress[]> => [];
    const failing = async (): Promise<ResolvedAddress[]> => {
      throw new Error('ENOTFOUND');
    };

    const ok = await assertSafeUrl('https://public.example/page', { allowLoopback: false, resolveHost: publicOnly });
    assert.equal(ok.addresses[0]?.address, '93.184.216.34');

    await assert.rejects(
      () => assertSafeUrl('https://mixed.example/page', { allowLoopback: false, resolveHost: mixed }),
      (err: unknown) => err instanceof SsrfBlockedError && err.reason === 'rfc1918',
    );
    await assert.rejects(
      () => assertSafeUrl('https://rebind.example/page', { allowLoopback: false, resolveHost: rebindMetadata }),
      (err: unknown) => err instanceof SsrfBlockedError && err.reason === 'link_local_or_metadata',
    );
    await assert.rejects(
      () => assertSafeUrl('https://ula.example/page', { allowLoopback: false, resolveHost: rebindUla }),
      (err: unknown) => err instanceof SsrfBlockedError && err.reason === 'ipv6_ula',
    );
    await assert.rejects(
      () => assertSafeUrl('https://empty.example/page', { allowLoopback: false, resolveHost: empty }),
      (err: unknown) => err instanceof SsrfBlockedError && err.reason === 'dns_empty',
    );
    await assert.rejects(
      () => assertSafeUrl('https://nx.example/page', { allowLoopback: false, resolveHost: failing }),
      (err: unknown) => err instanceof SsrfBlockedError && err.reason === 'dns_lookup_failed',
    );
  });
});

describe('createSsrfSafeLookup', () => {
  it('blocks private DNS answers and allows public DNS answers for both single and all-address lookups', async () => {
    const publicLookup = createSsrfSafeLookup({
      allowLoopback: false,
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    const privateLookup = createSsrfSafeLookup({
      allowLoopback: false,
      resolveHost: async () => [{ address: '192.168.1.10', family: 4 }],
    });

    const single = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      publicLookup('example.com', {}, (err, address, family) => {
        if (err) reject(err);
        else resolve({ address: String(address), family: family ?? 0 });
      });
    });
    assert.deepEqual(single, { address: '93.184.216.34', family: 4 });

    const all = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
      publicLookup('example.com', { all: true }, (err, addresses) => {
        if (err) reject(err);
        else resolve(addresses as Array<{ address: string; family: number }>);
      });
    });
    assert.deepEqual(all, [{ address: '93.184.216.34', family: 4 }]);

    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          privateLookup('internal.example', {}, (err) => {
            if (err) reject(err);
            else resolve();
          });
        }),
      (err: unknown) => err instanceof SsrfBlockedError && err.reason === 'rfc1918',
    );
  });
});

describe('safeFetch', () => {
  it('blocks an HTTP redirect targeting cloud metadata', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    try {
      await assert.rejects(
        () => safeFetch(`http://127.0.0.1:${address.port}/start`, {}, { allowLoopback: true }),
        (err: unknown) => err instanceof SsrfBlockedError && err.reason === 'link_local_or_metadata',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
