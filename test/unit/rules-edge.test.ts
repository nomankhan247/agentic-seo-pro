import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';

import { resolveConfig } from '../../src/config.js';
import { getRule } from '../../src/rules/index.js';
import type {
  AuditInventory,
  InventoryResponse,
  LinkRecord,
  PageRecord,
  ResourceRecord,
  RuleEvaluation,
  TargetMode,
} from '../../src/types.js';

const substantialText = 'Detailed documentation explains inputs, outputs, constraints, examples, failure modes, recovery steps, and operational guidance so an automated agent can complete a task reliably.';

type PageOverrides = { [Key in keyof PageRecord]?: PageRecord[Key] | undefined };

function page(overrides: PageOverrides = {}): PageRecord {
  return {
    id: 'https://example.test/docs/guide',
    source: 'http',
    mediaType: 'text/html',
    content: '<main><h1>Guide</h1></main>',
    text: substantialText,
    bytes: 34,
    links: [],
    url: 'https://example.test/docs/guide',
    title: 'Guide',
    description: 'Complete guide.',
    language: 'en',
    canonical: 'https://example.test/docs/guide',
    headings: [{ level: 1, text: 'Guide' }, { level: 2, text: 'Setup' }],
    hasMain: true,
    structuredData: [{ '@context': 'https://schema.org', '@type': 'TechArticle' }],
    tokens: 100,
    usefulContentRatio: 0.8,
    contentHash: 'unique',
    status: 200,
    ...overrides,
  } as PageRecord;
}

function resource(
  key: string,
  content: string,
  overrides: Partial<ResourceRecord> = {},
): ResourceRecord {
  return {
    key,
    content,
    bytes: Buffer.byteLength(content),
    mediaType: 'text/plain',
    ...overrides,
  };
}

function inventory(options: {
  mode?: TargetMode;
  pages?: PageRecord[];
  resources?: Array<[string, ResourceRecord]>;
  links?: LinkRecord[];
  responses?: InventoryResponse[];
} = {}): AuditInventory {
  const mode = options.mode ?? 'http';
  return {
    target: {
      mode,
      value: mode === 'http' ? 'https://example.test/' : '/tmp/example',
    },
    pages: options.pages ?? [],
    resources: new Map(options.resources ?? []),
    links: options.links ?? [],
    ...(options.responses === undefined ? {} : { responses: options.responses }),
    diagnostics: [],
    stats: { filesRead: 0, requests: 0, bytesRead: 0, durationMs: 0 },
  };
}

async function evaluate(ruleId: string, value: AuditInventory): Promise<RuleEvaluation> {
  const rule = getRule(ruleId);
  assert.ok(rule, `missing rule ${ruleId}`);
  return rule.evaluate({ inventory: value, config: resolveConfig() });
}

