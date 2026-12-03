import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveConfig } from '../../src/config.js';
import { runRules } from '../../src/engine/index.js';
import { allRules, getRule } from '../../src/rules/index.js';
import type { AuditInventory, PageRecord, ResourceRecord } from '../../src/types.js';

function resource(key: string, content: string, mediaType = 'text/plain'): ResourceRecord {
  return { key, content, mediaType, bytes: Buffer.byteLength(content) };
}

function page(overrides: Partial<PageRecord> = {}): PageRecord {
  const content = '<html lang="en"><head><title>Fast API Guide</title><meta name="description" content="A complete guide for agents and developers."><link rel="canonical" href="https://example.com/docs/guide"><script type="application/ld+json">{"@context":"https://schema.org","@type":"TechArticle"}</script></head><body><main><h1>Fast API Guide</h1><h2>Install</h2><p>This detailed guide explains the API, its inputs, outputs, limits, errors, and examples for reliable integrations. It contains enough original information to be useful to both people and automated agents.</p><pre><code>npm install example</code></pre><a href="/docs/guide.md">Markdown</a></main></body></html>';
  return {
    id: 'https://example.com/docs/guide',
    source: 'http',
    mediaType: 'text/html',
    content,
    text: 'Fast API Guide Install This detailed guide explains the API, its inputs, outputs, limits, errors, and examples for reliable integrations. It contains enough original information to be useful to both people and automated agents.',
    bytes: Buffer.byteLength(content),
    links: ['https://example.com/docs/guide.md'],
    url: 'https://example.com/docs/guide',
    title: 'Fast API Guide',
    description: 'A complete guide for agents and developers.',
    language: 'en',
    canonical: 'https://example.com/docs/guide',
    headings: [{ level: 1, text: 'Fast API Guide' }, { level: 2, text: 'Install' }],
    hasMain: true,
    structuredData: [{ '@context': 'https://schema.org', '@type': 'TechArticle' }],
    tokens: 220,
    usefulContentRatio: 0.82,
    contentHash: 'unique-guide',
    modifiedAt: '2026-11-20',
    status: 200,
    depth: 1,
    ...overrides,
  };
}

function healthyInventory(): AuditInventory {
  const pages = [
    page(),
    page({
      id: 'https://example.com/docs/guide.md',
      url: 'https://example.com/docs/guide.md',
      mediaType: 'text/markdown',
      content: '# Fast API Guide\n\n## Install\n\nDetailed original Markdown documentation with API inputs, outputs, limits, errors, and examples for reliable integrations.',
      text: 'Fast API Guide Install Detailed original Markdown documentation with API inputs, outputs, limits, errors, and examples for reliable integrations.',
      links: [],
      contentHash: 'unique-markdown',
      structuredData: [],
      usefulContentRatio: 1,
      tokens: 80,
    }),
  ];

  return {
    target: { mode: 'http', value: 'https://example.com' },
    pages,
    resources: new Map([
      ['robots.txt', resource('robots.txt', 'User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml')],
      ['sitemap.xml', resource('sitemap.xml', '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/docs/guide</loc><lastmod>2026-11-20</lastmod></url></urlset>', 'application/xml')],
      ['llms.txt', resource('llms.txt', '# Example API\n\n> Reliable API documentation for agents.\n\n## Docs\n- [Fast API Guide](https://example.com/docs/guide.md): installation, inputs, outputs, limits and errors')],
      ['AGENTS.md', resource('AGENTS.md', '# Example API Agent Instructions\n\n## Project Overview\nAPI docs.\n\n## Commands\n- npm test\n\n## Project Structure\n- src/\n- docs/')],
      ['skill.md', resource('skill.md', '---\nname: example-api\ndescription: Use the Example API reliably\n---\n\n## Inputs\nAPI URL\n\n## Constraints\nRate limit 100/minute')],
      ['agent-permissions.json', resource('agent-permissions.json', '{"version":"1.0","rateLimits":{"default":"100/minute"}}', 'application/json')],
      ['openapi.json', resource('openapi.json', '{"openapi":"3.1.0","info":{"title":"Example","version":"1.0.0"},"paths":{}}', 'application/json')],
    ]),
    links: [{ from: pages[0]!.id, to: pages[1]!.id, internal: true, status: 200 }],
    diagnostics: [],
    stats: { filesRead: 0, requests: 9, bytesRead: 4_000, durationMs: 20 },
  };
}

describe('rule catalog', () => {
  it('contains sixteen unique rules worth exactly 100 points', () => {
    assert.equal(allRules.length, 16);
    assert.equal(new Set(allRules.map((rule) => rule.meta.id)).size, 16);
    assert.equal(allRules.reduce((sum, rule) => sum + rule.meta.weight, 0), 100);
  });

  it('gives a complete, agent-ready site an A without execution errors', async () => {
    const inventory = healthyInventory();
    const report = await runRules(allRules, { inventory, config: resolveConfig() }, {
      date: () => new Date('2026-12-03T00:00:00.000Z'),
    });

    assert.equal(report.incomplete, false);
    assert.equal(report.summary.errored, 0);
    assert.equal(report.maxScore, 100);
    assert.equal(report.grade, 'A');
    assert.ok(report.percentage >= 90);
  });

  it('reports evidence when major discovery signals are missing', async () => {
    const inventory = healthyInventory();
    inventory.resources.clear();
    const discoveryRules = allRules.filter((rule) => rule.meta.category === 'discovery');
    const report = await runRules(discoveryRules, { inventory, config: resolveConfig() });

    assert.ok(report.percentage < 50);
    assert.ok(report.findings.some((finding) => finding.remediation));
    assert.ok(report.findings.every((finding) => finding.ruleId?.startsWith('discovery/')));
  });

  it('detects documentation paths blocked for representative AI crawlers', async () => {
    const inventory = healthyInventory();
    inventory.resources.set('robots.txt', resource('robots.txt', 'User-agent: GPTBot\nDisallow: /docs\n\nUser-agent: *\nAllow: /'));
    const rule = getRule('discovery/robots');
    assert.ok(rule);

    const report = await runRules([rule], { inventory, config: resolveConfig() });
    assert.equal(report.results[0]?.outcome, 'fail');
    assert.ok(report.findings.some((finding) => finding.evidence?.includes('GPTBot')));
  });

  it('keeps normalized output order stable across repeated concurrent runs', async () => {
    const inventory = healthyInventory();
    const config = resolveConfig({ limits: { concurrency: 16 } });
    const runs = await Promise.all(Array.from({ length: 20 }, async () => {
      const report = await runRules([...allRules].reverse(), { inventory, config }, {
        date: () => new Date('2026-12-03T00:00:00.000Z'),
        now: (() => { let tick = 0; return () => tick++; })(),
      });
      return report.results.map((result) => result.ruleId).join(',');
    }));

    assert.equal(new Set(runs).size, 1);
  });
});
