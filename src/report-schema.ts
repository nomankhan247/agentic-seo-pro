import { z } from 'zod';

import type { AuditReport } from './types.js';

const finiteNumber = z.number();
const nonNegativeInteger = z.number().int().nonnegative();
const positiveInteger = z.number().int().positive();
export const MAX_REPORT_RESULTS = 256;
export const MAX_REPORT_FINDINGS = 25_000;
export const MAX_REPORT_FINDING_BYTES = 5_000_000;
const MAX_SERIALIZED_FINDINGS = MAX_REPORT_FINDINGS * 2;

const findingLocationSchema = z.object({
  path: z.string().optional(),
  url: z.string().optional(),
  line: positiveInteger.optional(),
  column: positiveInteger.optional(),
}).strict();

const findingSchema = z.object({
  id: z.string().min(1),
  severity: z.enum(['error', 'warning', 'notice']),
  confidence: z.enum(['high', 'medium', 'low']),
  message: z.string(),
  ruleId: z.string().min(1).optional(),
  location: findingLocationSchema.optional(),
  evidence: z.string().optional(),
  remediation: z.string().optional(),
}).strict();

const categorySchema = z.enum(['discovery', 'crawlability', 'content', 'capability', 'trust']);

const categoryScoreSchema = z.object({
  category: categorySchema,
  score: finiteNumber,
  maxScore: finiteNumber,
  percentage: finiteNumber,
  passed: nonNegativeInteger,
  failed: nonNegativeInteger,
  skipped: nonNegativeInteger,
  errored: nonNegativeInteger,
}).strict();

const ruleResultSchema = z.object({
  ruleId: z.string().min(1),
  title: z.string(),
  description: z.string(),
  category: categorySchema,
  outcome: z.enum(['pass', 'fail', 'skip', 'error']),
  score: finiteNumber,
  maxScore: finiteNumber,
  weight: finiteNumber,
  findings: z.array(findingSchema).max(MAX_REPORT_FINDINGS),
  durationMs: finiteNumber,
  summary: z.string().optional(),
}).strict();

const auditSummarySchema = z.object({
  passed: nonNegativeInteger,
  failed: nonNegativeInteger,
  skipped: nonNegativeInteger,
  errored: nonNegativeInteger,
  total: nonNegativeInteger,
}).strict();

const inventoryStatsSchema = z.object({
  filesRead: nonNegativeInteger.optional(),
  requests: nonNegativeInteger.optional(),
  networkRequests: nonNegativeInteger.optional(),
  coalescedRequests: nonNegativeInteger.optional(),
  bytesRead: nonNegativeInteger.optional(),
  pages: nonNegativeInteger.optional(),
  filesDiscovered: nonNegativeInteger.optional(),
  skippedFiles: nonNegativeInteger.optional(),
  symlinksSkipped: nonNegativeInteger.optional(),
  durationMs: finiteNumber,
}).strict();

export const auditReportSchema = z.object({
  schemaVersion: z.literal('1.0.0'),
  generatedAt: z.string().min(1),
  target: z.object({
    mode: z.enum(['local', 'http']),
    value: z.string().min(1),
  }).strict(),
  profile: z.enum(['fast', 'standard', 'deep']),
  incomplete: z.boolean(),
  score: finiteNumber,
  maxScore: finiteNumber,
  percentage: finiteNumber,
  grade: z.enum(['A', 'B', 'C', 'D', 'F']),
  durationMs: finiteNumber,
  categories: z.array(categoryScoreSchema).max(5),
  results: z.array(ruleResultSchema).max(MAX_REPORT_RESULTS),
  findings: z.array(findingSchema).max(MAX_REPORT_FINDINGS),
  summary: auditSummarySchema,
  inventory: inventoryStatsSchema,
}).strict();

export function isAuditReport(value: unknown): value is AuditReport {
  if (!reportCollectionsWithinLimits(value)) return false;
  return auditReportSchema.safeParse(value).success;
}

function reportCollectionsWithinLimits(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const results = record.results;
  const findings = record.findings;
  const categories = record.categories;
  if (!Array.isArray(results) || results.length > MAX_REPORT_RESULTS) return false;
  if (!Array.isArray(findings) || findings.length > MAX_REPORT_FINDINGS) return false;
  if (!Array.isArray(categories) || categories.length > 5) return false;

  let findingCount = findings.length;
  for (const result of results) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
    const nested = (result as Record<string, unknown>).findings;
    if (!Array.isArray(nested) || nested.length > MAX_REPORT_FINDINGS) return false;
    findingCount += nested.length;
    if (findingCount > MAX_SERIALIZED_FINDINGS) return false;
  }
  return true;
}
