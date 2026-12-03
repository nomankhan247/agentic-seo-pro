import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { formatJson, formatMarkdown, formatSarif, formatTerminal } from '../../src/reporters/index.js';
import type { AuditReport } from '../../src/types.js';

const report: AuditReport = {
  schemaVersion: '1.0.0',
  generatedAt: '2026-12-03T00:00:00.000Z',
  target: { mode: 'local', value: '/tmp/site' },
  profile: 'standard',
  incomplete: false,
  score: 92,
  maxScore: 100,
  percentage: 92,
  grade: 'A',
  durationMs: 42,
  categories: [{
    category: 'discovery',
    score: 7,
    maxScore: 8,
    percentage: 88,
    passed: 0,
    failed: 1,
    skipped: 0,
    errored: 0,
  }],
  results: [{
    ruleId: 'discovery/robots',
    title: 'AI crawler access',
    description: 'Checks crawler access.',
    category: 'discovery',
    outcome: 'fail',
    score: 7,
    maxScore: 8,
    weight: 8,
    durationMs: 2,
    summary: 'One path is blocked',
    findings: [{
      id: 'discovery/robots/blocked',
      ruleId: 'discovery/robots',
      severity: 'warning',
      confidence: 'high',
      message: 'GPTBot cannot access /docs.',
      location: { path: 'robots.txt', line: 2 },
      evidence: 'Disallow: /docs',
      remediation: 'Allow the intended documentation path.',
    }],
  }],
  findings: [{
    id: 'discovery/robots/blocked',
    ruleId: 'discovery/robots',
    severity: 'warning',
    confidence: 'high',
    message: 'GPTBot cannot access /docs.',
    location: { path: 'robots.txt', line: 2 },
    evidence: 'Disallow: /docs',
    remediation: 'Allow the intended documentation path.',
  }],
  summary: { passed: 0, failed: 1, skipped: 0, errored: 0, total: 1 },
  inventory: { filesRead: 7, requests: 0, bytesRead: 10_000, durationMs: 30 },
};

describe('reporters', () => {
  it('emits round-trippable versioned JSON with a trailing newline', () => {
    const output = formatJson(report);
    assert.equal(output.endsWith('\n'), true);
    assert.deepEqual(JSON.parse(output), report);
  });

  it('emits an actionable Markdown report', () => {
    const output = formatMarkdown(report);
    assert.match(output, /# Agentic SEO Pro Audit/);
    assert.match(output, /92%/);
    assert.match(output, /GPTBot cannot access \/docs/);
    assert.match(output, /Allow the intended documentation path/);
  });

  it('emits SARIF 2.1.0 with stable rule and location mapping', () => {
    const sarif = JSON.parse(formatSarif(report)) as {
      version: string;
      runs: Array<{
        tool: { driver: { rules: Array<{ id: string }> } };
        results: Array<{ ruleId: string; level: string; locations: unknown[] }>;
      }>;
    };
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0]?.tool.driver.rules[0]?.id, 'discovery/robots');
    assert.equal(sarif.runs[0]?.results[0]?.ruleId, 'discovery/robots');
    assert.equal(sarif.runs[0]?.results[0]?.level, 'warning');
    assert.equal(sarif.runs[0]?.results[0]?.locations.length, 1);
  });

  it('emits a concise terminal report without ANSI when color is disabled', () => {
    const output = formatTerminal(report, { color: false, verbose: true });
    assert.match(output, /Agentic SEO Pro/);
    assert.match(output, /A 92%/);
    assert.match(output, /1 failed/);
    assert.doesNotMatch(output, /\u001B\[/);
  });
});
