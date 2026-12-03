import assert from 'node:assert/strict';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import test from 'node:test';

import { buildHttpInventory } from '../../src/inventory/http.js';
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

const testOptions: HttpClientOptions = {
  allowPrivateHosts: true,
  concurrency: 4,
  perHostConcurrency: 2,
  requestTimeoutMs: 250,
  maxRedirects: 3,
  maxResponseBytes: 16_384,
  retries: 0,
  retryBaseDelayMs: 1,
  maxRetryDelayMs: 5,
  userAgent: 'agentic-seo-pro-test',
};

void test('URL policy rejects unsafe schemes, credentials, and private hosts', async () => {
  await assert.rejects(() => validateRemoteUrl('file:///etc/passwd'), NetworkPolicyError);
  await assert.rejects(() => validateRemoteUrl('https://user:secret@example.com'), NetworkPolicyError);
  await assert.rejects(() => validateRemoteUrl('http://127.0.0.1/admin'), /private|loopback/i);
  await assert.rejects(() => validateRemoteUrl('http://[::1]/admin'), /private|loopback/i);
  for (const address of ['0.0.0.0', '10.0.0.1', '127.0.0.1', '169.254.1.1', '172.16.0.1', '192.168.1.1', '::', '::1', 'fc00::1', 'fe80::1']) {
    assert.equal(isNonPublicAddress(address), true, `${address} must be blocked`);
  }
  assert.equal(isNonPublicAddress('8.8.8.8'), false);
  assert.equal(isNonPublicAddress('2606:4700:4700::1111'), false);
});

void test('HTTP client coalesces concurrent requests for the same URL', async (t) => {
  let requests = 0;
  const server = await startServer((_request, response) => {
    requests += 1;
    response.setHeader('content-type', 'text/plain; charset=utf-8');
    response.end('shared response');
  });
  t.after(() => server.close());

  const client = createHttpClient(testOptions);
  t.after(() => client.close());
  const [first, second] = await Promise.all([
    client.fetch(`${server.origin}/same`),
    client.fetch(`${server.origin}/same`),
  ]);

  assert.equal(requests, 1);
  assert.equal(first.body, 'shared response');
  assert.strictEqual(first, second);
  assert.equal(client.stats.networkRequests, 1);
  assert.equal(client.stats.coalescedRequests, 1);

  const third = await client.fetch(`${server.origin}/same`);
  assert.equal(third.body, 'shared response');
  assert.equal(requests, 2);
  assert.equal(client.stats.networkRequests, 2);
  assert.equal(client.stats.coalescedRequests, 1);
});

void test('HTTP client retries transient statuses but never permanent 4xx', async (t) => {
  const counts = new Map<string, number>();
  const server = await startServer((request, response) => {
    const path = request.url ?? '/';
    counts.set(path, (counts.get(path) ?? 0) + 1);
    if (path === '/flaky' && (counts.get(path) ?? 0) < 3) {
      response.statusCode = 503;
      response.end('retry');
      return;
    }
    if (path === '/limited' && (counts.get(path) ?? 0) < 2) {
      response.statusCode = 429;
      response.setHeader('retry-after', '0');
      response.end('retry later');
      return;
    }
    if (path === '/missing') {
      response.statusCode = 404;
      response.end('missing');
      return;
    }
    response.end('ok');
  });
  t.after(() => server.close());

  const client = createHttpClient({ ...testOptions, retries: 2 });
  const flaky = await client.fetch(`${server.origin}/flaky`);
  const limited = await client.fetch(`${server.origin}/limited`);
  const missing = await client.fetch(`${server.origin}/missing`);

  assert.equal(flaky.status, 200);
  assert.equal(flaky.attempts, 3);
  assert.equal(limited.status, 200);
  assert.equal(limited.attempts, 2);
  assert.equal(missing.status, 404);
  assert.equal(missing.attempts, 1);
  assert.equal(counts.get('/flaky'), 3);
  assert.equal(counts.get('/limited'), 2);
  assert.equal(counts.get('/missing'), 1);
});

