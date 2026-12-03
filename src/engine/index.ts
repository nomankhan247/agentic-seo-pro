import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import type {
  AuditReport,
  CategoryScore,
  Finding,
  Grade,
  InventoryStats,
  Rule,
  RuleContext,
  RuleEvaluation,
  RuleRunResult,
} from '../types.js';
import {
  MAX_REPORT_FINDING_BYTES,
  MAX_REPORT_FINDINGS,
  MAX_REPORT_RESULTS,
} from '../report-schema.js';
import { mapConcurrent } from '../utils/concurrency.js';

export interface EngineOptions {
  concurrency?: number;
  signal?: AbortSignal;
  now?: () => number;
  date?: () => Date;
}

const MAX_PRODUCER_FINDINGS = 2_000;
const MAX_PRODUCER_FINDING_BYTES = 256_000;
const VALID_CATEGORIES = new Set(['discovery', 'crawlability', 'content', 'capability', 'trust']);
const VALID_OUTCOMES = new Set(['pass', 'fail', 'skip', 'error']);
const VALID_SEVERITIES = new Set(['error', 'warning', 'notice']);
const VALID_CONFIDENCES = new Set(['high', 'medium', 'low']);
const VALID_PROFILES = new Set(['fast', 'standard', 'deep']);
const INVENTORY_COUNT_FIELDS = [
  'filesRead',
  'requests',
  'networkRequests',
  'coalescedRequests',
  'bytesRead',
  'pages',
  'filesDiscovered',
  'skippedFiles',
  'symlinksSkipped',
] as const;

export function getGrade(percentage: number): Grade {
  if (percentage >= 90) return 'A';
  if (percentage >= 75) return 'B';
  if (percentage >= 60) return 'C';
  if (percentage >= 40) return 'D';
  return 'F';
}

function byFindingId(left: Finding, right: Finding): number {
  return left.id.localeCompare(right.id) || left.message.localeCompare(right.message);
}

function normalizeFinding(finding: Finding, ruleId: string): Finding {
  if (typeof finding.id !== 'string' || finding.id.length === 0 || typeof finding.message !== 'string') {
    throw new TypeError(`Rule ${ruleId} returned a finding with an invalid id or message`);
  }
  if (!VALID_SEVERITIES.has(finding.severity) || !VALID_CONFIDENCES.has(finding.confidence)) {
    throw new TypeError(`Rule ${ruleId} returned a finding with invalid severity or confidence`);
  }
  const line = positiveInteger(finding.location?.line);
  const column = positiveInteger(finding.location?.column);
  const location = finding.location === undefined ? undefined : {
    ...(finding.location.path === undefined ? {} : { path: boundText(finding.location.path, 2_048) }),
    ...(finding.location.url === undefined ? {} : { url: boundText(finding.location.url, 2_048) }),
    ...(line === undefined ? {} : { line }),
    ...(column === undefined ? {} : { column }),
  };
  return {
    id: boundIdentity(finding.id, 512),
    ruleId: boundIdentity(ruleId, 256),
    severity: finding.severity,
    confidence: finding.confidence,
    message: boundText(finding.message, 2_048),
    ...(location === undefined ? {} : { location }),
    ...(finding.evidence === undefined ? {} : { evidence: boundText(finding.evidence, 2_048) }),
    ...(finding.remediation === undefined ? {} : { remediation: boundText(finding.remediation, 2_048) }),
  };
}

function positiveInteger(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function readClock(provider: () => number): number {
  const value = provider();
  if (!Number.isFinite(value)) throw new TypeError('Engine clock must return a finite number');
  return value;
}

function elapsedBetween(start: number, end: number): number {
  const elapsed = end - start;
  if (!Number.isFinite(elapsed)) throw new TypeError('Engine clock delta must be finite');
  return Math.max(0, elapsed);
}

function generatedTimestamp(provider: () => Date): string {
  const value = provider();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError('Engine date provider must return a valid Date');
  }
  return value.toISOString();
}

