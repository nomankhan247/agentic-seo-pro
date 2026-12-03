import type { AuditReport, Finding } from './types.js';

export interface BaselineOptions {
  threshold?: number;
  maxRegression?: number;
}

export interface BaselineDecision {
  passed: boolean;
  reasons: string[];
  threshold: number | null;
  maxRegression: number | null;
}

export interface BaselineComparison {
  baselinePercentage: number;
  currentPercentage: number;
  scoreDelta: number;
  newFindingIds: string[];
  resolvedFindingIds: string[];
  unchangedFindingIds: string[];
  newFindings: Finding[];
  resolvedFindings: Finding[];
  decision: BaselineDecision;
}

export function findingIdentity(finding: Finding): string {
  const trimmedRuleId = finding.ruleId?.trim();
  const scope = trimmedRuleId && trimmedRuleId.length > 0 ? trimmedRuleId : 'unscoped';
  return `${scope}:${finding.id.trim()}`;
}

function indexFindings(findings: Finding[]): Map<string, Finding> {
  const indexed = new Map<string, Finding>();
  for (const finding of findings) {
    const identity = findingIdentity(finding);
    if (indexed.has(identity)) {
      throw new Error(`Duplicate finding identity: ${identity}`);
    }
    indexed.set(identity, finding);
  }
  return indexed;
}

function indexedFinding(index: Map<string, Finding>, identity: string): Finding {
  const value = index.get(identity);
  if (!value) throw new Error(`Finding index lost identity: ${identity}`);
  return value;
}

function validateOptions(options: BaselineOptions): void {
  if (
    options.threshold !== undefined &&
    (!Number.isFinite(options.threshold) || options.threshold < 0 || options.threshold > 100)
  ) {
    throw new Error('threshold must be a finite percentage between 0 and 100.');
  }
  if (
    options.maxRegression !== undefined &&
    (!Number.isFinite(options.maxRegression) || options.maxRegression < 0 || options.maxRegression > 100)
  ) {
    throw new Error('maxRegression must be a finite percentage-point value between 0 and 100.');
  }
}

function stableNumber(value: number): number {
  return Math.round(value * 100) / 100;
}

function displayNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(stableNumber(value));
}

function ruleContract(report: AuditReport, label: string): Map<string, number> {
  const contract = new Map<string, number>();
  for (const result of report.results) {
    if (contract.has(result.ruleId)) {
      throw new Error(`${label} contains duplicate rule result: ${result.ruleId}`);
    }
    contract.set(result.ruleId, result.weight);
  }
  return contract;
}

export function assertBaselineCompatible(current: AuditReport, baseline: AuditReport): void {
  const currentSchema: string = current.schemaVersion;
  const baselineSchema: string = baseline.schemaVersion;
  if (currentSchema !== '1.0.0' || baselineSchema !== currentSchema) {
    throw new Error(`Baseline schema ${baselineSchema} is incompatible with current schema ${currentSchema}.`);
  }
  if (
    current.target.mode !== baseline.target.mode
    || current.target.value !== baseline.target.value
  ) {
    throw new Error(
      `Baseline target ${baseline.target.mode}:${baseline.target.value} does not match current target ${current.target.mode}:${current.target.value}.`,
    );
  }
  if (current.profile !== baseline.profile) {
    throw new Error(`Baseline profile ${baseline.profile} does not match current profile ${current.profile}.`);
  }
  if (baseline.incomplete) {
    throw new Error('Baseline audit is incomplete and cannot be used as a regression reference.');
  }

  const currentRules = ruleContract(current, 'Current report');
  const baselineRules = ruleContract(baseline, 'Baseline');
  const currentIds = [...currentRules.keys()].sort((left, right) => left.localeCompare(right, 'en'));
  const baselineIds = [...baselineRules.keys()].sort((left, right) => left.localeCompare(right, 'en'));
  if (currentIds.length !== baselineIds.length || currentIds.some((id, index) => id !== baselineIds[index])) {
    throw new Error('Baseline rule set does not match the current audit rule set.');
  }
  for (const ruleId of currentIds) {
    if (currentRules.get(ruleId) !== baselineRules.get(ruleId)) {
      throw new Error(`Baseline rule weight for ${ruleId} does not match the current audit.`);
    }
  }
}

export function compareBaseline(
  current: AuditReport,
  baseline: AuditReport,
  options: BaselineOptions = {},
): BaselineComparison {
  validateOptions(options);
  assertBaselineCompatible(current, baseline);

  const currentFindings = indexFindings(current.findings);
  const baselineFindings = indexFindings(baseline.findings);
  const currentIds = [...currentFindings.keys()].sort((left, right) => left.localeCompare(right, 'en'));
  const baselineIds = [...baselineFindings.keys()].sort((left, right) => left.localeCompare(right, 'en'));
  const newFindingIds = currentIds.filter((identity) => !baselineFindings.has(identity));
  const resolvedFindingIds = baselineIds.filter((identity) => !currentFindings.has(identity));
  const unchangedFindingIds = currentIds.filter((identity) => baselineFindings.has(identity));
  const scoreDelta = stableNumber(current.percentage - baseline.percentage);
  const reasons: string[] = [];

  if (current.incomplete) {
    reasons.push('Current audit is incomplete.');
  }
  if (options.threshold !== undefined && current.percentage < options.threshold) {
    reasons.push(
      `Score ${displayNumber(current.percentage)}% is below the required threshold ${displayNumber(options.threshold)}%.`,
    );
  }
  if (options.maxRegression !== undefined && scoreDelta < -options.maxRegression) {
    reasons.push(
      `Score regressed by ${displayNumber(Math.abs(scoreDelta))} percentage points; maximum allowed regression is ${displayNumber(options.maxRegression)}.`,
    );
  }

  return {
    baselinePercentage: baseline.percentage,
    currentPercentage: current.percentage,
    scoreDelta,
    newFindingIds,
    resolvedFindingIds,
    unchangedFindingIds,
    newFindings: newFindingIds.map((identity) => indexedFinding(currentFindings, identity)),
    resolvedFindings: resolvedFindingIds.map((identity) => indexedFinding(baselineFindings, identity)),
    decision: {
      passed: reasons.length === 0,
      reasons,
      threshold: options.threshold ?? null,
      maxRegression: options.maxRegression ?? null,
    },
  };
}
