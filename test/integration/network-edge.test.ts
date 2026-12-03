import assert from 'node:assert/strict';
import { getEventListeners, once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { resolveConfig } from '../../src/config.js';
import { runRules } from '../../src/engine/index.js';
import { buildHttpInventory } from '../../src/inventory/http.js';
import { allRules } from '../../src/rules/index.js';
import {
  NetworkPolicyError,
  createHttpClient,
  isNonPublicAddress,
  validateRemoteUrl,
  type HttpClientOptions,
} from '../../src/utils/network.js';

interface TestServer {
  origin: string;
  close(): Promise<void>;
}

async function startServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<TestServer> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

const options: HttpClientOptions = {
  allowPrivateHosts: true,
  concurrency: 4,
  perHostConcurrency: 2,
  requestTimeoutMs: 250,
  maxRedirects: 3,
  maxResponseBytes: 128,
  retries: 0,
  retryBaseDelayMs: 1,
  maxRetryDelayMs: 10,
  userAgent: 'agentic-seo-edge-test',
};

void test('URL validation covers custom DNS, fragments, and literal public addresses', async () => {
  const publicLookup = () => Promise.resolve([{ address: '8.8.4.4', family: 4 }]);
  const privateLookup = () => Promise.resolve([{ address: '10.0.0.2', family: 4 }]);
  const emptyLookup = () => Promise.resolve([]);
  const failingLookup = (): Promise<never> => Promise.reject(new Error('resolver offline'));

  const normalized = await validateRemoteUrl('https://Example.COM/docs#section', false, publicLookup);
  assert.equal(normalized.href, 'https://example.com/docs');
  assert.equal((await validateRemoteUrl(new URL('http://127.0.0.1/#x'), true)).href, 'http://127.0.0.1/');
  assert.equal((await validateRemoteUrl('https://8.8.8.8/path')).hostname, '8.8.8.8');

  await assert.rejects(
    () => validateRemoteUrl('https://example.com', false, privateLookup),
    (error: unknown) => error instanceof NetworkPolicyError && error.code === 'private_host',
  );
  await assert.rejects(
    () => validateRemoteUrl('https://example.com', false, emptyLookup),
    (error: unknown) => error instanceof NetworkPolicyError && error.code === 'dns_resolution_failed',
  );
  await assert.rejects(
    () => validateRemoteUrl('https://example.com', false, failingLookup),
    /resolver offline/,
  );
  await assert.rejects(() => validateRemoteUrl('https://dev.localhost/path'), /private/i);
  for (const address of ['::ffff:7f00:1', '::ffff:a00:1', '::ffff:a9fe:a9fe']) {
    await assert.rejects(() => validateRemoteUrl(`http://[${address}]/`), /private/i);
  }
  await assert.rejects(() => validateRemoteUrl('not a url'), /invalid url/i);
});

void test('address policy covers reserved IPv4, mapped IPv6, multicast, docs, and malformed input', () => {
  const blocked = [
    '100.64.0.1',
    '100.127.255.254',
    '172.31.255.255',
    '192.0.2.1',
    '198.18.0.1',
    '198.19.0.1',
    '198.51.100.2',
    '203.0.113.7',
    '224.0.0.1',
    '255.255.255.255',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:a00:1',
    '::ffff:a9fe:a9fe',
    '::ffff:0:7f00:1',
    '::ffff:0:a00:1',
    '::a00:1',
    '64:ff9b:1::7f00:1',
    '64:ff9b:1::a00:1',
    '100::1',
    '100:0:0:1::1',
    'fec0::1',
    '2002:7f00:1::',
    '2001:2::1',
    '2001:10::1',
    '2001:20::1',
    '3fff::1',
    '5f00::1',
    'ff02::1',
    '2001:db8::1',
    'not-an-address',
  ];
  for (const address of blocked) assert.equal(isNonPublicAddress(address), true, address);

  for (const address of ['1.1.1.1', '100.63.255.255', '172.15.0.1', '172.32.0.1', '198.50.100.2', '203.1.113.7', '2001:4860:4860::8888']) {
    assert.equal(isNonPublicAddress(address), false, address);
  }
});

void test('HTTP client pins validated DNS and blocks cross-origin redirects by default', async (t) => {
  const destination = await startServer((_request, response) => response.end('destination'));
  t.after(() => destination.close());
  const source = await startServer((_request, response) => {
    response.statusCode = 302;
    response.setHeader('location', `${destination.origin}/final`);
    response.end();
  });
  t.after(() => source.close());

  const port = new URL(destination.origin).port;
  let lookups = 0;
  const pinned = createHttpClient({
    ...options,
    lookup: () => {
      lookups += 1;
      return Promise.resolve([{ address: '127.0.0.1', family: 4 }]);
    },
  });
  const pinnedResult = await pinned.fetch(`http://rebind.test:${port}/pinned`);
  assert.equal(pinnedResult.status, 200);
  assert.equal(pinnedResult.body, 'destination');
  assert.equal(lookups, 1, 'the actual connection must reuse the validated address');

  const blocked = await createHttpClient(options).fetch(`${source.origin}/start`);
  assert.equal(blocked.error?.code, 'policy');
  assert.match(blocked.error?.message ?? '', /cross-origin redirect/i);

  const allowed = await createHttpClient({ ...options, allowCrossOriginRedirects: true })
    .fetch(`${source.origin}/start`);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.finalUrl, `${destination.origin}/final`);

  const dnsRedirect = await startServer((_request, response) => {
    response.statusCode = 302;
    response.setHeader('location', 'http://attacker.invalid/target');
    response.end();
  });
  t.after(() => dnsRedirect.close());
  let blockedLookups = 0;
  const blockedBeforeDns = await createHttpClient({
    ...options,
    lookup: () => {
      blockedLookups += 1;
      return Promise.resolve([{ address: '127.0.0.1', family: 4 }]);
    },
  }).fetch(`${dnsRedirect.origin}/start`);
  assert.equal(blockedBeforeDns.error?.code, 'policy');
  assert.equal(blockedLookups, 0, 'blocked redirect hosts must not be resolved');

  let upgradeLocation = '';
  const upgrade = await startServer((_request, response) => {
    response.statusCode = 302;
    response.setHeader('location', upgradeLocation);
    response.end();
  });
  t.after(() => upgrade.close());
  const upgradePort = new URL(upgrade.origin).port;
  upgradeLocation = `https://upgrade.test:${upgradePort}/secure`;
  let upgradeLookups = 0;
  const upgraded = await createHttpClient({
    ...options,
    lookup: () => {
      upgradeLookups += 1;
      return Promise.resolve([{ address: '127.0.0.1', family: 4 }]);
    },
  }).fetch(`http://upgrade.test:${upgradePort}/start`);
  assert.notEqual(upgraded.error?.code, 'policy', 'same-host HTTPS upgrades are allowed');
  assert.ok(upgradeLookups >= 2);
});