describe('discovery rule edges', () => {
  it('handles missing robots and local fallback paths', async () => {
    const missing = await evaluate('discovery/robots', inventory({ mode: 'local' }));
    assert.equal(missing.outcome, 'fail');
    assert.equal(missing.score, 0);

    const blocked = await evaluate('discovery/robots', inventory({
      mode: 'local',
      resources: [[
        'semantic-robots-key',
        resource('robots', 'User-agent: *\nDisallow: /docs', { path: 'robots.txt' }),
      ]],
    }));
    assert.equal(blocked.outcome, 'fail');
    assert.match(blocked.findings[0]?.evidence ?? '', /GPTBot/);

    const unavailable = await evaluate('discovery/robots', inventory({
      resources: [['robots.txt', resource('robots.txt', '', { status: 404 })]],
    }));
    assert.equal(unavailable.outcome, 'fail');
    assert.match(unavailable.findings[0]?.message ?? '', /No robots\.txt/);

    const oversized = await evaluate('discovery/robots', inventory({
      resources: [['robots.txt', resource('robots.txt', '\n'.repeat(512 * 1024 + 1))]],
    }));
    assert.equal(oversized.outcome, 'error');
    assert.match(oversized.findings[0]?.message ?? '', /policy-analysis limit/i);
  });

  it('distinguishes valid, invalid, empty, and absent sitemaps', async () => {
    const valid = await evaluate('discovery/sitemap', inventory({
      resources: [['sitemap.xml', resource('sitemap.xml', '<urlset><url><loc>https://example.test/a</loc></url><url><loc>https://example.test/b</loc></url></urlset>')]],
    }));
    assert.equal(valid.outcome, 'pass');
    assert.match(valid.summary ?? '', /2 valid locations/);

    const invalidLocation = await evaluate('discovery/sitemap', inventory({
      resources: [['sitemap.xml', resource('sitemap.xml', '<urlset><url><loc>ftp://example.test/a</loc></url><url><loc>not a url</loc></url></urlset>')]],
    }));
    assert.equal(invalidLocation.outcome, 'fail');
    assert.equal(invalidLocation.score, 3);
    assert.match(invalidLocation.findings[0]?.evidence ?? '', /2 invalid/);

    const wrongRoot = await evaluate('discovery/sitemap', inventory({
      resources: [['sitemap.xml', resource('sitemap.xml', '<feed><loc>https://example.test/a</loc></feed>')]],
    }));
    assert.equal(wrongRoot.score, 0);

    const unclosed = await evaluate('discovery/sitemap', inventory({
      resources: [['sitemap.xml', resource('sitemap.xml', '<urlset><url><loc>https://example.test/a')]],
    }));
    assert.equal(unclosed.outcome, 'fail');
    assert.match(unclosed.findings[0]?.message ?? '', /could not be parsed/i);

    for (const malformedStructure of [
      '<urlset><garbage><loc>https://example.test/a</loc></garbage></urlset>',
      '<feed><urlset><url><loc>https://example.test/a</loc></url></urlset></feed>',
      'garbage<urlset><url><loc>https://example.test/a</loc></url></urlset>trailing',
      '<urlset bad=><url><loc>https://example.test/a</loc></url></urlset>',
      '<urlset><url><loc>https://example.test/a&b</loc></url></urlset>',
    ]) {
      const malformed = await evaluate('discovery/sitemap', inventory({
        resources: [['sitemap.xml', resource('sitemap.xml', malformedStructure)]],
      }));
      assert.equal(malformed.outcome, 'fail');
      assert.match(malformed.findings[0]?.message ?? '', /could not be parsed|valid urlset\/sitemapindex/i);
    }

    const absent = await evaluate('discovery/sitemap', inventory());
    assert.equal(absent.outcome, 'fail');
    assert.match(absent.findings[0]?.message ?? '', /No sitemap/);
  });

  it('scores complete, partial, oversized, and absent llms.txt files', async () => {
    const complete = await evaluate('discovery/llms-txt', inventory({
      resources: [['llms.txt', resource('llms.txt', '# API\n\n> Summary\n\n- [One](/one.md)\n- [Two](/two.md)')]],
    }));
    assert.equal(complete.outcome, 'pass');
    assert.match(complete.summary ?? '', /2 guided links/);

    const partial = await evaluate('discovery/llms-txt', inventory({
      resources: [['llms.txt', resource('llms.txt', '[HTML only](/guide)')]],
    }));
    assert.equal(partial.outcome, 'fail');
    assert.match(partial.findings[0]?.message ?? '', /H1 title/);
    assert.match(partial.findings[0]?.message ?? '', /Markdown targets/);

    const oversized = await evaluate('discovery/llms-txt', inventory({
      resources: [['llms.txt', resource('llms.txt', `# API\n\n> Summary\n\n[Guide](/guide.md)\n${'x'.repeat(50_001)}`)]],
    }));
    assert.equal(oversized.outcome, 'fail');
    assert.match(oversized.findings[0]?.message ?? '', /bounded length/);

    const absent = await evaluate('discovery/llms-txt', inventory());
    assert.equal(absent.score, 0);
  });
});

