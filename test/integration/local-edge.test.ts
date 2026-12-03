import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';

import { buildLocalInventory } from '../../src/inventory/local.js';

void test('local inventory applies its deterministic file limit before reading', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-file-limit-'));
  await Promise.all([
    writeFile(join(root, 'a.html'), '<main><h1>A</h1></main>'),
    writeFile(join(root, 'b.md'), '# B'),
    writeFile(join(root, 'openapi.json'), '{}'),
    writeFile(join(root, 'robots.txt'), 'User-agent: *'),
    writeFile(join(root, 'z.md'), '# Z'),
  ]);

  const inventory = await buildLocalInventory(root, {
    limits: {
      maxFiles: 2,
      maxPages: 10,
      maxFileBytes: 1_024,
      maxTotalBytes: 4_096,
    },
  });

  assert.deepEqual(inventory.files.map((file) => file.path), ['a.html', 'b.md']);
  assert.equal(inventory.stats.filesDiscovered, 5);
  assert.equal(inventory.stats.skippedFiles, 3);
  assert.deepEqual(inventory.issues, [{
    code: 'file-limit',
    path: null,
    message: 'File limit 2 reached; 3 eligible files were skipped.',
  }]);
  assert.equal(inventory.diagnostics[0]?.id, 'local/file-limit');
});

void test('local inventory rejects invalid limits and classifies root resources', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-resource-types-'));
  await mkdir(join(root, 'ignored'));
  await Promise.all([
    writeFile(join(root, 'AGENTS.md'), '# Agent instructions'),
    writeFile(join(root, 'guide.mdx'), '# Guide\n\n[Relative](child.md) [Mail](mailto:docs@example.test)'),
    writeFile(join(root, 'openapi.json'), '{"openapi":"3.1.0"}'),
    writeFile(join(root, 'robots.txt'), 'User-agent: *'),
    writeFile(join(root, 'sitemap.xml'), '<urlset/>'),
    writeFile(join(root, 'asset.css'), 'body {}'),
    writeFile(join(root, 'ignored', 'hidden.md'), '# Hidden'),
  ]);

  await assert.rejects(() => buildLocalInventory(root, {
    ignore: ['ignored'],
    limits: {
      maxFiles: 0,
      maxPages: Number.NaN,
      maxFileBytes: -1,
      maxTotalBytes: Number.POSITIVE_INFINITY,
    },
  }), /positive safe integer/);

  const inventory = await buildLocalInventory(root, {
    ignore: ['ignored'],
    limits: {
      maxEntries: 100,
      maxFiles: 100,
      maxPages: 100,
      maxFileBytes: 10_000,
      maxTotalBytes: 100_000,
    },
  });

  assert.deepEqual([...inventory.resources.keys()], ['agents', 'openapi', 'robots', 'sitemap']);
  assert.equal(inventory.resources.get('agents')?.mediaType, 'text/markdown');
  assert.equal(inventory.resources.get('openapi')?.mediaType, 'application/json');
  assert.equal(inventory.resources.get('robots')?.mediaType, 'text/plain');
  assert.equal(inventory.resources.get('sitemap')?.mediaType, 'application/xml');
  assert.deepEqual(inventory.pages.map((page) => page.id), ['guide.mdx']);
  assert.equal(inventory.files.some((file) => file.path === 'asset.css'), false);
  assert.equal(inventory.files.some((file) => file.path.includes('hidden.md')), false);
  assert.equal(inventory.issues.length, 0);
  assert.deepEqual(
    inventory.links.map(({ internal, to }) => ({ internal, to })),
    [
      { internal: true, to: 'child.md' },
      { internal: false, to: 'mailto:docs@example.test' },
    ],
  );
});