void test('HTTP client enforces an aggregate response-byte budget', async (t) => {
  const server = await startServer((_request, response) => response.end('12345678'));
  t.after(() => server.close());
  const client = createHttpClient({
    ...options,
    maxResponseBytes: 16,
    maxTotalResponseBytes: 10,
  });

  const first = await client.fetch(`${server.origin}/first`);
  const second = await client.fetch(`${server.origin}/second`);
  assert.equal(first.body, '12345678');
  assert.equal(second.body, '12');
  assert.equal(second.error?.code, 'total_response_limit');
  assert.equal(client.stats.bytesRead, 10);
});

void test('aggregate response allocation follows request order, not response timing', async (t) => {
  const server = await startServer((request, response) => {
    if (request.url === '/slow-first') {
      setTimeout(() => response.end('12345678'), 30);
      return;
    }
    response.end('abcdefgh');
  });
  t.after(() => server.close());
  const client = createHttpClient({
    ...options,
    maxResponseBytes: 8,
    maxTotalResponseBytes: 8,
  });
  const [first, second] = await Promise.all([
    client.fetch(`${server.origin}/slow-first`),
    client.fetch(`${server.origin}/fast-second`),
  ]);
  assert.equal(first.body, '12345678');
  assert.equal(first.error, undefined);
  assert.equal(second.body, '');
  assert.equal(second.error?.code, 'total_response_limit');
});

