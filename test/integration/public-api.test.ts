import assert from 'node:assert/strict';
import { cp, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { audit, loadConfigFromDirectory } from '../../src/index.js';

const fixtureRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'local');

async function copyFixture(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  await cp(fixtureRoot, root, { recursive: true });
  return root;
}

async function startServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ origin: string; close(): Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

test('audit selects a local target and runs only explicitly included rules', async () => {
  const report = await audit(fixtureRoot, {
    rules: { include: ['discovery/robots'] },
  });

  assert.equal(report.target.mode, 'local');
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0]?.ruleId, 'discovery/robots');
  assert.equal(report.summary.errored, 0);
});

test('explicit options deeply override strict project configuration', async () => {
  const root = await copyFixture('agentic-seo-api-config-');
  await writeFile(join(root, '.agentic-seo.json'), JSON.stringify({
    profile: 'fast',
    limits: { maxPages: 1 },
    rules: { include: ['discovery/robots'] },
  }));

  const report = await audit(root, {
    profile: 'deep',
    limits: { maxPages: 2 },
    rules: { include: ['discovery/sitemap'] },
  });

  assert.equal(report.profile, 'deep');
  assert.equal(report.inventory.pages, 2);
  assert.deepEqual(report.results.map((result) => result.ruleId), ['discovery/sitemap']);
});

test('loads package.json agenticSeo when no dedicated config exists', async () => {
  const root = await copyFixture('agentic-seo-api-package-');
  await writeFile(join(root, 'package.json'), JSON.stringify({
    name: 'fixture',
    agenticSeo: {
      profile: 'fast',
      rules: { include: ['discovery/robots'] },
    },
  }));

  const loaded = await loadConfigFromDirectory(root);
  const report = await audit(root);

  assert.equal(loaded.profile, 'fast');
  assert.equal(report.profile, 'fast');
  assert.deepEqual(report.results.map((result) => result.ruleId), ['discovery/robots']);
});

test('rejects malformed and unknown project configuration', async () => {
  const malformed = await copyFixture('agentic-seo-api-malformed-');
  await writeFile(join(malformed, '.agentic-seo.json'), '{ nope');
  await assert.rejects(() => audit(malformed), /parse|json|configuration/i);

  const unknown = await copyFixture('agentic-seo-api-unknown-');
  await writeFile(join(unknown, '.agentic-seo.json'), JSON.stringify({ surprise: true }));
  await assert.rejects(() => audit(unknown), /surprise|unrecognized|unknown/i);
});

test('rejects unknown included or excluded rule IDs', async () => {
  await assert.rejects(
    () => audit(fixtureRoot, { rules: { include: ['not/a-rule'] } }),
    /unknown rule id.*not\/a-rule/i,
  );
  await assert.rejects(
    () => audit(fixtureRoot, { rules: { exclude: ['not/a-rule'] } }),
    /unknown rule id.*not\/a-rule/i,
  );
});

test('selects HTTP targets and applies the remote inventory adapter', async (t) => {
  const server = await startServer((request, response) => {
    if (request.url === '/') {
      response.setHeader('content-type', 'text/html');
      response.end('<html><head><title>Home</title></head><body><main><h1>Home</h1><p>This is substantial content for a deterministic remote page audit with enough useful text to be analyzed.</p></main></body></html>');
      return;
    }
    if (request.url === '/skill.md') {
      response.statusCode = 500;
      response.end('temporarily unavailable');
      return;
    }
    response.statusCode = 404;
    response.end('missing');
  });
  t.after(server.close);

  const report = await audit(server.origin, {
    network: { allowPrivateHosts: true },
    limits: { auditTimeoutMs: 2_000, requestTimeoutMs: 250, retries: 0 },
    rules: { include: ['crawlability/http-status'] },
  });

  assert.equal(report.target.mode, 'http');
  assert.equal(report.results[0]?.ruleId, 'crawlability/http-status');
  assert.equal(report.results[0]?.outcome, 'pass');
  assert.equal(report.incomplete, false, 'unselected optional resource probes must not poison the audit');
  assert.ok(report.durationMs >= report.inventory.durationMs, 'report duration must include acquisition');
});

test('enforces the overall audit deadline', async (t) => {
  const server = await startServer((_request, response) => {
    setTimeout(() => response.end('<html><body><main><h1>Late</h1></main></body></html>'), 100);
  });
  t.after(server.close);

  await assert.rejects(() => audit(server.origin, {
    network: { allowPrivateHosts: true },
    limits: { auditTimeoutMs: 10, requestTimeoutMs: 500, retries: 0 },
    rules: { include: ['crawlability/http-status'] },
  }), /abort|deadline|timeout/i);
});

test('discovers bounded root variants for live agent and API capability files', async (t) => {
  const server = await startServer((request, response) => {
    if (request.url === '/') {
      response.setHeader('content-type', 'text/html');
      response.end('<html lang="en"><head><title>Home</title></head><body><main><h1>Home</h1></main></body></html>');
      return;
    }
    if (request.url === '/CLAUDE.md') {
      response.end('# Project overview\n\n## Commands\nTest the project.\n\n## Structure\nSource files.\n\n## Constraints\nStay bounded.');
      return;
    }
    if (request.url === '/openapi.yaml') {
      response.end('openapi: 3.1.0\ninfo:\n  title: Example\n  version: 1.0.0\npaths: {}\n');
      return;
    }
    if (request.url === '/SKILL.md') {
      response.end('# Example skill\n\n## Inputs\nA target URL.\n\n## Constraints\nUse bounded requests.');
      return;
    }
    response.statusCode = 404;
    response.end('missing');
  });
  t.after(server.close);

  const report = await audit(server.origin, {
    network: { allowPrivateHosts: true },
    limits: { auditTimeoutMs: 2_000, requestTimeoutMs: 250, retries: 0 },
    rules: { include: ['capability/agent-instructions', 'capability/api-and-skill'] },
  });

  assert.deepEqual(report.results.map((result) => [result.ruleId, result.outcome]), [
    ['capability/agent-instructions', 'pass'],
    ['capability/api-and-skill', 'pass'],
  ]);
});