void test('HTTP client bounds redirects, response bytes, and request duration', async (t) => {
  const server = await startServer((request, response) => {
    const path = request.url ?? '/';
    if (path === '/redirect') {
      response.statusCode = 302;
      response.setHeader('location', '/final');
      response.end();
      return;
    }
    if (path.startsWith('/loop/')) {
      const step = Number(path.split('/').at(-1) ?? 0);
      response.statusCode = 302;
      response.setHeader('location', `/loop/${step + 1}`);
      response.end();
      return;
    }
    if (path === '/large') {
      response.end('x'.repeat(2_000));
      return;
    }
    if (path === '/slow') {
      setTimeout(() => response.end('late'), 100);
      return;
    }
    if (path === '/slow-body') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write('first chunk');
      setTimeout(() => response.end('late chunk'), 100);
      return;
    }
    response.end('final');
  });
  t.after(() => server.close());

  const client = createHttpClient({
    ...testOptions,
    requestTimeoutMs: 20,
    maxRedirects: 2,
    maxResponseBytes: 128,
  });

  const redirected = await client.fetch(`${server.origin}/redirect`);
  const looped = await client.fetch(`${server.origin}/loop/0`);
  const large = await client.fetch(`${server.origin}/large`);
  const slow = await client.fetch(`${server.origin}/slow`);
  const slowBody = await client.fetch(`${server.origin}/slow-body`);

  assert.equal(redirected.status, 200);
  assert.deepEqual(redirected.redirects, [`${server.origin}/redirect`, `${server.origin}/final`]);
  assert.equal(looped.error?.code, 'redirect_limit');
  assert.equal(large.truncated, true);
  assert.equal(large.error?.code, 'response_too_large');
  assert.equal(Buffer.byteLength(large.body), 128);
  assert.equal(slow.error?.code, 'timeout');
  assert.equal(slowBody.error?.code, 'timeout');
});

void test('HTTP client enforces per-host concurrency', async (t) => {
  let active = 0;
  let maximumActive = 0;
  const server = await startServer((_request, response) => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    setTimeout(() => {
      active -= 1;
      response.end('ok');
    }, 20);
  });
  t.after(() => server.close());

  const client = createHttpClient({
    ...testOptions,
    concurrency: 8,
    perHostConcurrency: 2,
  });
  await Promise.all(Array.from({ length: 6 }, (_unused, index) => (
    client.fetch(`${server.origin}/concurrency-${index}`)
  )));

  assert(maximumActive <= 2, `maximum per-host concurrency was ${maximumActive}`);
});

void test('external cancellation aborts a request and is not retried', async (t) => {
  let requests = 0;
  const server = await startServer((_request, response) => {
    requests += 1;
    setTimeout(() => response.end('late'), 200);
  });
  t.after(() => server.close());

  const controller = new AbortController();
  const client = createHttpClient({ ...testOptions, retries: 2, requestTimeoutMs: 500 });
  const pending = client.fetch(`${server.origin}/cancel`, { signal: controller.signal });
  controller.abort(new Error('audit cancelled'));
  const result = await pending;

  assert.equal(result.error?.code, 'aborted');
  assert.equal(result.attempts, 1);
  assert(requests <= 1, 'an aborted request must never be retried');
  assert.equal(client.stats.retries, 0);
});