void test('deterministic byte allocation does not serialize concurrent body reads', async (t) => {
  const chunk = Buffer.alloc(64 * 1024, 120);
  const server = await startServer((_request, response) => {
    void (async () => {
      for (let index = 0; index < 32; index += 1) {
        if (!response.write(chunk)) await once(response, 'drain');
        await delay(8);
      }
      response.end();
    })().catch((error: unknown) => response.destroy(error instanceof Error ? error : undefined));
  });
  t.after(() => server.close());
  const client = createHttpClient({
    ...options,
    concurrency: 4,
    perHostConcurrency: 4,
    requestTimeoutMs: 2_000,
    maxResponseBytes: 3 * 1024 * 1024,
    maxTotalResponseBytes: 12 * 1024 * 1024,
  });

  const started = performance.now();
  const results = await Promise.all(Array.from({ length: 4 }, (_unused, index) => (
    client.fetch(`${server.origin}/stream-${index}`)
  )));
  const durationMs = performance.now() - started;

  assert.equal(results.every((result) => result.ok && result.bytes === 2 * 1024 * 1024), true);
  assert.ok(durationMs < 700, `concurrent body reads took ${Math.round(durationMs)}ms`);
  await client.close();
});

void test('global concurrency remains held until streaming response bodies finish', async (t) => {
  let activeBodies = 0;
  let maximumActiveBodies = 0;
  const server = await startServer((_request, response) => {
    activeBodies += 1;
    maximumActiveBodies = Math.max(maximumActiveBodies, activeBodies);
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.flushHeaders();
    setTimeout(() => {
      activeBodies -= 1;
      response.end('complete');
    }, 30);
  });
  t.after(() => server.close());
  const client = createHttpClient({
    ...options,
    concurrency: 1,
    perHostConcurrency: 4,
    requestTimeoutMs: 1_000,
  });
  t.after(() => client.close());

  const results = await Promise.all(Array.from({ length: 4 }, (_unused, index) => (
    client.fetch(`${server.origin}/body-${index}`)
  )));
  assert.equal(results.every((result) => result.ok), true);
  assert.equal(maximumActiveBodies, 1);
});

void test('request-order byte budgeting cannot deadlock after reordered DNS completion', async (t) => {
  const server = await startServer((_request, response) => response.end('12345678'));
  t.after(() => server.close());
  const port = new URL(server.origin).port;
  const client = createHttpClient({
    ...options,
    concurrency: 1,
    perHostConcurrency: 1,
    requestTimeoutMs: 500,
    maxResponseBytes: 8,
    maxTotalResponseBytes: 8,
    lookup: async (hostname) => {
      if (hostname === 'slow.test') await delay(40);
      return [{ address: '127.0.0.1', family: 4 }];
    },
  });
  t.after(() => client.close());
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort('deadlock guard'), 1_000);
  const [first, second] = await Promise.all([
    client.fetch(`http://slow.test:${port}/first`, { signal: controller.signal }),
    client.fetch(`http://fast.test:${port}/second`, { signal: controller.signal }),
  ]).finally(() => clearTimeout(abortTimer));

  assert.equal(first.body, '12345678');
  assert.equal(first.error, undefined);
  assert.equal(second.error?.code, 'total_response_limit');
});

void test('completed retry delays remove caller abort listeners', async () => {
  const controller = new AbortController();
  const client = createHttpClient({
    ...options,
    retries: 1,
    retryBaseDelayMs: 1,
    lookup: () => Promise.reject(new Error('resolver unavailable')),
  });
  await Promise.all(Array.from({ length: 15 }, (_unused, index) => (
    client.fetch(`https://retry-${index}.example/`, { signal: controller.signal })
  )));
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  await client.close();
});