function normalizeInventoryStats(value: InventoryStats): InventoryStats {
  if (!value || typeof value !== 'object' || !Number.isFinite(value.durationMs) || value.durationMs < 0) {
    throw new TypeError('Inventory durationMs must be a finite, non-negative number');
  }
  const normalized: InventoryStats = { durationMs: value.durationMs };
  for (const field of INVENTORY_COUNT_FIELDS) {
    const count = value[field];
    if (count === undefined) {
      normalized[field] = 0;
      continue;
    }
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new TypeError(`Inventory ${field} must be a non-negative safe integer`);
    }
    normalized[field] = count;
  }
  return normalized;
}

function boundText(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum - 1)}…`;
}

function boundIdentity(value: string, maximum: number): string {
  if (value.length <= maximum) return value;
  const suffix = createHash('sha256').update(value).digest('hex').slice(0, 32);
  return `${value.slice(0, maximum - suffix.length - 1)}-${suffix}`;
}

function findingBytes(finding: Finding): number {
  return Buffer.byteLength(JSON.stringify(finding));
}

function boundedFindings(
  source: readonly Finding[],
  ruleId: string,
  markerId: string,
  markerMessage: string,
): { findings: Finding[]; truncated: boolean } {
  const findings: Finding[] = [];
  let bytes = 0;
  let consumed = 0;
  for (const finding of source) {
    if (findings.length >= MAX_PRODUCER_FINDINGS) break;
    const normalized = normalizeFinding(finding, ruleId);
    const normalizedBytes = findingBytes(normalized);
    if (bytes + normalizedBytes > MAX_PRODUCER_FINDING_BYTES) break;
    findings.push(normalized);
    bytes += normalizedBytes;
    consumed += 1;
  }
  const truncated = consumed < source.length;
  if (truncated) {
    const marker = normalizeFinding({
      id: markerId,
      severity: 'error',
      confidence: 'high',
      message: markerMessage,
      remediation: 'Narrow the audit scope or resolve repeated findings before rerunning.',
    }, ruleId);
    const markerBytes = findingBytes(marker);
    while (
      findings.length > 0
      && (findings.length >= MAX_PRODUCER_FINDINGS || bytes + markerBytes > MAX_PRODUCER_FINDING_BYTES)
    ) {
      const removed = findings.pop();
      if (removed) bytes -= findingBytes(removed);
    }
    findings.push(marker);
  }
  findings.sort(byFindingId);
  return { findings, truncated };
}

function inventoryFindings(context: RuleContext): { findings: Finding[]; truncated: boolean } {
  const source: Finding[] = [];
  for (const diagnostic of context.inventory.diagnostics) {
    if (source.length > MAX_PRODUCER_FINDINGS) break;
    const identity = createHash('sha256')
      .update(`${diagnostic.id}\u0000${diagnostic.location ?? ''}`)
      .digest('hex')
      .slice(0, 32);
    const location = diagnostic.location === undefined
      ? undefined
      : context.inventory.target.mode === 'http'
        ? { url: diagnostic.location }
        : { path: diagnostic.location };
    source.push({
      id: `${diagnostic.id}/${identity}`,
      severity: diagnostic.severity,
      confidence: 'high',
      message: diagnostic.message,
      ...(location === undefined ? {} : { location }),
      remediation: diagnostic.severity === 'error'
        ? 'Resolve the acquisition failure and rerun the audit before relying on the score.'
        : 'Review the configured audit limits and rerun with a larger budget when full coverage is required.',
    });
  }
  return boundedFindings(
    source,
    'inventory/acquisition',
    'inventory/acquisition/diagnostic-limit',
    'Inventory diagnostics exceeded the bounded report allocation and were truncated.',
  );
}

function boundScore(score: number, maximum: number): number {
  if (!Number.isFinite(score)) return 0;
  return Math.min(maximum, Math.max(0, score));
}

function normalizeEvaluation(rule: Rule, evaluation: RuleEvaluation, durationMs: number): RuleRunResult {
  const { meta } = rule;
  if (!VALID_OUTCOMES.has(evaluation.outcome) || !Array.isArray(evaluation.findings)) {
    throw new TypeError(`Rule ${meta.id} returned an invalid evaluation`);
  }
  const bounded = boundedFindings(
    evaluation.findings,
    meta.id,
    `${meta.id}/finding-limit`,
    `Rule findings exceeded the ${MAX_PRODUCER_FINDINGS}-finding or ${MAX_PRODUCER_FINDING_BYTES}-byte producer limit and were truncated.`,
  );
  const outcome = bounded.truncated ? 'error' : evaluation.outcome;
  const scorable = outcome === 'pass' || outcome === 'fail';
  const defaultScore = evaluation.outcome === 'pass' ? meta.weight : 0;

  const base = {
    ruleId: meta.id,
    title: meta.title,
    description: meta.description,
    category: meta.category,
    outcome,
    score: scorable ? boundScore(evaluation.score ?? defaultScore, meta.weight) : 0,
    maxScore: scorable ? meta.weight : 0,
    weight: meta.weight,
    findings: bounded.findings,
    durationMs: Math.max(0, durationMs),
  } satisfies Omit<RuleRunResult, 'summary'>;

  return evaluation.summary === undefined ? base : { ...base, summary: boundText(evaluation.summary, 2_048) };
}

function skippedResult(rule: Rule, summary: string): RuleRunResult {
  return {
    ruleId: rule.meta.id,
    title: rule.meta.title,
    description: rule.meta.description,
    category: rule.meta.category,
    outcome: 'skip',
    score: 0,
    maxScore: 0,
    weight: rule.meta.weight,
    findings: [],
    durationMs: 0,
    summary,
  };
}

function erroredResult(rule: Rule, error: unknown, durationMs: number): RuleRunResult {
  const message = boundText(safeErrorMessage(error), 2_048);
  return {
    ruleId: rule.meta.id,
    title: rule.meta.title,
    description: rule.meta.description,
    category: rule.meta.category,
    outcome: 'error',
    score: 0,
    maxScore: 0,
    weight: rule.meta.weight,
    findings: [{
      id: `${rule.meta.id}/execution-error`,
      ruleId: rule.meta.id,
      severity: 'error',
      confidence: 'high',
      message: `Rule execution failed: ${message}`,
      remediation: 'Retry the audit. If the failure persists, report it as a tool defect.',
    }],
    durationMs: Math.max(0, durationMs),
    summary: 'Rule execution failed',
  };
}

function safeErrorMessage(error: unknown): string {
  try {
    if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
      const message = Reflect.get(error, 'message') as unknown;
      if (typeof message === 'string' && message) return message;
    }
  } catch {
    // Fall through to a guarded string conversion.
  }
  try {
    const rendered = String(error);
    if (rendered) return rendered;
  } catch {
    // Hostile thrown values must not defeat rule failure isolation.
  }
  return 'Unknown rule execution failure';
}

function buildCategoryScores(results: readonly RuleRunResult[]): CategoryScore[] {
  const categories = new Map<string, RuleRunResult[]>();
  for (const result of results) {
    const categoryResults = categories.get(result.category) ?? [];
    categoryResults.push(result);
    categories.set(result.category, categoryResults);
  }

  return [...categories.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([category, categoryResults]) => {
      const score = categoryResults.reduce((sum, result) => sum + result.score, 0);
      const maxScore = categoryResults.reduce((sum, result) => sum + result.maxScore, 0);
      return {
        category: category as CategoryScore['category'],
        score,
        maxScore,
        percentage: maxScore === 0 ? 0 : Math.round((score / maxScore) * 100),
        passed: categoryResults.filter((result) => result.outcome === 'pass').length,
        failed: categoryResults.filter((result) => result.outcome === 'fail').length,
        skipped: categoryResults.filter((result) => result.outcome === 'skip').length,
        errored: categoryResults.filter((result) => result.outcome === 'error').length,
      };
    });
}

function assertUniqueRules(rules: readonly Rule[]): void {
  if (rules.length > MAX_REPORT_RESULTS) {
    throw new Error(`No more than ${MAX_REPORT_RESULTS} rules can run in one audit`);
  }
  const seen = new Set<string>();
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object' || typeof rule.evaluate !== 'function' || !rule.meta) {
      throw new Error('Every rule must provide metadata and an evaluate function');
    }
    if (typeof rule.meta.id !== 'string' || !rule.meta.id || rule.meta.id.length > 256) {
      throw new Error('Rule IDs must contain 1 to 256 characters');
    }
    if (typeof rule.meta.title !== 'string' || rule.meta.title.length > 4_096) {
      throw new Error(`Rule ${rule.meta.id} must have a title no longer than 4096 characters`);
    }
    if (typeof rule.meta.description !== 'string' || rule.meta.description.length > 4_096) {
      throw new Error(`Rule ${rule.meta.id} must have a description no longer than 4096 characters`);
    }
    if (!VALID_CATEGORIES.has(rule.meta.category)) throw new Error(`Invalid rule category: ${rule.meta.category}`);
    if (!Number.isFinite(rule.meta.weight) || rule.meta.weight < 0 || rule.meta.weight > 1_000_000) {
      throw new Error(`Rule ${rule.meta.id} must have a finite weight between 0 and 1000000`);
    }
    if (
      !Array.isArray(rule.meta.supports)
      || rule.meta.supports.length === 0
      || rule.meta.supports.length > 2
      || rule.meta.supports.some((mode) => mode !== 'local' && mode !== 'http')
    ) {
      throw new Error(`Rule ${rule.meta.id} must declare valid local or http support`);
    }
    if (seen.has(rule.meta.id)) {
      throw new Error(`Duplicate rule ID: ${rule.meta.id}`);
    }
    seen.add(rule.meta.id);
  }
}

function snapshotRule(rule: Rule): Rule {
  const supports = [...rule.meta.supports];
  Object.freeze(supports);
  const meta = { ...rule.meta, supports };
  Object.freeze(meta);
  const snapshot: Rule = {
    meta,
    evaluate(ruleContext) {
      return rule.evaluate.call(snapshot, ruleContext);
    },
  };
  return snapshot;
}

export async function runRules(
  rules: readonly Rule[],
  context: RuleContext,
  options: EngineOptions = {},
): Promise<AuditReport> {
  assertUniqueRules(rules);

  if (!context?.inventory || !context.config) throw new TypeError('A valid rule context is required');
  const rawTarget = context.inventory.target;
  if (
    !rawTarget
    || (rawTarget.mode !== 'local' && rawTarget.mode !== 'http')
    || typeof rawTarget.value !== 'string'
    || rawTarget.value.length === 0
    || rawTarget.value.length > 8_192
  ) {
    throw new TypeError('Inventory target must have a valid mode and a value of 1 to 8192 characters');
  }
  if (!VALID_PROFILES.has(context.config.profile)) throw new TypeError('Audit profile is invalid');
  if (!Array.isArray(context.inventory.diagnostics)) throw new TypeError('Inventory diagnostics must be an array');
  const inventoryStats = normalizeInventoryStats(context.inventory.stats);
  const target = { mode: rawTarget.mode, value: rawTarget.value };
  const profile = context.config.profile;

  const now = options.now ?? (() => performance.now());
  const date = options.date ?? (() => new Date());
  const generatedAt = generatedTimestamp(date);
  const start = readClock(now);
  const orderedRules = rules
    .map((rule) => snapshotRule(rule))
    .sort((left, right) => left.meta.id.localeCompare(right.meta.id));
  const concurrency = options.concurrency ?? context.config.limits.concurrency;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new TypeError('Engine concurrency must be an integer between 1 and 32');
  }
  const signal = options.signal ?? context.signal;
  const acquisition = inventoryFindings(context);

  const results = await mapConcurrent(orderedRules, concurrency, async (rule) => {
    if (!rule.meta.supports.includes(context.inventory.target.mode)) {
      return skippedResult(rule, `Rule does not support ${context.inventory.target.mode} targets`);
    }

    const ruleStart = readClock(now);
    let evaluation: RuleEvaluation;
    try {
      evaluation = await rule.evaluate({ ...context, ...(signal === undefined ? {} : { signal }) });
    } catch (error) {
      return erroredResult(rule, error, elapsedBetween(ruleStart, readClock(now)));
    }
    const durationMs = elapsedBetween(ruleStart, readClock(now));
    try {
      return normalizeEvaluation(rule, evaluation, durationMs);
    } catch (error) {
      return erroredResult(rule, error, durationMs);
    }
  }, signal);

  const acquisitionFindings = acquisition.findings;
  const preliminaryMaxScore = results.reduce((sum, result) => sum + result.maxScore, 0);
  const noScoreFinding: Finding[] = preliminaryMaxScore === 0 ? [{
    id: 'inventory/acquisition/no-scorable-rules',
    ruleId: 'inventory/acquisition',
    severity: 'error',
    confidence: 'high',
    message: 'No selected rule produced a scorable result for this target.',
    remediation: 'Select at least one rule that applies to the target and has auditable evidence.',
  }] : [];
  const totalFindings = results.reduce((sum, result) => sum + result.findings.length, 0)
    + acquisitionFindings.length
    + noScoreFinding.length;
  let totalFindingBytes = 0;
  for (const result of results) {
    for (const finding of result.findings) {
      totalFindingBytes += findingBytes(finding);
      if (totalFindingBytes > MAX_REPORT_FINDING_BYTES) break;
    }
    if (totalFindingBytes > MAX_REPORT_FINDING_BYTES) break;
  }
  if (totalFindingBytes <= MAX_REPORT_FINDING_BYTES) {
    for (const finding of [...acquisitionFindings, ...noScoreFinding]) {
      totalFindingBytes += findingBytes(finding);
      if (totalFindingBytes > MAX_REPORT_FINDING_BYTES) break;
    }
  }
  const findingsTruncated = totalFindings > MAX_REPORT_FINDINGS
    || totalFindingBytes > MAX_REPORT_FINDING_BYTES
    || acquisition.truncated;
  const limitFinding: Finding[] = findingsTruncated ? [normalizeFinding({
    id: 'inventory/acquisition/finding-limit',
    severity: 'error',
    confidence: 'high',
    message: `Audit findings exceeded the ${MAX_REPORT_FINDINGS}-finding or ${MAX_REPORT_FINDING_BYTES}-byte report limit and were truncated.`,
    remediation: 'Narrow the audit scope or resolve repeated findings before rerunning.',
  }, 'inventory/acquisition')] : [];
  const baseCapacity = MAX_REPORT_FINDINGS - limitFinding.length;
  let remainingFindings = baseCapacity;
  let remainingFindingBytes = MAX_REPORT_FINDING_BYTES
    - limitFinding.reduce((sum, finding) => sum + findingBytes(finding), 0);
  const takeFindings = (items: readonly Finding[]): Finding[] => {
    const selected: Finding[] = [];
    for (const finding of items) {
      const bytes = findingBytes(finding);
      if (remainingFindings <= 0 || bytes > remainingFindingBytes) continue;
      selected.push(finding);
      remainingFindings -= 1;
      remainingFindingBytes -= bytes;
    }
    return selected;
  };
  const boundedAcquisition = takeFindings(acquisitionFindings);
  const boundedNoScore = takeFindings(noScoreFinding);
  const boundedResults = results.map((result) => {
    const findings = takeFindings(result.findings);
    return findings.length === result.findings.length ? result : { ...result, findings };
  });
  const score = boundedResults.reduce((sum, result) => sum + result.score, 0);
  const maxScore = boundedResults.reduce((sum, result) => sum + result.maxScore, 0);
  const percentage = maxScore === 0 ? 0 : Math.round((score / maxScore) * 100);
  const findings = [
    ...boundedResults.flatMap((result) => result.findings),
    ...boundedAcquisition,
    ...boundedNoScore,
    ...limitFinding,
  ].sort(byFindingId);
  const summary = {
    passed: boundedResults.filter((result) => result.outcome === 'pass').length,
    failed: boundedResults.filter((result) => result.outcome === 'fail').length,
    skipped: boundedResults.filter((result) => result.outcome === 'skip').length,
    errored: boundedResults.filter((result) => result.outcome === 'error').length,
    total: boundedResults.length,
  };

  return {
    schemaVersion: '1.0.0',
    generatedAt,
    target,
    profile,
    incomplete: maxScore === 0
      || summary.errored > 0
      || boundedAcquisition.some((item) => item.severity === 'error')
      || findingsTruncated,
    score,
    maxScore,
    percentage,
    grade: getGrade(percentage),
    durationMs: elapsedBetween(start, readClock(now)),
    categories: buildCategoryScores(boundedResults),
    results: boundedResults,
    findings,
    summary,
    inventory: inventoryStats,
  };
}