describe('capability rule edges', () => {
  it('checks missing, incomplete, and complete agent instructions', async () => {
    const missing = await evaluate('capability/agent-instructions', inventory());
    assert.equal(missing.score, 0);

    const incomplete = await evaluate('capability/agent-instructions', inventory({
      resources: [['AGENTS.md', resource('AGENTS.md', 'No useful headings here.')]],
    }));
    assert.equal(incomplete.outcome, 'fail');
    assert.match(incomplete.findings[0]?.evidence ?? '', /none/);

    const complete = await evaluate('capability/agent-instructions', inventory({
      resources: [['AGENTS.md', resource('AGENTS.md', 'Project overview\nCommands\nStructure\nConstraints')]],
    }));
    assert.equal(complete.outcome, 'pass');
  });

  it('handles JSON, YAML, partial, malformed, and absent capability documents', async () => {
    const absent = await evaluate('capability/api-and-skill', inventory());
    assert.equal(absent.score, 0);

    const openapiOnly = await evaluate('capability/api-and-skill', inventory({
      resources: [['openapi.json', resource('openapi.json', '{"swagger":"2.0"}')]],
    }));
    assert.equal(openapiOnly.score, 3);
    assert.match(openapiOnly.findings[0]?.message ?? '', /skill document/);

    const skillOnly = await evaluate('capability/api-and-skill', inventory({
      resources: [['skill.md', resource('skill.md', '# Agent capability')]],
    }));
    assert.equal(skillOnly.score, 3);
    assert.match(skillOnly.findings[0]?.message ?? '', /OpenAPI/);

    const yamlAndSkill = await evaluate('capability/api-and-skill', inventory({
      resources: [
        ['openapi.yaml', resource('openapi.yaml', 'openapi: 3.1.0')],
        ['skill.md', resource('skill.md', '## Inputs\nURL')],
      ],
    }));
    assert.equal(yamlAndSkill.outcome, 'pass');

    const queryBearing = await evaluate('capability/api-and-skill', inventory({
      resources: [
        ['openapi', resource('openapi', '{"openapi":"3.1.0"}', { url: 'https://example.test/openapi.json?v=1', status: 200 })],
        ['skill', resource('skill', '# Skill\n\n## Inputs\nTarget', { url: 'https://example.test/SKILL.md?raw=1', status: 200 })],
      ],
    }));
    assert.equal(queryBearing.outcome, 'pass');

    const swaggerAndSkill = await evaluate('capability/api-and-skill', inventory({
      mode: 'local',
      resources: [
        ['openapi', resource('openapi', '{"swagger":"2.0"}', { path: 'swagger.json' })],
        ['skill', resource('skill', '# Skill\n\n## Inputs\nTarget', { path: 'skill.md' })],
      ],
    }));
    assert.equal(swaggerAndSkill.outcome, 'pass');

    const malformed = await evaluate('capability/api-and-skill', inventory({
      resources: [['openapi.json', resource('openapi.json', '{broken')]],
    }));
    assert.equal(malformed.score, 0);

    const malformedYaml = await evaluate('capability/api-and-skill', inventory({
      resources: [
        ['openapi.yaml', resource('openapi.yaml', 'openapi: 3.1.0\n  broken: [')],
        ['skill.md', resource('skill.md', '## Inputs\nURL')],
      ],
    }));
    assert.equal(malformedYaml.outcome, 'fail');
    assert.equal(malformedYaml.score, 3);

    const nestedYaml = `openapi: 3.1.0\nx: ${'['.repeat(100_000)}${']'.repeat(100_000)}`;
    const nestedStartedAt = performance.now();
    const unsafeYaml = await evaluate('capability/api-and-skill', inventory({
      resources: [['openapi.yaml', resource('openapi.yaml', nestedYaml)]],
    }));
    assert.equal(unsafeYaml.outcome, 'error');
    assert.ok(performance.now() - nestedStartedAt < 250);
  });

  it('checks permission JSON and independent rate-limit signals', async () => {
    const absent = await evaluate('capability/permissions', inventory());
    assert.equal(absent.score, 0);
    assert.match(absent.findings[0]?.evidence ?? '', /missing\/invalid/);

    const jsonOnly = await evaluate('capability/permissions', inventory({
      resources: [['agent-permissions.json', resource('agent-permissions.json', '{"interactions":{"read":{"allowed":true}}}')]],
    }));
    assert.equal(jsonOnly.score, 1);
    assert.match(jsonOnly.findings[0]?.evidence ?? '', /rate limits: missing/);

    const rateOnly = await evaluate('capability/permissions', inventory({
      resources: [
        ['agent-permissions.json', resource('agent-permissions.json', '{broken')],
        ['skill.md', resource('skill.md', 'Rate limit: 100 requests per minute')],
      ],
    }));
    assert.equal(rateOnly.score, 1);
    assert.match(rateOnly.findings[0]?.evidence ?? '', /rate limits: present/);

    const complete = await evaluate('capability/permissions', inventory({
      resources: [['agent-permissions.json', resource('agent-permissions.json', '{"interactions":{"read":{"allowed":true}},"rateLimit":"100/minute"}')]],
    }));
    assert.equal(complete.outcome, 'pass');

    const rateLimitIsNotPermissionPolicy = await evaluate('capability/permissions', inventory({
      resources: [['agent-permissions.json', resource('agent-permissions.json', '{"rateLimit":"100/minute"}')]],
    }));
    assert.equal(rateLimitIsNotPermissionPolicy.outcome, 'fail');
    assert.equal(rateLimitIsNotPermissionPolicy.score, 1);

    const arrayIsNotAPolicy = await evaluate('capability/permissions', inventory({
      resources: [[
        'agent-permissions.json',
        resource('agent-permissions.json', '["100 requests per minute"]'),
      ]],
    }));
    assert.equal(arrayIsNotAPolicy.outcome, 'fail');
    assert.match(arrayIsNotAPolicy.findings[0]?.evidence ?? '', /missing\/invalid/);

    const digits = '9'.repeat(200_000);
    const startedAt = performance.now();
    const adversarial = await evaluate('capability/permissions', inventory({
      resources: [['skill.md', resource('skill.md', digits)]],
    }));
    const elapsedMs = performance.now() - startedAt;
    assert.equal(adversarial.score, 0);
    assert.ok(elapsedMs < 250, `rate-limit scan took ${elapsedMs.toFixed(1)} ms`);

    const oversizedPermissions = await evaluate('capability/permissions', inventory({
      resources: [[
        'agent-permissions.json',
        resource('agent-permissions.json', `{"permissions":"${'x'.repeat(512 * 1024)}"}`),
      ]],
    }));
    assert.equal(oversizedPermissions.outcome, 'error');
    assert.match(oversizedPermissions.findings[0]?.message ?? '', /safety limits/i);
  });
});