void test('aborted requests leave global and per-host semaphore queues immediately', async (t) => {
  const lookupClient = createHttpClient({
    ...options,
    concurrency: 1,
    requestTimeoutMs: 200,
    lookup: () => new Promise(() => undefined),
  });
  const occupying = lookupClient.fetch('https://never-resolves.example/');
  await delay(10);
  const preAborted = new AbortController();
  preAborted.abort('cancel queued request');
  const globalStartedAt = performance.now();
  const globalQueued = await lookupClient.fetch('https://queued.example/', { signal: preAborted.signal });
  assert.equal(globalQueued.error?.code, 'aborted');
  assert.ok(performance.now() - globalStartedAt < 75);
  await occupying;
  await lookupClient.close();

  const server = await startServer((_request, response) => setTimeout(() => response.end('done'), 200));
  t.after(() => server.close());
  const hostClient = createHttpClient({
    ...options,
    concurrency: 2,
    perHostConcurrency: 1,
    requestTimeoutMs: 500,
  });
  t.after(() => hostClient.close());
  const first = hostClient.fetch(`${server.origin}/first`);
  await delay(10);
  const hostController = new AbortController();
  const second = hostClient.fetch(`${server.origin}/second`, { signal: hostController.signal });
  const hostStartedAt = performance.now();
  hostController.abort('cancel host queue');
  const hostQueued = await second;
  assert.equal(hostQueued.error?.code, 'aborted');
  assert.ok(performance.now() - hostStartedAt < 75);
  await first;
});

void test('HTTP client rejects invalid numeric bounds synchronously', () => {
  const invalidCases: Array<Partial<HttpClientOptions>> = [
    { concurrency: 0 },
    { perHostConcurrency: 0 },
    { requestTimeoutMs: 0 },
    { maxRedirects: -1 },
    { maxResponseBytes: 0 },
    { retries: -1 },
    { retryBaseDelayMs: -1 },
    { maxRetryDelayMs: -1 },
    { concurrency: 1.5 },
  ];
  for (const overrides of invalidCases) {
    assert.throws(() => createHttpClient({ ...options, ...overrides }), /integer/i);
  }
  assert.throws(
    () => createHttpClient({ ...options, concurrency: 32, maxResponseBytes: 5_000_000 }),
    /in-flight bytes/i,
  );
});

void test('HTTP inventory rejects invalid flat crawl limits before network access', async () => {
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(() => buildHttpInventory('https://example.test/', {
      ...options,
      maxPages: invalid,
      maxDepth: 1,
      totalTimeoutMs: 1_000,
    }), /maxPages/i);
  }
  await assert.rejects(() => buildHttpInventory('https://example.test/', {
    ...options,
    maxPages: 1,
    maxDepth: -1,
    totalTimeoutMs: 1_000,
  }), /maxDepth/i);
});

void test('HTTP client handles policy failures and already-aborted requests without network I/O', async () => {
  const client = createHttpClient(options);
  const invalid = await client.fetch('not a url');
  assert.equal(invalid.error?.code, 'policy');
  assert.equal(invalid.status, null);

  const controller = new AbortController();
  controller.abort('stopped before fetch');
  const aborted = await client.fetch('http://127.0.0.1:1/pre-aborted', { signal: controller.signal });
  assert.equal(aborted.error?.code, 'aborted');
  assert.match(aborted.error?.message ?? '', /stopped before fetch/);
  assert.equal(client.stats.networkRequests, 0);
});