void test('local inventory reports unreadable eligible files without aborting', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    t.skip('POSIX file permissions are unavailable or bypassed by this process');
    return;
  }

  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-read-error-'));
  const unreadable = join(root, 'blocked.md');
  await writeFile(unreadable, '# Blocked');
  await writeFile(join(root, 'readable.md'), '# Readable');
  await chmod(unreadable, 0o000);

  try {
    const inventory = await buildLocalInventory(root);
    assert.deepEqual(inventory.pages.map((page) => page.id), ['readable.md']);
    assert.ok(inventory.issues.some((item) => item.code === 'read-error' && item.path === 'blocked.md'));
    assert.ok(inventory.diagnostics.some((item) => item.id === 'local/read-error' && item.location === 'blocked.md'));
    assert.equal(inventory.stats.skippedFiles, 1);
  } finally {
    await chmod(unreadable, 0o600);
  }
});

void test('local traversal obeys entry limits and abort signals', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-entry-limit-'));
  await Promise.all([
    writeFile(join(root, 'a.md'), '# A'),
    writeFile(join(root, 'b.md'), '# B'),
    writeFile(join(root, 'c.md'), '# C'),
  ]);
  const limited = await buildLocalInventory(root, {
    limits: {
      maxEntries: 2,
      maxFiles: 10,
      maxPages: 10,
      maxFileBytes: 1_024,
      maxTotalBytes: 4_096,
    },
  });
  assert.ok(limited.issues.some((item) => item.code === 'entry-limit'));
  assert.ok(limited.files.length <= 2);

  const controller = new AbortController();
  controller.abort(new Error('stop local scan'));
  await assert.rejects(
    () => buildLocalInventory(root, { signal: controller.signal }),
    /stop local scan/,
  );

  const patternStartedAt = performance.now();
  await buildLocalInventory(root, {
    ignore: ['{a,b}'.repeat(20)],
    limits: { maxEntries: 3, maxFiles: 1, maxPages: 1, maxFileBytes: 1_000, maxTotalBytes: 1_000 },
  });
  assert.ok(performance.now() - patternStartedAt < 150);
  await assert.rejects(
    () => buildLocalInventory(root, { ignore: Array.from({ length: 257 }, () => 'ignored') }),
    /no more than 256/i,
  );
});

void test('local discovery caps aggregate retained path characters', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-path-budget-'));
  await Promise.all(Array.from({ length: 8 }, (_unused, index) => (
    writeFile(join(root, `${String(index).padStart(2, '0')}-${'x'.repeat(80)}.html`), '<main>Page</main>')
  )));

  const first = await buildLocalInventory(root, {
    limits: { maxDiscoveryCharacters: 256 },
  });
  const second = await buildLocalInventory(root, {
    limits: { maxDiscoveryCharacters: 256 },
  });

  assert.equal(first.pages.length, 0);
  assert.ok(first.issues.some((item) => item.code === 'discovery-limit'));
  assert.ok(first.diagnostics.some((item) => (
    item.id === 'local/discovery-limit' && item.severity === 'error'
  )));
  assert.deepEqual(first.issues, second.issues);
});

void test('local links into ignored paths remain unchecked instead of false-broken', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-ignored-link-'));
  await mkdir(join(root, 'generated'));
  await Promise.all([
    writeFile(join(root, 'index.html'), '<main><h1>Home</h1><a href="generated/guide.html">Generated</a><a href="missing.html">Missing</a></main>'),
    writeFile(join(root, 'generated', 'guide.html'), '<main><h1>Generated</h1></main>'),
  ]);

  const inventory = await buildLocalInventory(root, { ignore: ['**/generated/**'] });
  const generated = inventory.links.find((link) => link.to === 'generated/guide.html');
  const missing = inventory.links.find((link) => link.to === 'missing.html');

  assert.equal(generated?.internal, true);
  assert.equal(generated?.status, undefined);
  assert.equal(missing?.status, 404);
});