describe('crawlability and trust rule edges', () => {
  it('skips status checks without statuses and scores failing statuses', async () => {
    const skipped = await evaluate('crawlability/http-status', inventory({ pages: [page({ status: undefined })] }));
    assert.equal(skipped.outcome, 'skip');

    const result = await evaluate('crawlability/http-status', inventory({
      pages: [
        page({ id: 'ok', url: 'https://example.test/ok', status: 200 }),
        page({ id: 'bad', url: 'https://example.test/bad', status: 500 }),
        page({ id: 'early', url: 'https://example.test/early', status: 199 }),
      ],
    }));
    assert.equal(result.outcome, 'fail');
    assert.equal(result.findings.length, 2);
    assert.match(result.summary ?? '', /2 crawled pages failed/);

    const failedFetch = await evaluate('crawlability/http-status', inventory({
      pages: [],
      responses: [{
        requestedUrl: 'https://example.test/missing',
        finalUrl: 'https://example.test/missing',
        status: 404,
        depth: 1,
      }],
    }));
    assert.equal(failedFetch.outcome, 'fail');
    assert.match(failedFetch.findings[0]?.message ?? '', /HTTP 404/);

    const timedOut = await evaluate('crawlability/http-status', inventory({
      pages: [],
      responses: [{
        requestedUrl: 'https://example.test/slow',
        finalUrl: 'https://example.test/slow',
        status: null,
        depth: 1,
        errorCode: 'timeout',
        errorMessage: 'Request timed out',
      }],
    }));
    assert.equal(timedOut.outcome, 'error');
    assert.match(timedOut.findings[0]?.message ?? '', /timed out/i);
  });

  it('handles canonical passes, missing canonicals, noindex, and no HTML pages', async () => {
    const skipped = await evaluate('trust/canonical-indexability', inventory({
      pages: [page({ mediaType: 'text/markdown' })],
    }));
    assert.equal(skipped.outcome, 'skip');

    const localPass = await evaluate('trust/canonical-indexability', inventory({
      mode: 'local',
      pages: [page({ source: 'local', url: undefined, path: 'guide.html', canonical: '/guide.html' })],
    }));
    assert.equal(localPass.outcome, 'pass');

    const localMismatch = await evaluate('trust/canonical-indexability', inventory({
      mode: 'local',
      pages: [page({ source: 'local', url: undefined, path: 'guide.html', canonical: '/other.html' })],
    }));
    assert.equal(localMismatch.outcome, 'fail');

    const localProductionCanonical = await evaluate('trust/canonical-indexability', inventory({
      mode: 'local',
      pages: [page({ source: 'local', url: undefined, path: 'guide.html', canonical: 'https://docs.example.com/guide.html' })],
    }));
    assert.equal(localProductionCanonical.outcome, 'pass');

    const result = await evaluate('trust/canonical-indexability', inventory({
      pages: [
        page({ id: 'missing', url: 'https://example.test/missing', canonical: undefined }),
        page({ id: 'hidden', url: 'https://example.test/hidden', canonical: 'https://example.test/hidden', robots: 'noindex, follow' }),
      ],
    }));
    assert.equal(result.outcome, 'fail');
    assert.deepEqual(result.findings.map((item) => item.severity).sort(), ['error', 'warning']);

    const malformed = await evaluate('trust/canonical-indexability', inventory({
      pages: [page({ canonical: 'http://[' })],
    }));
    assert.equal(malformed.outcome, 'fail');
    assert.match(malformed.findings[0]?.message ?? '', /canonical/i);
  });

  it('skips absent internal links and reports broken internal links', async () => {
    const skipped = await evaluate('crawlability/internal-links', inventory({
      links: [{ from: 'a', to: 'https://external.test/', internal: false, status: 500 }],
    }));
    assert.equal(skipped.outcome, 'skip');

    const result = await evaluate('crawlability/internal-links', inventory({
      links: [
        { from: 'a', to: 'b', internal: true },
        { from: 'a', to: 'c', internal: true, status: 404 },
        { from: 'a', to: 'd', internal: true, status: 500 },
      ],
    }));
    assert.equal(result.outcome, 'fail');
    assert.equal(result.findings.length, 2);
    assert.match(result.summary ?? '', /2 internal links failed/);

    const uncheckedOnly = await evaluate('crawlability/internal-links', inventory({
      links: [{ from: 'a', to: 'unfetched', internal: true }],
    }));
    assert.equal(uncheckedOnly.outcome, 'skip');

    const mixed = await evaluate('crawlability/internal-links', inventory({
      links: [
        { from: 'a', to: 'checked', internal: true, status: 200 },
        { from: 'a', to: 'unfetched', internal: true },
      ],
    }));
    assert.equal(mixed.outcome, 'pass');
  });

  it('checks metadata completeness and structured-data presence', async () => {
    const metadataSkipped = await evaluate('trust/page-metadata', inventory());
    assert.equal(metadataSkipped.outcome, 'skip');

    const metadata = await evaluate('trust/page-metadata', inventory({
      pages: [
        page(),
        page({ id: 'incomplete', title: undefined, description: undefined, language: undefined }),
      ],
    }));
    assert.equal(metadata.outcome, 'fail');
    assert.match(metadata.findings[0]?.message ?? '', /title, description, language/);

    const structuredSkipped = await evaluate('trust/structured-data', inventory());
    assert.equal(structuredSkipped.outcome, 'skip');

    const structured = await evaluate('trust/structured-data', inventory({
      pages: [page(), page({ id: 'plain', structuredData: undefined })],
    }));
    assert.equal(structured.outcome, 'fail');
    assert.equal(structured.score, 2, 'a standard https://schema.org context is valid');
    assert.equal(structured.findings[0]?.severity, 'notice');
    assert.equal(structured.findings[0]?.confidence, 'medium');

    const malformedStructuredData = await evaluate('trust/structured-data', inventory({
      pages: [page({ structuredData: [{ '@type': 'TechArticle' }], jsonLdErrors: 1 })],
    }));
    assert.equal(malformedStructuredData.outcome, 'fail');
    assert.equal(malformedStructuredData.findings[0]?.severity, 'error');
    assert.match(malformedStructuredData.findings[0]?.message ?? '', /invalid JSON-LD/i);

    const arbitraryJson = await evaluate('trust/structured-data', inventory({
      pages: [page({ structuredData: [{ valid: true }], jsonLdErrors: 0 })],
    }));
    assert.equal(arbitraryJson.outcome, 'fail');
    assert.match(arbitraryJson.findings[0]?.message ?? '', /Schema\.org/i);
  });
});