void test('HTTP client covers retry dates, abortable backoff, no-body responses, and charset fallback', async (t) => {
  const counts = new Map<string, number>();
  const server = await startServer((request, response) => {
    const path = request.url ?? '/';
    counts.set(path, (counts.get(path) ?? 0) + 1);
    if (path === '/date-retry' && counts.get(path) === 1) {
      response.statusCode = 503;
      response.setHeader('retry-after', new Date(Date.now() - 1_000).toUTCString());
      response.end();
      return;
    }
    if (path === '/invalid-retry' && counts.get(path) === 1) {
      response.statusCode = 503;
      response.setHeader('retry-after', 'not-a-date');
      response.end();
      return;
    }
    if (path === '/abort-backoff') {
      response.statusCode = 503;
      response.setHeader('retry-after', '10');
      response.end();
      return;
    }
    if (path === '/no-content') {
      response.statusCode = 204;
      response.end();
      return;
    }
    if (path === '/charset') {
      response.setHeader('content-type', 'text/plain; charset=made-up-charset');
      response.end('fallback utf8 ✓');
      return;
    }
    response.end('ok');
  });
  t.after(() => server.close());

  const client = createHttpClient({ ...options, retries: 1, maxRetryDelayMs: 5 });
  assert.equal((await client.fetch(`${server.origin}/date-retry`)).status, 200);
  assert.equal((await client.fetch(`${server.origin}/invalid-retry`)).status, 200);
  const noContent = await client.fetch(`${server.origin}/no-content`);
  assert.equal(noContent.status, 204);
  assert.equal(noContent.body, '');
  const charset = await client.fetch(`${server.origin}/charset`);
  assert.equal(charset.body, 'fallback utf8 ✓');

  const controller = new AbortController();
  const abortClient = createHttpClient({ ...options, retries: 1, maxRetryDelayMs: 1_000 });
  const pending = abortClient.fetch(`${server.origin}/abort-backoff`, { signal: controller.signal });
  setTimeout(() => controller.abort('stop retry delay'), 10);
  const stopped = await pending;
  assert.equal(stopped.error?.code, 'aborted');
  assert.match(stopped.error?.message ?? '', /stop retry delay/);
});

void test('HTTP client handles redirect policy, missing location, exact limits, and network errors', async (t) => {
  const server = await startServer((request, response) => {
    const path = request.url ?? '/';
    if (path === '/unsafe-redirect') {
      response.statusCode = 302;
      response.setHeader('location', 'file:///etc/passwd');
      response.end();
      return;
    }
    if (path === '/redirect-without-location') {
      response.statusCode = 302;
      response.end('not followed');
      return;
    }
    if (path === '/exact') {
      response.end('12345678');
      return;
    }
    if (path === '/over-chunks') {
      response.write('1234');
      response.end('56789');
      return;
    }
    response.end('ok');
  });
  t.after(() => server.close());

  const client = createHttpClient({ ...options, maxResponseBytes: 8 });
  const unsafe = await client.fetch(`${server.origin}/unsafe-redirect`);
  assert.equal(unsafe.error?.code, 'policy');
  assert.equal(unsafe.status, 302);
  const unlocated = await client.fetch(`${server.origin}/redirect-without-location`);
  assert.equal(unlocated.status, 302);
  assert.equal(unlocated.body, 'not foll');
  assert.equal(unlocated.truncated, true);
  const exact = await client.fetch(`${server.origin}/exact`);
  assert.equal(exact.truncated, false);
  assert.equal(exact.body, '12345678');
  const over = await client.fetch(`${server.origin}/over-chunks`);
  assert.equal(over.truncated, true);
  assert.equal(over.body, '12345678');

  const unavailable = await createHttpClient({ ...options, retries: 1, requestTimeoutMs: 50 })
    .fetch('http://127.0.0.1:1/unavailable');
  assert.equal(unavailable.error?.code, 'network_error');
  assert.equal(unavailable.attempts, 2);
});