void test('local analysis safety limits are reported as incomplete errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-analysis-limit-'));
  await writeFile(join(root, 'large.html'), `<main>${'<a href="/next">Next</a>'.repeat(45_000)}</main>`);
  const inventory = await buildLocalInventory(root, {
    limits: {
      maxFileBytes: 2_000_000,
      maxTotalBytes: 2_000_000,
    },
  });

  assert.equal(inventory.pages[0]?.analysisTruncated, true);
  assert.ok(inventory.diagnostics.some((item) => (
    item.id === 'local/analysis-limit' && item.severity === 'error'
  )));
});

void test('local inventories cap aggregate analyzed links', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-link-limit-'));
  const linkHeavyPage = `<main>${'<a href="/same">Same</a>'.repeat(2_000)}</main>`;
  await Promise.all(Array.from({ length: 60 }, (_unused, index) => (
    writeFile(join(root, `${String(index).padStart(2, '0')}.html`), linkHeavyPage)
  )));

  const inventory = await buildLocalInventory(root);
  const retainedLinks = inventory.pages.reduce((total, page) => total + page.links.length, 0);
  assert.ok(retainedLinks >= 24_000 && retainedLinks <= 25_000);
  assert.ok(inventory.diagnostics.some((item) => (
    item.id === 'local/analysis-limit'
    && item.severity === 'error'
  )));
});

void test('local inventories cap aggregate parsed JSON-LD source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-json-ld-limit-'));
  const document = `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'Article',
    value: 'x'.repeat(200_000),
  })}</script><main><h1>Article</h1></main>`;
  await Promise.all(Array.from({ length: 7 }, (_unused, index) => (
    writeFile(join(root, `${index}.html`), document)
  )));

  const inventory = await buildLocalInventory(root, {
    limits: { maxFileBytes: 1_000_000, maxTotalBytes: 10_000_000 },
  });
  const retainedSource = inventory.pages.reduce(
    (total, page) => total + page.structuredDataCharactersAnalyzed,
    0,
  );

  assert.ok(retainedSource <= 1_000_000);
  assert.ok(inventory.pages.some((page) => page.analysisTruncated));
  assert.ok(inventory.diagnostics.some((item) => item.id === 'local/analysis-limit'));
});

void test('local inventories cap aggregate retained link characters', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-link-character-limit-'));
  await Promise.all(Array.from({ length: 3 }, (_unused, pageIndex) => {
    const links = Array.from({ length: 1_000 }, (_entry, linkIndex) => (
      `<a href="/${pageIndex}-${linkIndex}-${'x'.repeat(930)}">Link</a>`
    )).join('');
    return writeFile(join(root, `${pageIndex}.html`), `<main>${links}</main>`);
  }));

  const inventory = await buildLocalInventory(root, {
    limits: { maxFileBytes: 2_000_000, maxTotalBytes: 10_000_000 },
  });
  const retainedLinkCharacters = inventory.pages.reduce(
    (total, page) => total + page.linkCharactersAnalyzed,
    0,
  );

  assert.ok(retainedLinkCharacters <= 2_000_000);
  assert.ok(inventory.pages.some((page) => page.analysisTruncated));
  assert.ok(inventory.diagnostics.some((item) => item.id === 'local/analysis-limit'));
});

void test('local inventories cap aggregate parsed page source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-source-limit-'));
  const body = `<main>${'x'.repeat(850_000)}</main>`;
  await Promise.all(Array.from({ length: 6 }, (_unused, index) => (
    writeFile(join(root, `${index}.html`), body)
  )));

  const inventory = await buildLocalInventory(root, {
    limits: { maxFileBytes: 1_000_000, maxTotalBytes: 10_000_000 },
  });
  const analyzedSourceCharacters = inventory.pages.reduce(
    (total, page) => total + page.sourceCharactersAnalyzed,
    0,
  );

  assert.ok(analyzedSourceCharacters <= 5_000_000);
  assert.ok(inventory.pages.some((page) => page.analysisTruncated));
});