describe('content rule edges', () => {
  it('checks missing, duplicate, jumped, and valid heading structures', async () => {
    const skipped = await evaluate('content/structure', inventory());
    assert.equal(skipped.outcome, 'skip');

    const result = await evaluate('content/structure', inventory({
      pages: [
        page({ id: 'missing', headings: undefined }),
        page({ id: 'jump', headings: [{ level: 1, text: 'One' }, { level: 3, text: 'Three' }] }),
        page({ id: 'duplicate', headings: [{ level: 1, text: 'One' }, { level: 1, text: 'Again' }] }),
        page({ id: 'no-main', hasMain: false }),
        page({ id: 'markdown', mediaType: 'text/markdown', headings: [{ level: 1, text: 'Valid' }], hasMain: false }),
      ],
    }));
    assert.equal(result.outcome, 'fail');
    assert.equal(result.findings.length, 4);
    assert.match(result.summary ?? '', /4 pages need structural fixes/);
  });

  it('skips unmeasured useful ratios and catches noisy pages at the boundary', async () => {
    const skipped = await evaluate('content/useful-ratio', inventory({
      pages: [page({ usefulContentRatio: undefined })],
    }));
    assert.equal(skipped.outcome, 'skip');

    const result = await evaluate('content/useful-ratio', inventory({
      pages: [
        page({ id: 'boundary', usefulContentRatio: 0.55 }),
        page({ id: 'noisy', usefulContentRatio: 0.1, url: undefined, path: undefined }),
      ],
    }));
    assert.equal(result.outcome, 'fail');
    assert.match(result.findings[0]?.evidence ?? '', /10% useful content/);
  });

  it('recognizes linked, paired, index, and missing Markdown alternatives', async () => {
    const skipped = await evaluate('content/markdown-alternatives', inventory());
    assert.equal(skipped.outcome, 'skip');

    const linked = page({ id: 'linked', url: 'https://example.test/linked', links: ['/linked.md?raw=1'] });
    const paired = page({ id: 'paired', url: 'https://example.test/paired.html' });
    const trailing = page({ id: 'trailing', url: 'https://example.test/trailing/' });
    const missing = page({ id: 'missing', url: 'https://example.test/missing' });
    const result = await evaluate('content/markdown-alternatives', inventory({
      pages: [
        linked,
        paired,
        trailing,
        missing,
        page({ id: 'paired-md', url: 'https://example.test/paired.md', mediaType: 'text/markdown' }),
        page({ id: 'index-md', url: 'https://example.test/trailing/index.md', mediaType: 'text/markdown' }),
      ],
    }));
    assert.equal(result.outcome, 'fail');
    assert.equal(result.findings.length, 1);
    assert.match(result.summary ?? '', /1 HTML page lack/);
  });

  it('classifies warning and error token-budget violations', async () => {
    const skipped = await evaluate('content/token-budget', inventory({
      pages: [page({ tokens: undefined })],
    }));
    assert.equal(skipped.outcome, 'skip');

    const result = await evaluate('content/token-budget', inventory({
      pages: [
        page({ id: 'boundary', tokens: 30_000 }),
        page({ id: 'warning', tokens: 30_001 }),
        page({ id: 'error', tokens: 50_001 }),
      ],
    }));
    assert.equal(result.outcome, 'fail');
    assert.deepEqual(result.findings.map((item) => item.severity).sort(), ['error', 'warning']);
    assert.match(result.summary ?? '', /2 pages exceed/);
  });

  it('detects thin, duplicated, unique, and hashless content', async () => {
    const skipped = await evaluate('content/duplicate-thin', inventory());
    assert.equal(skipped.outcome, 'skip');

    const result = await evaluate('content/duplicate-thin', inventory({
      pages: [
        page({ id: 'thin', text: 'short', contentHash: 'thin' }),
        page({ id: 'duplicate-one', contentHash: 'same' }),
        page({ id: 'duplicate-two', contentHash: 'same' }),
        page({ id: 'unique', contentHash: 'different' }),
        page({ id: 'hashless', contentHash: undefined }),
      ],
    }));
    assert.equal(result.outcome, 'fail');
    assert.equal(result.findings.length, 3);
    assert.ok(result.findings.some((item) => item.message.includes('less than 120')));
    assert.equal(result.findings.filter((item) => item.message.includes('duplicates')).length, 2);
    assert.match(result.summary ?? '', /3 pages are thin or duplicated/);
  });
});
