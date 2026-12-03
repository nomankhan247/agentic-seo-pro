import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { formatMarkdown, formatSarif, formatTerminal } from '../../src/reporters/index.js';
import type { AuditReport, Finding, Grade } from '../../src/types.js';

function report(overrides: Partial<AuditReport> = {}): AuditReport {
  return {
    schemaVersion: '1.0.0',
    generatedAt: '2026-12-03T00:00:00.000Z',
    target: { mode: 'http', value: 'https://example.test' },
    profile: 'standard',
    incomplete: false,
    score: 100,
    maxScore: 100,
    percentage: 100,
    grade: 'A',
    durationMs: 4.5,
    categories: [{ category: 'content', score: 10, maxScore: 10, percentage: 100, passed: 1, failed: 0, skipped: 0, errored: 0 }],
    results: [{ ruleId: 'content/example-rule', title: 'Example Rule', description: 'Example description', category: 'content', outcome: 'pass', score: 10, maxScore: 10, weight: 10, findings: [], durationMs: 1 }],
    findings: [],
    summary: { passed: 1, failed: 0, skipped: 0, errored: 0, total: 1 },
    inventory: { filesRead: 0, requests: 1, bytesRead: 10, durationMs: 2 },
    ...overrides,
  };
}

function finding(overrides: Partial<Finding>): Finding {
  return {
    id: 'finding',
    ruleId: 'content/example-rule',
    severity: 'notice',
    confidence: 'medium',
    message: 'Message',
    ...overrides,
  };
}

function findingWithoutRule(overrides: Omit<Partial<Finding>, 'ruleId'>): Finding {
  const value = finding(overrides);
  delete value.ruleId;
  return value;
}