void test('HTTP inventory handles discovery edge cases and content-type inference', async (t) => {
  let origin = '';
  const server = await startServer((request, response) => {
    const path = request.url ?? '/';
    if (path === '/robots.txt') {
      response.statusCode = 500;
      response.end('temporary');
      return;
    }
    if (path === '/llms.txt') {
      response.setHeader('content-type', 'text/markdown');
      response.end('[Root](/) [MDX](/guide.mdx "title") [Bare HTML](/bare.html) [Bare Markdown](/bare.md) [No Kind](/no-kind) [Ignored](mailto:x@example.com) [Anchor](#x)');
      return;
    }
    if (path === '/sitemap.xml') {
      response.setHeader('content-type', 'application/xml');
      response.end(`<urlset><url><loc>${origin}/xhtml&amp;q=1</loc></url><url><loc>javascript:alert(1)</loc></url><url><loc>::bad</loc></url></urlset>`);
      return;
    }
    if (path === '/') {
      response.setHeader('content-type', 'application/octet-stream');
      response.end('<html><body><main><h1>Root</h1><a href="/unknown.pdf">PDF</a><a href="#fragment">Fragment</a><a href="javascript:void(0)">JS</a></main></body></html>');
      return;
    }
    if (path.startsWith('/xhtml')) {
      response.setHeader('content-type', 'application/xhtml+xml');
      response.end('<html><body><main><h1>XHTML</h1><link rel="canonical" href="::invalid canonical"></main></body></html>');
      return;
    }
    if (path === '/guide.mdx') {
      response.setHeader('content-type', 'application/octet-stream');
      response.end('# MDX Guide\n\nUseful MDX documentation.');
      return;
    }
    if (path === '/bare.html') {
      response.end('<html><body><main><h1>Bare HTML</h1></main></body></html>');
      return;
    }
    if (path === '/bare.md') {
      response.end('# Bare Markdown');
      return;
    }
    if (path === '/no-kind') {
      response.end('untyped content');
      return;
    }
    if (path === '/unknown.pdf') {
      response.setHeader('content-type', 'application/pdf');
      response.end('%PDF');
      return;
    }
    response.statusCode = 404;
    response.end('missing');
  });
  origin = server.origin;
  t.after(() => server.close());

  const inventory = await buildHttpInventory(server.origin, {
    ...options,
    retries: 0,
    maxResponseBytes: 16_384,
    maxPages: 10,
    maxDepth: 2,
    totalTimeoutMs: 1_000,
  });

  assert.ok(inventory.pages.some((page) => page.url === `${origin}/` && page.mediaType.includes('octet-stream')));
  assert.ok(inventory.pages.some((page) => page.url === `${origin}/guide.mdx` && page.mediaType.includes('octet-stream')));
  assert.ok(inventory.pages.some((page) => page.url === `${origin}/bare.html` && page.mediaType === 'text/html'));
  assert.ok(inventory.pages.some((page) => page.url === `${origin}/bare.md` && page.mediaType === 'text/markdown'));
  assert.ok(inventory.pages.some((page) => page.url?.startsWith(`${origin}/xhtml`)));
  assert.equal(inventory.pages.some((page) => page.url === `${origin}/unknown.pdf`), false);
  assert.equal(inventory.pages.some((page) => page.url === `${origin}/no-kind`), false);
  assert.equal(inventory.resources.get('robots.txt')?.status, 500);
  assert.equal(inventory.diagnostics.some((item) => item.location?.endsWith('/robots.txt')), false);
  assert.ok(inventory.links.some((link) => link.from.endsWith('/llms.txt') && link.to.endsWith('/guide.mdx')));
  assert.equal(inventory.links.some((link) => link.to.startsWith('mailto:')), false);
});

