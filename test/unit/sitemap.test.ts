import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';

import { parseSitemapDocument } from '../../src/utils/sitemap.js';

describe('Sitemap parser', () => {
  it('extracts decoded locations from valid protocol documents', () => {
    assert.deepEqual(
      parseSitemapDocument('<urlset><url><loc>https://example.test/a&amp;b</loc></url></urlset>'),
      { ok: true, kind: 'urlset', locations: ['https://example.test/a&b'] },
    );
  });

  it('rejects malformed and adversarially nested input within a bounded time', () => {
    const adversarial = `<urlset>${'<loc>'.repeat(50_000)}`;
    const startedAt = performance.now();
    const parsed = parseSitemapDocument(adversarial);
    const elapsedMs = performance.now() - startedAt;

    assert.equal(parsed.ok, false);
    assert.ok(elapsedMs < 500, `adversarial sitemap parse took ${elapsedMs.toFixed(1)} ms`);
  });
});
