import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveConfig } from '../../src/config.js';
import { getGrade, runRules } from '../../src/engine/index.js';
import { isAuditReport } from '../../src/report-schema.js';
import type { AuditInventory, Rule, RuleContext, RuleEvaluation } from '../../src/types.js';

const inventory: AuditInventory = {
  target: { mode: 'local', value: '/tmp/site' },
  pages: [],
  resources: new Map(),
  links: [],
  diagnostics: [],
  stats: { filesRead: 0, requests: 0, bytesRead: 0, durationMs: 0 },
};

const context: RuleContext = {
  inventory,
  config: resolveConfig(),
};

function rule(
  id: string,
  weight: number,
  evaluate: () => RuleEvaluation | Promise<RuleEvaluation>,
  supports: Array<'local' | 'http'> = ['local', 'http'],
): Rule {
  return {
    meta: {
      id,
      title: id,
      description: `${id} description`,
      category: 'content',
      weight,
      supports,
    },
    evaluate,
  };
}

describe('runRules', () => {
  it('keeps output ordering stable even when rules finish out of order', async () => {
    const rules = [
      rule('z/slow', 5, async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { outcome: 'pass', findings: [] };
      }),
      rule('a/fast', 5, () => ({ outcome: 'pass', findings: [] })),
    ];

    const report = await runRules(rules, context, { concurrency: 2 });

    assert.deepEqual(report.results.map((result) => result.ruleId), ['a/fast', 'z/slow']);
    assert.equal(report.score, 10);
    assert.equal(report.maxScore, 10);
    assert.equal(report.percentage, 100);
  });

  it('enforces the configured concurrency bound', async () => {
    let active = 0;
    let peak = 0;
    const rules = Array.from({ length: 6 }, (_, index) => rule(`content/${index}`, 1, async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { outcome: 'pass', findings: [] };
    }));

    await runRules(rules, context, { concurrency: 2 });

    assert.equal(peak, 2);
  });

  it('isolates thrown rules and marks the report incomplete', async () => {
    const rules = [
      rule('content/broken', 10, () => {
        throw new Error('parser exploded');
      }),
      rule('content/healthy', 10, () => ({ outcome: 'pass', findings: [] })),
    ];

    const report = await runRules(rules, context, { concurrency: 2 });

    assert.equal(report.incomplete, true);
    assert.equal(report.summary.errored, 1);
    assert.equal(report.summary.passed, 1);
    assert.equal(report.score, 10);
    assert.equal(report.maxScore, 10);
    assert.equal(report.percentage, 100);
    assert.match(report.results[0]?.findings[0]?.message ?? '', /parser exploded/);

    const hostile = new Proxy(new Error('hidden'), {
      get(target, property, receiver) {
        if (property === 'message' || property === Symbol.toPrimitive) {
          throw new Error('hostile error accessor');
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    const hostileReport = await runRules([
      rule('content/hostile-error', 10, () => { throw hostile; }),
      rule('content/still-healthy', 10, () => ({ outcome: 'pass', findings: [] })),
    ], context);
    assert.equal(hostileReport.summary.errored, 1);
    assert.equal(hostileReport.summary.passed, 1);
    assert.match(hostileReport.results[0]?.findings[0]?.message ?? '', /unknown rule execution failure/i);
  });

  it('excludes unsupported and explicit skip outcomes from the denominator', async () => {
    const rules = [
      rule('content/http-only', 20, () => ({ outcome: 'pass', findings: [] }), ['http']),
      rule('content/not-applicable', 20, () => ({ outcome: 'skip', findings: [] })),
      rule('content/scored', 10, () => ({ outcome: 'fail', score: 4, findings: [] })),
    ];

    const report = await runRules(rules, context);

    assert.equal(report.summary.skipped, 2);
    assert.equal(report.score, 4);
    assert.equal(report.maxScore, 10);
    assert.equal(report.percentage, 40);
    assert.equal(report.grade, 'D');
  });

  it('marks an audit incomplete when every selected rule is unscorable', async () => {
    const report = await runRules([
      rule('content/not-applicable', 10, () => ({ outcome: 'skip', findings: [] })),
    ], context);

    assert.equal(report.maxScore, 0);
    assert.equal(report.incomplete, true);
    assert.match(report.findings[0]?.message ?? '', /no selected rule produced a scorable result/i);
  });

  it('rejects duplicate rule IDs because they destabilize findings and baselines', async () => {
    const duplicate = rule('content/duplicate', 1, () => ({ outcome: 'pass', findings: [] }));

    await assert.rejects(() => runRules([duplicate, duplicate], context), /duplicate rule id/i);
  });

  it('snapshots validated metadata and diagnostics before concurrent rule execution', async () => {
    const mutableRule = rule('content/mutable-meta', 5, () => ({ outcome: 'pass', findings: [] }));
    mutableRule.evaluate = () => {
      mutableRule.meta.weight = Number.NaN;
      context.inventory.diagnostics.push({
        id: 'mutated',
        severity: 'invalid' as never,
        message: 'Must not enter the report',
      });
      return { outcome: 'pass', findings: [] };
    };

    const report = await runRules([mutableRule], context);
    context.inventory.diagnostics.length = 0;

    assert.equal(report.results[0]?.weight, 5);
    assert.equal(report.results[0]?.maxScore, 5);
    assert.equal(report.findings.some((finding) => finding.id.includes('mutated')), false);
    assert.equal(isAuditReport(report), true);
  });

  it('sorts findings by stable finding ID', async () => {
    const report = await runRules([
      rule('content/findings', 5, () => ({
        outcome: 'fail',
        findings: [
          { id: 'z-last', severity: 'warning', confidence: 'high', message: 'last' },
          { id: 'a-first', severity: 'error', confidence: 'high', message: 'first' },
        ],
      })),
    ], context);

    assert.deepEqual(report.findings.map((finding) => finding.id), ['a-first', 'z-last']);
  });

  it('bounds generated findings and preserves baseline round trips', async () => {
    const report = await runRules([
      rule('content/many-findings', 5, () => ({
        outcome: 'fail',
        findings: Array.from({ length: 25_001 }, (_unused, index) => ({
          id: `finding-${index}`,
          severity: 'warning' as const,
          confidence: 'high' as const,
          message: `Finding ${index}`,
        })),
      })),
    ], context);

    assert.equal(report.incomplete, true);
    assert.ok(report.findings.length <= 2_001);
    assert.ok((report.results[0]?.findings.length ?? 0) <= 2_000);
    assert.ok(report.findings.some((finding) => finding.id === 'content/many-findings/finding-limit'));
    assert.equal(isAuditReport(report), true);
  });

  it('normalizes findings within a byte budget before retaining them', async () => {
    const shared = 'x'.repeat(100_000);
    const report = await runRules([
      rule('content/large-findings', 5, () => ({
        outcome: 'fail',
        findings: Array.from({ length: 5_000 }, (_unused, index) => ({
          id: `large-${index}`,
          severity: 'warning' as const,
          confidence: 'high' as const,
          message: shared,
          evidence: shared,
          remediation: shared,
        })),
      })),
    ], context);

    assert.equal(report.incomplete, true);
    assert.ok((report.results[0]?.findings.length ?? 0) < 100);
    assert.ok(report.findings.some((finding) => finding.id === 'content/large-findings/finding-limit'));
    assert.equal(isAuditReport(report), true);
  });

  it('rejects rule collections that cannot fit the public report schema', async () => {
    const rules = Array.from({ length: 257 }, (_unused, index) => (
      rule(`content/rule-${index}`, 1, () => ({ outcome: 'pass', findings: [] }))
    ));
    await assert.rejects(() => runRules(rules, context), /no more than 256 rules/i);
  });

  it('omits invalid finding coordinates and rejects invalid rule weights', async () => {
    const report = await runRules([
      rule('content/location', 1, () => ({
        outcome: 'fail',
        findings: [{
          id: 'invalid-location',
          severity: 'warning',
          confidence: 'high',
          message: 'Invalid coordinates are ignored',
          location: { path: 'index.html', line: -1, column: 1.5 },
        }, {
          id: 'zero-location',
          severity: 'warning',
          confidence: 'high',
          message: 'Zero coordinates are ignored',
          location: { path: 'zero.html', line: 0, column: 0 },
        }],
      })),
    ], context);
    assert.deepEqual(report.findings[0]?.location, { path: 'index.html' });
    assert.deepEqual(report.findings[1]?.location, { path: 'zero.html' });
    assert.equal(isAuditReport(report), true);

    await assert.rejects(
      () => runRules([rule('content/non-finite', Number.NaN, () => ({ outcome: 'pass', findings: [] }))], context),
      /finite weight/i,
    );
    await assert.rejects(
      () => runRules([rule('content/too-large', Number.MAX_VALUE, () => ({ outcome: 'pass', findings: [] }))], context),
      /weight between/i,
    );
  });

  it('turns malformed runtime findings into schema-valid execution errors', async () => {
    const report = await runRules([
      rule('content/runtime-shape', 1, () => ({
        outcome: 'fail',
        findings: [{
          id: 'invalid',
          severity: 'bogus',
          confidence: 'high',
          message: 'Invalid runtime shape',
          extra: 'must not survive',
        } as never],
      })),
    ], context);

    assert.equal(report.results[0]?.outcome, 'error');
    assert.match(report.results[0]?.findings[0]?.message ?? '', /invalid severity or confidence/i);
    assert.equal(isAuditReport(report), true);

    const emptyId = await runRules([
      rule('content/empty-finding-id', 1, () => ({
        outcome: 'fail',
        findings: [{
          id: '',
          severity: 'warning',
          confidence: 'high',
          message: 'Missing identity',
        }],
      })),
    ], context);
    assert.equal(emptyId.results[0]?.outcome, 'error');
    assert.equal(isAuditReport(emptyId), true);
  });

  it('rejects invalid public context and timing providers before returning a report', async () => {
    const healthy = [rule('content/healthy-context', 1, () => ({ outcome: 'pass', findings: [] }))];
    await assert.rejects(
      () => runRules(healthy, {
        ...context,
        inventory: { ...inventory, target: { mode: 'local', value: '' } },
      }),
      /inventory target/i,
    );
    await assert.rejects(
      () => runRules(healthy, {
        ...context,
        inventory: { ...inventory, stats: { ...inventory.stats, filesRead: -1 } },
      }),
      /filesRead/i,
    );
    await assert.rejects(
      () => runRules(healthy, {
        ...context,
        inventory: { ...inventory, stats: { ...inventory.stats, durationMs: Number.NaN } },
      }),
      /durationMs/i,
    );
    await assert.rejects(
      () => runRules(healthy, context, { now: () => Number.NaN }),
      /clock/i,
    );
    await assert.rejects(
      () => runRules(healthy, context, { date: () => new Date(Number.NaN) }),
      /valid Date/i,
    );
    const readings = [
      -Number.MAX_VALUE,
      -Number.MAX_VALUE,
      Number.MAX_VALUE,
      Number.MAX_VALUE,
    ];
    await assert.rejects(
      () => runRules(healthy, context, { now: () => readings.shift() ?? Number.MAX_VALUE }),
      /clock delta/i,
    );
  });

  it('surfaces inventory diagnostics and marks acquisition errors incomplete', async () => {
    const report = await runRules([
      rule('content/healthy', 10, () => ({ outcome: 'pass', findings: [] })),
    ], {
      ...context,
      inventory: {
        ...inventory,
        diagnostics: [{
          id: 'local/read-error',
          severity: 'error',
          message: 'Could not read file',
          location: 'docs/blocked.md',
        }],
      },
    });

    assert.equal(report.incomplete, true);
    assert.equal(report.percentage, 100);
    assert.equal(report.findings[0]?.ruleId, 'inventory/acquisition');
    assert.deepEqual(report.findings[0]?.location, { path: 'docs/blocked.md' });
  });

  it('bounds acquisition diagnostics before report materialization', async () => {
    const report = await runRules([
      rule('content/healthy', 10, () => ({ outcome: 'pass', findings: [] })),
    ], {
      ...context,
      inventory: {
        ...inventory,
        diagnostics: Array.from({ length: 3_000 }, (_unused, index) => ({
          id: 'local/read-error',
          severity: 'error' as const,
          message: `Could not read file ${index}`,
          location: `docs/${index}.md`,
        })),
      },
    });

    assert.equal(report.incomplete, true);
    assert.ok(report.findings.length <= 2_000);
    assert.ok(report.findings.some((finding) => finding.id === 'inventory/acquisition/diagnostic-limit'));
    assert.equal(isAuditReport(report), true);
  });
});

describe('getGrade', () => {
  it('uses exact documented grade boundaries', () => {
    assert.equal(getGrade(100), 'A');
    assert.equal(getGrade(90), 'A');
    assert.equal(getGrade(89), 'B');
    assert.equal(getGrade(75), 'B');
    assert.equal(getGrade(74), 'C');
    assert.equal(getGrade(60), 'C');
    assert.equal(getGrade(59), 'D');
    assert.equal(getGrade(40), 'D');
    assert.equal(getGrade(39), 'F');
    assert.equal(getGrade(0), 'F');
  });
});