void test('HTTP inventory follows robots sitemaps and bounded sitemap indexes', async (t) => {
  let origin = '';
  const requested = new Set<string>();
  const server = await startServer((request, response) => {
    const path = request.url ?? '/';
    requested.add(path);
    if (path === '/robots.txt') {
      response.setHeader('content-type', 'text/plain');
      response.end('User-agent: *\nSitemap: /custom.xml\n');
      return;
    }
    if (path === '/sitemap.xml') {
      response.setHeader('content-type', 'application/xml');
      response.end(`<sitemapindex><sitemap><loc>${origin}/child.xml</loc></sitemap></sitemapindex>`);
      return;
    }
    if (path === '/custom.xml') {
      response.setHeader('content-type', 'application/xml');
      response.end(`<urlset><url><loc>${origin}/custom-page</loc></url></urlset>`);
      return;
    }
    if (path === '/child.xml') {
      response.setHeader('content-type', 'application/xml');
      response.end(`<urlset><url><loc>${origin}/deep</loc></url></urlset>`);
      return;
    }
    if (path === '/' || path === '/custom-page' || path === '/deep') {
      response.setHeader('content-type', 'text/html');
      response.end(`<html><body><main><h1>${path}</h1></main></body></html>`);
      return;
    }
    response.statusCode = 404;
    response.end('missing');
  });
  origin = server.origin;
  t.after(() => server.close());

  const inventory = await buildHttpInventory(origin, {
    ...options,
    maxResponseBytes: 16_384,
    maxPages: 10,
    maxDepth: 1,
    totalTimeoutMs: 1_000,
  });
  assert.ok(requested.has('/custom.xml'));
  assert.ok(requested.has('/child.xml'));
  assert.ok(inventory.pages.some((page) => page.url === `${origin}/custom-page`));
  assert.ok(inventory.pages.some((page) => page.url === `${origin}/deep`));
});

void test('HTTP inventory bounds newline-dense robots discovery scans', async (t) => {
  const server = await startServer((request, response) => {
    if (request.url === '/robots.txt') {
      response.setHeader('content-type', 'text/plain');
      response.end('User-agent: *\n'.repeat(40_000));
      return;
    }
    if (request.url === '/') {
      response.setHeader('content-type', 'text/html');
      response.end('<main><h1>Home</h1></main>');
      return;
    }
    response.statusCode = 404;
    response.end('missing');
  });
  t.after(() => server.close());

  const inventory = await buildHttpInventory(server.origin, {
    ...options,
    maxResponseBytes: 1_000_000,
    maxTotalResponseBytes: 2_000_000,
    maxPages: 1,
    maxDepth: 0,
    totalTimeoutMs: 1_000,
  });

  assert.equal(inventory.limitReached, true);
  assert.ok(inventory.diagnostics.some((item) => item.id === 'http/crawl-limit'));
  assert.ok(inventory.diagnostics.some((item) => (
    item.id === 'http/robots-discovery-limit' && item.severity === 'error'
  )));
  const report = await runRules(allRules, {
    inventory,
    config: resolveConfig({ profile: 'fast', network: { allowPrivateHosts: true } }),
  });
  assert.equal(report.incomplete, true);
});

void test('HTTP inventory surfaces failures from advertised child sitemaps', async (t) => {
  let origin = '';
  const server = await startServer((request, response) => {
    if (request.url === '/sitemap.xml') {
      response.setHeader('content-type', 'application/xml');
      response.end(`<sitemapindex><sitemap><loc>${origin}/child.xml</loc></sitemap></sitemapindex>`);
      return;
    }
    if (request.url === '/child.xml') {
      response.statusCode = 503;
      response.end('temporarily unavailable');
      return;
    }
    if (request.url === '/') {
      response.setHeader('content-type', 'text/html');
      response.end('<main><h1>Home</h1></main>');
      return;
    }
    response.statusCode = 404;
    response.end('missing');
  });
  origin = server.origin;
  t.after(() => server.close());

  const inventory = await buildHttpInventory(origin, {
    ...options,
    retries: 0,
    maxPages: 5,
    maxDepth: 1,
    totalTimeoutMs: 1_000,
  });

  assert.ok(inventory.diagnostics.some((item) => (
    item.severity === 'error' && item.location === `${origin}/child.xml`
  )));
});

void test('HTTP inventory marks malformed successful child sitemaps incomplete', async (t) => {
  let origin = '';
  const server = await startServer((request, response) => {
    if (request.url === '/sitemap.xml') {
      response.setHeader('content-type', 'application/xml');
      response.end(`<sitemapindex><sitemap><loc>${origin}/child.xml</loc></sitemap></sitemapindex>`);
      return;
    }
    if (request.url === '/child.xml') {
      response.setHeader('content-type', 'application/xml');
      response.end('<urlset><url><loc>https://example.test/unclosed');
      return;
    }
    if (request.url === '/') {
      response.setHeader('content-type', 'text/html');
      response.end('<main><h1>Home</h1></main>');
      return;
    }
    response.statusCode = 404;
    response.end('missing');
  });
  origin = server.origin;
  t.after(() => server.close());

  const inventory = await buildHttpInventory(origin, {
    ...options,
    retries: 0,
    maxPages: 5,
    maxDepth: 1,
    totalTimeoutMs: 1_000,
  });
  assert.ok(inventory.diagnostics.some((item) => (
    item.id === 'http/sitemap-invalid'
    && item.severity === 'error'
    && item.location === `${origin}/child.xml`
  )));
});

