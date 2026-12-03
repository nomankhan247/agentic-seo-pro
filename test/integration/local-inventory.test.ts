import assert from 'node:assert/strict';
import { cp, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { buildLocalInventory } from '../../src/inventory/local.js';

const fixtureRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'local');

function config(overrides: Record<string, unknown> = {}) {
  return {
    ignore: ['ignored/**'],
    limits: {
      maxFiles: 100,
      maxPages: 50,
      maxFileBytes: 1024 * 1024,
      maxTotalBytes: 10 * 1024 * 1024,
    },
    ...overrides,
  };
}

test('builds one deterministic shared inventory with parsed page evidence', async () => {
  const inventory = await buildLocalInventory(fixtureRoot, config());

  assert.equal(inventory.mode, 'local');
  assert.deepEqual(inventory.pages.map((page) => page.id), ['docs/guide.md', 'index.html']);
  assert.deepEqual([...inventory.resources.keys()], ['agents', 'llms', 'robots', 'sitemap']);
  assert.equal(inventory.stats.pages, 2);
  assert.equal(inventory.stats.filesRead, inventory.files.length);
  assert.equal(inventory.issues.length, 0);

  const html = inventory.pages.find((page) => page.id === 'index.html');
  assert.ok(html);
  assert.equal(html.kind, 'html');
  assert.equal(html.title, 'Fixture Home');
  assert.equal(html.description, 'A deterministic fixture for inventory tests.');
  assert.equal(html.language, 'en');
  assert.equal(html.canonical, 'https://example.test/');
  assert.equal(html.robots, 'index, follow');
  assert.deepEqual(html.headings.map(({ level, text }) => [level, text]), [[1, 'Fixture Home'], [2, 'Examples']]);
  assert.equal(html.hasMain, true);
  assert.ok(html.text.includes('This useful main content'));
  assert.ok(!html.text.includes('Repeated navigation'));
  assert.ok((html.usefulContentRatio ?? 0) > 0 && (html.usefulContentRatio ?? 0) <= 1);
  assert.ok(html.tokens > 0);
  assert.match(html.contentHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(html.structuredData, [{ '@context': 'https://schema.org', '@type': 'TechArticle', headline: 'Fixture Home' }]);
  assert.deepEqual(html.links, ['/docs/guide.html', '/docs/guide.html', '/index.md']);

  const markdown = inventory.pages.find((page) => page.id === 'docs/guide.md');
  assert.ok(markdown);
  assert.equal(markdown.kind, 'markdown');
  assert.equal(markdown.title, 'Fixture Guide');
  assert.equal(markdown.description, 'Learn how the fixture works.');
  assert.equal(markdown.language, 'en');
  assert.equal(markdown.canonical, 'https://example.test/docs/guide');
  assert.deepEqual(markdown.headings.map(({ level, text }) => [level, text]), [[1, 'Fixture Guide'], [2, 'Setup']]);
  assert.deepEqual(markdown.links, ['/']);
  assert.equal(
    inventory.links.find((link) => link.from === 'docs/guide.md' && link.to === '/')?.status,
    200,
  );
  assert.equal(
    inventory.links.find((link) => link.from === 'index.html' && link.to === '/docs/guide.html')?.status,
    404,
  );
});

test('does not follow symlinks and produces byte-identical normalized ordering', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-local-'));
  await cp(fixtureRoot, root, { recursive: true });
  await symlink(join(root, 'docs'), join(root, 'linked-docs'));

  const first = await buildLocalInventory(root, config());
  const second = await buildLocalInventory(root, config());

  assert.equal(first.stats.symlinksSkipped, 1);
  assert.deepEqual(first.pages, second.pages);
  assert.deepEqual(first.files, second.files);
  assert.deepEqual(first.issues, second.issues);
});

test('enforces page, file-size, and total-byte limits with structured issues', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-limits-'));
  await cp(fixtureRoot, root, { recursive: true });
  await writeFile(join(root, 'a-large.md'), `# Large\n\n${'x'.repeat(2_000)}`);
  await writeFile(join(root, 'b-extra.md'), '# Extra\n\nExtra page.');
  await writeFile(join(root, 'c-extra.md'), '# Another\n\nAnother extra page.');

  const inventory = await buildLocalInventory(root, config({
    ignore: ['ignored/**'],
    limits: {
      maxFiles: 100,
      maxPages: 2,
      maxFileBytes: 512,
      maxTotalBytes: 20_000,
    },
  }));

  assert.equal(inventory.pages.length, 2);
  assert.ok(inventory.issues.some((issue) => issue.code === 'file-too-large' && issue.path === 'a-large.md'));
  assert.ok(inventory.issues.some((issue) => issue.code === 'page-limit'));
  assert.ok(!inventory.files.some((file) => file.path.startsWith('node_modules/')));
  assert.ok(!inventory.files.some((file) => file.path.startsWith('ignored/')));

  const byteLimited = await buildLocalInventory(root, config({
    ignore: ['ignored/**'],
    limits: {
      maxFiles: 100,
      maxPages: 50,
      maxFileBytes: 10_000,
      maxTotalBytes: 1,
    },
  }));
  assert.equal(byteLimited.stats.filesRead, 0);
  assert.ok(byteLimited.issues.some((issue) => issue.code === 'total-byte-limit'));
});

test('rejects a non-directory target with a clear error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-file-'));
  const target = join(root, 'file.html');
  await writeFile(target, '<h1>Not a directory</h1>');

  await assert.rejects(() => buildLocalInventory(target, config()), /must be a readable directory/i);
});
