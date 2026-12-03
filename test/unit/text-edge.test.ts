import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';

import { analyzePage, isPagePath } from '../../src/inventory/analyze.js';
import {
  contentHash,
  countTokens,
  extractMarkdownHeadings,
  extractMarkdownLinks,
  normalizeWhitespace,
  parseFrontmatter,
  stripMarkdown,
} from '../../src/utils/text.js';

describe('text utilities edge cases', () => {
  it('normalizes whitespace, hashes deterministically, and handles empty tokens', () => {
    assert.equal(normalizeWhitespace('  one\n\t two  '), 'one two');
    assert.equal(contentHash('same'), contentHash('same'));
    assert.notEqual(contentHash('same'), contentHash('different'));
    assert.equal(countTokens(''), 0);
    assert.ok(countTokens('Useful documentation text.') > 0);
  });

  it('parses quoted CRLF frontmatter and leaves malformed frontmatter untouched', () => {
    const parsed = parseFrontmatter('---\r\ntitle: "Guide"\r\nlang: \'en\'\r\nempty line\r\n---\r\n# Body');
    assert.deepEqual(parsed.attributes, { title: 'Guide', lang: 'en' });
    assert.equal(parsed.body, '# Body');

    const noFrontmatter = parseFrontmatter('# Plain');
    assert.deepEqual(noFrontmatter, { attributes: {}, body: '# Plain' });

    const malformed = '---\ntitle: Never closed\n# Body';
    assert.deepEqual(parseFrontmatter(malformed), { attributes: {}, body: malformed });
  });

  it('ignores fenced code while extracting Markdown headings and links', () => {
    const markdown = [
      '# Real heading ###',
      '[Real link](/guide "Guide title")',
      '![Image](image.png)',
      '```md',
      '## Fake heading',
      '[Fake link](/fake)',
      '```',
      '~~~',
      '### Also fake',
      '~~~',
    ].join('\n');

    assert.deepEqual(extractMarkdownHeadings(markdown), [{ level: 1, text: 'Real heading' }]);
    assert.deepEqual(extractMarkdownLinks(markdown), [{ text: 'Real link', href: '/guide' }]);
  });

  it('recovers a valid link that begins inside a malformed link destination', () => {
    assert.deepEqual(
      extractMarkdownLinks('[broken](prefix[Real\nlabel](/guide)'),
      [{ text: 'Real label', href: '/guide' }],
    );
  });

  it('strips common Markdown constructs into useful prose', () => {
    const text = stripMarkdown([
      '<!-- hidden -->',
      '# Title',
      '> Quote',
      '- Item with **bold**',
      '1. Numbered with [link](/target)',
      '![Alt text](image.png)',
      '`inline` and ~~old~~',
    ].join('\n'));
    assert.equal(text.includes('hidden'), false);
    assert.match(text, /Title Quote Item with bold Numbered with link Alt text inline and old/);
  });

  it('scans adversarial unmatched Markdown delimiters within a bounded time', () => {
    const markdown = [
      '```js\n'.repeat(12_000),
      '<!--'.repeat(12_000),
      '!['.repeat(12_000),
      '['.repeat(12_000),
    ].join('\n');

    const startedAt = performance.now();
    assert.deepEqual(extractMarkdownLinks(markdown), []);
    assert.ok(stripMarkdown(markdown).length > 0);
    const elapsedMs = performance.now() - startedAt;

    assert.ok(elapsedMs < 300, `adversarial Markdown scan took ${elapsedMs.toFixed(1)} ms`);
  });
});