void test('HTTP inventory records its own deadline when no external signal is supplied', async (t) => {
  const server = await startServer((_request, response) => {
    setTimeout(() => response.end('<html><body><main><h1>Late</h1></main></body></html>'), 100);
  });
  t.after(() => server.close());

  const inventory = await buildHttpInventory(server.origin, {
    ...options,
    requestTimeoutMs: 500,
    maxPages: 5,
    maxDepth: 1,
    totalTimeoutMs: 10,
  });
  assert.ok(inventory.diagnostics.some((item) => item.id === 'http/audit-timeout'));
});

void test('HTTP inventory accepts resolved config, follows opted-in external pages, and caps scheduling', async (t) => {
  const external = await startServer((request, response) => {
    if (request.url === '/outside.md') {
      response.setHeader('content-type', 'text/x-markdown');
      response.end('# Outside\n\nExternal documentation.');
      return;
    }
    response.statusCode = 404;
    response.end('missing');
  });
  t.after(() => external.close());

  let origin = '';
  let tooLateRequests = 0;
  const primary = await startServer((request, response) => {
    const path = request.url ?? '/';
    if (path === '/robots.txt') {
      response.statusCode = 404;
      response.end('missing');
      return;
    }
    if (path === '/llms.txt') {
      response.setHeader('content-type', 'text/markdown');
      response.end(`[Outside](${external.origin}/outside.md) [Root](/)`);
      return;
    }
    if (path === '/sitemap.xml') {
      response.setHeader('content-type', 'application/xml');
      response.end(`<urlset><url><loc>${origin}/capped</loc></url><url><loc>${origin}/</loc></url></urlset>`);
      return;
    }
    if (path === '/') {
      response.setHeader('content-type', 'text/html');
      response.end(`<html><head><link rel="canonical" href="mailto:canonical@example.test"></head><body><main><h1>Home</h1><a href="/too-late">Late</a><a href="${external.origin}/outside.md">Outside</a></main></body></html>`);
      return;
    }
    if (path === '/capped') {
      response.setHeader('content-type', 'text/html');
      response.end('<html><body><main><h1>Capped</h1></main></body></html>');
      return;
    }
    if (path === '/too-late') tooLateRequests += 1;
    response.statusCode = 404;
    response.end('missing');
  });
  origin = primary.origin;
  t.after(() => primary.close());

  const inventory = await buildHttpInventory(primary.origin, resolveConfig({
    profile: 'fast',
    network: {
      allowPrivateHosts: true,
      includeExternal: true,
      userAgent: 'agentic-seo-resolved-config-test',
    },
    limits: {
      maxPages: 3,
      maxDepth: 1,
      maxResponseBytes: 16_384,
      requestTimeoutMs: 250,
      auditTimeoutMs: 1_000,
      concurrency: 4,
      perHostConcurrency: 2,
      retries: 0,
    },
  }));

  assert.equal(inventory.pages.some((page) => page.url === `${external.origin}/outside.md`), true);
  assert.equal(inventory.pages.find((page) => page.url === primary.origin + '/')?.canonical, 'mailto:canonical@example.test');
  assert.equal(inventory.links.some((link) => link.to === `${external.origin}/outside.md` && !link.internal), true);
  assert.equal(inventory.diagnostics.some((item) => item.id === 'http/crawl-limit' && item.severity === 'warning'), true);
  assert.equal(inventory.limitReached, true);
  assert.equal(tooLateRequests, 0);
});
