import assert from 'node:assert/strict';
import test from 'node:test';

import { compareBaseline, findingIdentity } from '../../src/baseline.js';
import type { AuditReport, Finding } from '../../src/types.js';

function finding(id: string, ruleId: string, severity: Finding['severity'] = 'warning'): Finding {
  return {
    id,
    ruleId,
    severity,
    confidence: 'high',
    message: `${id} message`,
  };
}

function report(percentage: number, findings: Finding[], incomplete = false): AuditReport {
  return {
    schemaVersion: '1.0.0',
    generatedAt: '2026-12-03T00:00:00.000Z',
    target: { mode: 'http', value: 'https://example.test/' },
    profile: 'standard',
    incomplete,
    score: percentage,
    maxScore: 100,
    percentage,
    grade: percentage >= 90 ? 'A' : percentage >= 75 ? 'B' : percentage >= 60 ? 'C' : percentage >= 40 ? 'D' : 'F',
    durationMs: 10,
    categories: [],
    results: [],
    findings,
    summary: { passed: 0, failed: 0, skipped: 0, errored: 0, total: 0 },
    inventory: { durationMs: 5 },
  };
}

function ruleResult(ruleId: string, maxScore: number): AuditReport['results'][number] {
  return {
    ruleId,
    title: ruleId,
    description: `${ruleId} description`,
    category: 'content',
    outcome: 'pass',
    score: maxScore,
    maxScore,
    weight: maxScore,
    findings: [],
    durationMs: 1,
  };
}

test('compares finding IDs deterministically and reports the percentage-point delta', () => {
  const baseline = report(80, [
    finding('missing-description', 'content/metadata'),
    finding('broken-link', 'crawlability/links', 'error'),
  ]);
  const current = report(84, [
    finding('new-thin-page', 'content/quality'),
    finding('missing-description', 'content/metadata'),
  ]);

  const comparison = compareBaseline(current, baseline);

  assert.equal(comparison.baselinePercentage, 80);
  assert.equal(comparison.currentPercentage, 84);
  assert.equal(comparison.scoreDelta, 4);
  assert.deepEqual(comparison.newFindingIds, ['content/quality:new-thin-page']);
  assert.deepEqual(comparison.resolvedFindingIds, ['crawlability/links:broken-link']);
  assert.deepEqual(comparison.unchangedFindingIds, ['content/metadata:missing-description']);
  assert.deepEqual(comparison.newFindings.map(findingIdentity), comparison.newFindingIds);
  assert.deepEqual(comparison.resolvedFindings.map(findingIdentity), comparison.resolvedFindingIds);
  assert.equal(comparison.decision.passed, true);
  assert.deepEqual(comparison.decision.reasons, []);
});

test('is byte-stable when report finding order changes', () => {
  const first = finding('a', 'rule/a');
  const second = finding('b', 'rule/b');
  const baseline = report(70, [second, first]);
  const current = report(70, [first, second]);

  const left = compareBaseline(current, baseline);
  const right = compareBaseline(report(70, [second, first]), report(70, [first, second]));

  assert.equal(JSON.stringify(left), JSON.stringify(right));
  assert.deepEqual(left.unchangedFindingIds, ['rule/a:a', 'rule/b:b']);
});

test('evaluates minimum score and maximum regression independently', () => {
  const baseline = report(80, []);
  const current = report(76, []);

  assert.equal(compareBaseline(current, baseline, { threshold: 75, maxRegression: 5 }).decision.passed, true);

  const thresholdFailure = compareBaseline(current, baseline, { threshold: 77, maxRegression: 5 });
  assert.equal(thresholdFailure.decision.passed, false);
  assert.deepEqual(thresholdFailure.decision.reasons, ['Score 76% is below the required threshold 77%.']);

  const regressionFailure = compareBaseline(current, baseline, { threshold: 75, maxRegression: 3 });
  assert.equal(regressionFailure.decision.passed, false);
  assert.deepEqual(regressionFailure.decision.reasons, ['Score regressed by 4 percentage points; maximum allowed regression is 3.']);
});

test('fails an incomplete current audit and validates options', () => {
  const comparison = compareBaseline(report(90, [], true), report(80, []));
  assert.equal(comparison.decision.passed, false);
  assert.deepEqual(comparison.decision.reasons, ['Current audit is incomplete.']);

  assert.throws(() => compareBaseline(report(90, []), report(80, []), { threshold: 101 }), /threshold/i);
  assert.throws(() => compareBaseline(report(90, []), report(80, []), { maxRegression: -1 }), /maxRegression/i);
});

test('rejects duplicate finding identities instead of producing an ambiguous diff', () => {
  const duplicate = finding('same', 'rule/a');
  assert.throws(
    () => compareBaseline(report(80, [duplicate, { ...duplicate }]), report(80, [])),
    /duplicate finding identity/i,
  );
});

test('rejects baselines for a different target or profile', () => {
  const current = report(80, []);
  const differentTarget = {
    ...report(80, []),
    target: { mode: 'http' as const, value: 'https://other.example/' },
  };
  const differentProfile = { ...report(80, []), profile: 'deep' as const };

  assert.throws(() => compareBaseline(current, differentTarget), /target/i);
  assert.throws(() => compareBaseline(current, differentProfile), /profile/i);
});

test('rejects baselines produced by a different rule set or scoring contract', () => {
  const current = { ...report(80, []), results: [ruleResult('content/a', 4), ruleResult('content/b', 6)] };
  const missingRule = { ...report(80, []), results: [ruleResult('content/a', 4)] };
  const differentWeight = {
    ...report(80, []),
    results: [ruleResult('content/a', 4), ruleResult('content/b', 7)],
  };
  const duplicateRule = {
    ...report(80, []),
    results: [ruleResult('content/a', 4), ruleResult('content/a', 4)],
  };

  assert.throws(() => compareBaseline(current, missingRule), /rule set/i);
  assert.throws(() => compareBaseline(current, differentWeight), /rule weight/i);
  assert.throws(() => compareBaseline(current, duplicateRule), /duplicate rule/i);
});

test('rejects incomplete baselines but allows applicability to change', () => {
  assert.throws(() => compareBaseline(report(80, []), report(80, [], true)), /baseline audit is incomplete/i);

  const current = { ...report(80, []), maxScore: 4, results: [ruleResult('content/a', 4)] };
  const skippedBaselineResult = { ...ruleResult('content/a', 4), score: 0, maxScore: 0, outcome: 'skip' as const };
  const baseline = { ...report(80, []), maxScore: 0, results: [skippedBaselineResult] };
  assert.doesNotThrow(() => compareBaseline(current, baseline));
});

test('rejects a report with an incompatible schema version at runtime', () => {
  const incompatible = { ...report(80, []), schemaVersion: '2.0.0' } as unknown as AuditReport;
  assert.throws(() => compareBaseline(report(80, []), incompatible), /schema/i);
});