describe('page analysis edge cases', () => {
  it('recognizes supported extensions and rejects unknown page kinds', () => {
    for (const path of ['index.HTML', 'page.htm', 'guide.md', 'component.MDX']) {
      assert.equal(isPagePath(path), true, path);
    }
    assert.equal(isPagePath('feed.xml'), false);
    assert.equal(analyzePage('feed.xml', '<feed/>'), null);
  });

  it('uses article/body fallbacks and removes boilerplate and executable content', () => {
    const html = `<!doctype html><html><head>
      <title> Edge Guide </title>
      <meta name="description" content="  Useful guide.  ">
      <meta name="robots" content="NOINDEX, FOLLOW">
      <link rel="canonical" href="/edge">
      <link rel="alternate" type="text/markdown" href="/edge.md">
      <link rel="describedby" href="/llms.txt">
      <script>window.bad = true</script>
      <script type="application/ld+json">{"@type":"Article"}</script>
      <script type="application/ld+json">{bad json}</script>
      <style>.hidden{}</style>
    </head><body><header>Header noise</header><article>
      <h1>Edge Guide</h1><h3>Skipped level</h3>
      <a href="/one" rel="nofollow external"> One </a>
      <a>Missing href</a><nav>Nav noise</nav><p>Useful article text.</p>
    </article><footer>Footer noise</footer></body></html>`;
    const page = analyzePage('edge.html', html, { source: 'http', url: 'https://example.test/edge' });
    assert.ok(page);
    assert.equal(page.kind, 'html');
    assert.equal(page.hasMain, false);
    assert.equal(page.title, 'Edge Guide');
    assert.equal(page.description, 'Useful guide.');
    assert.equal(page.canonical, '/edge');
    assert.equal(page.robots, 'noindex, follow');
    assert.equal(page.text.includes('Nav noise'), false);
    assert.equal(page.fullText.includes('window.bad'), false);
    assert.equal(page.jsonLdErrors, 1);
    assert.deepEqual(page.structuredData, [{ '@type': 'Article' }]);
    assert.deepEqual(page.linkDetails.map(({ href, type }) => [href, type]), [
      ['/one', null],
      ['/edge.md', 'text/markdown'],
      ['/llms.txt', null],
    ]);
    assert.deepEqual(page.headings.map(({ level }) => level), [1, 3]);

    const restrictive = analyzePage('robots.html', '<html><head><meta name="robots" content="index, follow"><meta name="robots" content="noindex, nofollow"></head><body><main><h1>Robots</h1></main></body></html>');
    assert.equal(restrictive?.robots, 'index, follow, noindex, nofollow');
  });

  it('handles empty HTML and explicit page kinds', () => {
    const empty = analyzePage('route', '', { kind: 'html', mediaType: 'application/xhtml+xml' });
    assert.ok(empty);
    assert.equal(empty.mediaType, 'application/xhtml+xml');
    assert.equal(empty.text, '');
    assert.equal(empty.usefulContentRatio, 0);
    assert.equal(empty.hasMain, false);

    const bodyOnly = analyzePage('route', '<body><h1>Body</h1><p>Only body.</p></body>', { kind: 'html' });
    assert.ok(bodyOnly);
    assert.match(bodyOnly.text, /Only body/);
  });

  it('bounds adversarial DOM records, text, and oversized metadata', () => {
    const anchors = '<a href="/next">Next</a>'.repeat(45_000);
    const startedAt = performance.now();
    const page = analyzePage('many-links.html', `<html><body>${anchors}</body></html>`);
    const elapsedMs = performance.now() - startedAt;

    assert.ok(page);
    assert.equal(page.analysisTruncated, true);
    assert.ok(page.linkDetails.length > 0 && page.linkDetails.length <= 1_000);
    assert.ok(elapsedMs < 2_500, `bounded HTML analysis took ${elapsedMs.toFixed(1)} ms`);

    const metadata = analyzePage('metadata.html', `<meta name="robots" content="${'x,'.repeat(300_000)}">`);
    assert.ok(metadata);
    assert.equal(metadata.analysisTruncated, true);
    assert.ok((metadata.robots?.split(',').length ?? 0) <= 64);

    const tagBombStartedAt = performance.now();
    const tagBomb = analyzePage('tag-bomb.html', '<a>'.repeat(300_000));
    assert.ok(tagBomb);
    assert.equal(tagBomb.analysisTruncated, true);
    assert.ok(performance.now() - tagBombStartedAt < 1_000);

    const oversizedJsonLd = analyzePage(
      'json-ld.html',
      `<script type="application/ld+json">${JSON.stringify({ value: 'x'.repeat(20_000) })}</script>`,
      { maxStructuredDataCharacters: 1_024 },
    );
    assert.ok(oversizedJsonLd);
    assert.equal(oversizedJsonLd.analysisTruncated, true);
    assert.equal(oversizedJsonLd.structuredData.length, 0);
    assert.equal(oversizedJsonLd.structuredDataCharactersAnalyzed, 0);

    const oversizedLink = analyzePage(
      'link-budget.html',
      `<main><a href="/${'x'.repeat(500)}">Link text</a></main>`,
      { maxLinkCharacters: 64 },
    );
    assert.ok(oversizedLink);
    assert.equal(oversizedLink.analysisTruncated, true);
    assert.equal(oversizedLink.linkDetails.length, 0);
    assert.equal(oversizedLink.linkCharactersAnalyzed, 0);

    const sourceLimited = analyzePage(
      'source-budget.html',
      `<main>${'content'.repeat(1_000)}</main>`,
      { maxSourceCharacters: 128 },
    );
    assert.ok(sourceLimited);
    assert.equal(sourceLimited.analysisTruncated, true);
    assert.ok(sourceLimited.sourceCharactersAnalyzed <= 128);
  });

  it('derives Markdown metadata, links, robots, and safe defaults', () => {
    const markdown = `---
title: "Frontmatter Guide"
description: Complete guide
language: en-GB
canonical: https://example.test/guide
robots: NOINDEX, FOLLOW
---
# Heading fallback ignored by title

## Setup

[Docs](/docs)
`;
    const page = analyzePage('guide.md', markdown, { path: 'guide.md' });
    assert.ok(page);
    assert.equal(page.kind, 'markdown');
    assert.equal(page.title, 'Frontmatter Guide');
    assert.equal(page.description, 'Complete guide');
    assert.equal(page.language, 'en-GB');
    assert.equal(page.canonical, 'https://example.test/guide');
    assert.equal(page.robots, 'noindex, follow');
    assert.equal(page.hasMain, true);
    assert.equal(page.usefulContentRatio, 1);
    assert.deepEqual(page.links, ['/docs']);

    const oversizedFrontmatter = analyzePage('oversized.md', `---
title: ${'t'.repeat(5_000)}
description: ${'d'.repeat(5_000)}
language: ${'l'.repeat(200)}
canonical: https://example.test/${'c'.repeat(10_000)}
robots: ${'index,'.repeat(80)}
---
# Body`);
    assert.ok(oversizedFrontmatter);
    assert.equal(oversizedFrontmatter.analysisTruncated, true);
    assert.equal(oversizedFrontmatter.title?.length, 4_096);
    assert.equal(oversizedFrontmatter.description?.length, 4_096);
    assert.equal(oversizedFrontmatter.language?.length, 128);
    assert.equal(oversizedFrontmatter.canonical?.length, 8_192);
    assert.ok((oversizedFrontmatter.robots?.split(',').length ?? 0) <= 64);
    assert.ok(oversizedFrontmatter.textCharactersAnalyzed > oversizedFrontmatter.usefulText.length);

    const empty = analyzePage('empty.md', '');
    assert.ok(empty);
    assert.equal(empty.usefulContentRatio, 0);
    assert.equal(empty.title, undefined);
  });
});