void test('HTTP inventory crawls sitemap and same-origin links once in stable order', async (t) => {
  const counts = new Map<string, number>();
  const server = await startServer((request, response) => {
    const path = request.url ?? '/';
    counts.set(path, (counts.get(path) ?? 0) + 1);
    response.setHeader('content-type', 'text/html; charset=utf-8');

    if (path === '/robots.txt') {
      response.setHeader('content-type', 'text/plain');
      response.end('User-agent: *\nAllow: /\nSitemap: /sitemap.xml\n');
      return;
    }
    if (path === '/llms.txt') {
      response.setHeader('content-type', 'text/markdown');
      response.end('# Example\n- [Guide](/guide.md)\n');
      return;
    }
    if (path === '/sitemap.xml') {
      response.setHeader('content-type', 'application/xml');
      response.end(`<?xml version="1.0"?><urlset><url><loc>${server.origin}/from-sitemap</loc></url></urlset>`);
      return;
    }
    if (path === '/') {
      response.end('<html lang="en"><head><title>Home</title></head><body><main><h1>Home</h1><a href="/z-last">Z</a><a href="/a-first">A</a><a href="/broken">Broken</a><a href="https://example.com/out">External</a></main></body></html>');
      return;
    }
    if (path === '/a-first') {
      response.end('<html><head><title>A</title></head><body><main><h1>A</h1><a href="/shared">Shared</a></main></body></html>');
      return;
    }
    if (path === '/z-last') {
      response.end('<html><head><title>Z</title></head><body><main><h1>Z</h1><a href="/shared">Shared</a></main></body></html>');
      return;
    }
    if (path === '/from-sitemap') {
      response.end('<html><head><title>Sitemap</title></head><body><main><h1>Map</h1></main></body></html>');
      return;
    }
    if (path === '/guide.md') {
      response.setHeader('content-type', 'text/markdown');
      response.end('# Guide\n\nUseful guide content.');
      return;
    }
    if (path === '/shared') {
      response.end('<html><head><title>Shared</title></head><body><main><h1>Shared</h1></main></body></html>');
      return;
    }
    response.statusCode = 404;
    response.end('not found');
  });
  t.after(() => server.close());

  const inventory = await buildHttpInventory(server.origin, {
    ...testOptions,
    maxPages: 10,
    maxDepth: 2,
    totalTimeoutMs: 2_000,
  });

  assert.deepEqual(
    inventory.pages.map((page) => page.url),
    [
      `${server.origin}/`,
      `${server.origin}/a-first`,
      `${server.origin}/from-sitemap`,
      `${server.origin}/guide.md`,
      `${server.origin}/shared`,
      `${server.origin}/z-last`,
    ],
  );
  assert.deepEqual(
    [...inventory.resources.keys()],
    ['agents', 'llms.txt', 'openapi', 'permissions', 'robots.txt', 'sitemap.xml', 'skill'],
  );
  assert.equal(counts.get('/'), 1);
  assert.equal(counts.get('/shared'), 1);
  assert.equal(counts.get('/robots.txt'), 1);
  assert.equal(counts.get('/llms.txt'), 1);
  assert.equal(counts.get('/sitemap.xml'), 1);
  assert.equal(inventory.stats.networkRequests, 21);
  assert.equal(inventory.pages.find((page) => page.url?.endsWith('/'))?.title, 'Home');
  assert.equal(inventory.pages.some((page) => page.url?.startsWith('https://example.com')), false);
  assert.equal(inventory.links.find((link) => link.to === `${server.origin}/broken`)?.status, 404);
  assert.equal(
    inventory.responses?.find((response) => response.requestedUrl === `${server.origin}/broken`)?.status,
    404,
  );
});

void test('HTTP inventory enforces page and depth limits', async (t) => {
  const server = await startServer((request, response) => {
    const path = request.url ?? '/';
    if (path === '/robots.txt' || path === '/llms.txt' || path === '/sitemap.xml') {
      response.statusCode = 404;
      response.end('missing');
      return;
    }
    const step = path === '/' ? 0 : Number(path.slice(1));
    response.setHeader('content-type', 'text/html');
    response.end(`<html><body><main><h1>${step}</h1><a href="/${step + 1}">next</a></main></body></html>`);
  });
  t.after(() => server.close());

  const inventory = await buildHttpInventory(server.origin, {
    ...testOptions,
    maxPages: 2,
    maxDepth: 1,
    totalTimeoutMs: 2_000,
  });

  assert.equal(inventory.pages.length, 2);
  assert.deepEqual(inventory.pages.map((page) => page.depth), [0, 1]);
  assert.equal(inventory.limitReached, true);
});

void test('HTTP inventory accepts an external audit cancellation signal', async (t) => {
  const server = await startServer((request, response) => {
    if (request.url === '/robots.txt' || request.url === '/llms.txt' || request.url === '/sitemap.xml') {
      response.statusCode = 404;
      response.end('missing');
      return;
    }
    setTimeout(() => response.end('<html><body><main>late</main></body></html>'), 200);
  });
  t.after(() => server.close());

  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('cancelled by test')), 10);
  const inventory = await buildHttpInventory(server.origin, {
    ...testOptions,
    maxPages: 10,
    maxDepth: 2,
    totalTimeoutMs: 1_000,
  }, { signal: controller.signal });

  assert.equal(inventory.pages.length, 0);
  assert(inventory.diagnostics.some((diagnostic) => diagnostic.id === 'http/audit-aborted'));
});