describe('reporter edge paths', () => {
  it('renders complete and incomplete Markdown reports with empty and escaped findings', () => {
    const empty = formatMarkdown(report());
    assert.match(empty, /No findings\./);
    assert.match(empty, /Status:\*\* Complete/);

    const item = findingWithoutRule({
      message: 'Bad | value\ncontinued',
      location: { url: 'https://example.test/a|b' },
      evidence: 'x | y',
      remediation: 'Fix | it',
    });
    const output = formatMarkdown(report({ incomplete: true, findings: [item] }));
    assert.match(output, /Incomplete because some evidence or checks were unavailable or truncated/);
    assert.doesNotMatch(output, /rules errored/);
    assert.match(output, /Bad \\| value continued/);
    assert.match(output, /Rule:\*\* `unknown`/);
    assert.match(output, /`https:\/\/example\.test\/a\|b`/);

    const sparseInventory = report({ inventory: { durationMs: 0 } });
    assert.match(formatMarkdown(sparseInventory), /Read 0 files and made 0 requests \(0 bytes\)/);
    assert.doesNotMatch(formatTerminal(sparseInventory, { color: false }), /undefined/);
  });

  it('pads dynamic code spans when untrusted values touch backtick fences', () => {
    const tracking = '![track](http://127.0.0.1:3000/secret)';
    const output = formatMarkdown(report({
      target: { mode: 'http', value: `\`target\` ${tracking}` },
      findings: [finding({ location: { path: `${tracking}\`` } })],
    }));

    assert.ok(output.includes(`\`\` \`target\` ${tracking} \`\``));
    assert.ok(output.includes(`\`\` ${tracking}\` \`\``));
  });

  it('maps every SARIF severity and location shape', () => {
    const findings = [
      finding({ id: 'error', severity: 'error', location: { path: 'a.ts', line: 2, column: 4 }, evidence: 'e', remediation: 'r' }),
      finding({ id: 'warning', severity: 'warning', location: { url: 'https://example.test/docs', line: 3 } }),
      findingWithoutRule({ id: 'notice', severity: 'notice' }),
    ];
    const sarif = JSON.parse(formatSarif(report({ findings }))) as {
      runs: Array<{ results: Array<{ ruleId: string; level: string; locations: Array<{ physicalLocation: { region?: { startLine: number; startColumn?: number } } }> }> }>;
    };
    const results = sarif.runs[0]?.results ?? [];
    assert.deepEqual(results.map((result) => result.level), ['error', 'warning', 'note']);
    assert.equal(results[0]?.locations[0]?.physicalLocation.region?.startColumn, 4);
    assert.equal(results[1]?.locations[0]?.physicalLocation.region?.startLine, 3);
    assert.deepEqual(results[2]?.locations, []);
    assert.equal(results[2]?.ruleId, 'unknown');
  });

  it('omits zero-based coordinates from SARIF regions', () => {
    const sarif = JSON.parse(formatSarif(report({
      findings: [finding({ location: { path: 'zero.ts', line: 0, column: 0 } })],
    }))) as {
      runs: Array<{ results: Array<{ locations: Array<{ physicalLocation: { region?: unknown } }> }> }>;
    };
    assert.equal(sarif.runs[0]?.results[0]?.locations[0]?.physicalLocation.region, undefined);
  });

  it('encodes local artifact paths as SARIF URI references', () => {
    const sarif = JSON.parse(formatSarif(report({
      findings: [finding({ location: { path: 'docs/foo bar#draft?.md', line: 1 } })],
    }))) as {
      runs: Array<{ results: Array<{ locations: Array<{ physicalLocation: { artifactLocation: { uri: string } } }> }> }>;
    };
    assert.equal(
      sarif.runs[0]?.results[0]?.locations[0]?.physicalLocation.artifactLocation.uri,
      'docs/foo%20bar%23draft%3F.md',
    );
  });

  it('normalizes absolute web URLs and omits malformed SARIF locations', () => {
    const sarif = JSON.parse(formatSarif(report({
      findings: [
        finding({ id: 'web', location: { url: 'https://example.test/a b#frag ment', line: 1 } }),
        finding({ id: 'invalid-web', location: { url: 'https://[' } }),
      ],
    }))) as {
      runs: Array<{ results: Array<{ locations: Array<{ physicalLocation: { artifactLocation: { uri: string } } }> }> }>;
    };
    const results = sarif.runs[0]?.results ?? [];
    assert.equal(
      results[0]?.locations[0]?.physicalLocation.artifactLocation.uri,
      'https://example.test/a%20b#frag%20ment',
    );
    assert.deepEqual(results[1]?.locations, []);
  });

  it('covers terminal grade bands, finding visibility, colors, and incomplete summaries', () => {
    const grades: Array<{ percentage: number; grade: Grade }> = [
      { percentage: 95, grade: 'A' },
      { percentage: 80, grade: 'B' },
      { percentage: 65, grade: 'C' },
      { percentage: 20, grade: 'F' },
    ];
    for (const value of grades) {
      const output = formatTerminal(report({ percentage: value.percentage, grade: value.grade, score: value.percentage }), { color: true });
      assert.match(output, new RegExp(`${value.grade} ${value.percentage}%`));
      assert.match(output, /\u001B\[/);
    }

    const findings = [
      finding({ id: 'e', severity: 'error', message: 'Error finding' }),
      finding({ id: 'w', severity: 'warning', message: 'Warning finding' }),
      findingWithoutRule({ id: 'n', severity: 'notice', message: 'Notice finding', remediation: 'Notice fix' }),
    ];
    const incomplete = report({
      incomplete: true,
      percentage: 50,
      grade: 'D',
      score: 50,
      categories: [{ category: 'trust', score: 0, maxScore: 10, percentage: 0, passed: 0, failed: 1, skipped: 0, errored: 1 }],
      findings,
      summary: { passed: 0, failed: 1, skipped: 0, errored: 1, total: 2 },
    });
    const concise = formatTerminal(incomplete, { color: false, verbose: false });
    assert.match(concise, /Error finding/);
    assert.match(concise, /Warning finding/);
    assert.doesNotMatch(concise, /Notice finding/);
    assert.match(concise, /1 errors/);
    assert.match(concise, /Audit incomplete/);

    const verbose = formatTerminal(incomplete, { color: false, verbose: true });
    assert.match(verbose, /Notice finding/);
    assert.match(verbose, /Fix: Notice fix/);
    assert.match(verbose, /\[unknown\]/);
  });

  it('escapes control sequences in terminal output and untrusted Markdown fields', () => {
    const unsafe = report({
      target: { mode: 'local', value: '/tmp/\u001B[2J`site`' },
      findings: [finding({
        message: 'unsafe\u001B[31m [click](https://attacker.test) message',
        location: { path: '<script>|`path`' },
      })],
    });
    const terminal = formatTerminal(unsafe, { color: false, verbose: true });
    assert.doesNotMatch(terminal, /\u001B/);
    assert.match(terminal, /\\u\{1b\}/);

    const markdown = formatMarkdown(unsafe);
    assert.doesNotMatch(markdown, /<script>/);
    assert.doesNotMatch(markdown, /\[click\]\(https:\/\/attacker\.test\)/);
    assert.match(markdown, /\\\[click\\\]\\\(https:\/\/attacker\.test\\\)/);
    assert.match(markdown, /&lt;script&gt;/);
    assert.match(markdown, /``.*`site`.*``/);
  });
});
