export type TargetMode = 'local' | 'http';
export type AuditProfile = 'fast' | 'standard' | 'deep';
export type RuleOutcome = 'pass' | 'fail' | 'skip' | 'error';
export type FindingSeverity = 'error' | 'warning' | 'notice';
export type FindingConfidence = 'high' | 'medium' | 'low';
export type Grade = 'A' | 'B' | 'C' | 'D' | 'F';

export type RuleCategory =
  | 'discovery'
  | 'crawlability'
  | 'content'
  | 'capability'
  | 'trust';

export interface AuditTarget {
  mode: TargetMode;
  value: string;
}

export interface AuditLimits {
  maxEntries: number;
  maxPages: number;
  maxDepth: number;
  maxFiles: number;
  maxFileBytes: number;
  maxResponseBytes: number;
  maxTotalResponseBytes: number;
  requestTimeoutMs: number;
  auditTimeoutMs: number;
  concurrency: number;
  perHostConcurrency: number;
  retries: number;
  maxRedirects: number;
}

export interface NetworkConfig {
  allowPrivateHosts: boolean;
  includeExternal: boolean;
  userAgent: string;
}

export interface RuleSelectionConfig {
  include: string[];
  exclude: string[];
}

export interface AuditConfig {
  profile: AuditProfile;
  limits: AuditLimits;
  network: NetworkConfig;
  ignore: string[];
  rules: RuleSelectionConfig;
}

export interface HeadingRecord {
  level: number;
  text: string;
}

export interface PageRecord {
  id: string;
  source: string;
  mediaType: string;
  content: string;
  text: string;
  bytes: number;
  links: string[];
  kind?: 'html' | 'markdown';
  fullText?: string;
  usefulText?: string;
  path?: string;
  url?: string;
  title?: string;
  description?: string;
  lang?: string;
  language?: string;
  canonical?: string;
  robots?: string;
  headings?: HeadingRecord[];
  hasMain?: boolean;
  jsonLd?: unknown[];
  jsonLdErrors?: number;
  structuredData?: unknown[];
  tokens?: number;
  usefulRatio?: number;
  usefulContentRatio?: number;
  contentHash?: string;
  modifiedAt?: string;
  status?: number;
  depth?: number;
  analysisTruncated?: boolean;
}

export interface ResourceRecord {
  key: string;
  mediaType?: string;
  content: string;
  bytes: number;
  path?: string;
  url?: string;
  status?: number;
  headers?: Record<string, string>;
  durationMs?: number;
  truncated?: boolean;
}

export interface LinkRecord {
  from: string;
  to: string;
  internal: boolean;
  status?: number;
}

export interface InventoryResponse {
  requestedUrl: string;
  finalUrl: string;
  status: number | null;
  depth: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface InventoryDiagnostic {
  id: string;
  severity: FindingSeverity;
  message: string;
  location?: string;
}

export interface InventoryStats {
  filesRead?: number;
  requests?: number;
  networkRequests?: number;
  coalescedRequests?: number;
  bytesRead?: number;
  pages?: number;
  filesDiscovered?: number;
  skippedFiles?: number;
  symlinksSkipped?: number;
  durationMs: number;
}

export interface AuditInventory {
  target: AuditTarget;
  pages: PageRecord[];
  resources: Map<string, ResourceRecord>;
  links: LinkRecord[];
  responses?: InventoryResponse[];
  diagnostics: InventoryDiagnostic[];
  stats: InventoryStats;
}

export interface FindingLocation {
  path?: string;
  url?: string;
  line?: number;
  column?: number;
}

export interface Finding {
  id: string;
  severity: FindingSeverity;
  confidence: FindingConfidence;
  message: string;
  ruleId?: string;
  location?: FindingLocation;
  evidence?: string;
  remediation?: string;
}

export interface RuleMeta {
  id: string;
  title: string;
  description: string;
  category: RuleCategory;
  weight: number;
  supports: TargetMode[];
  standard?: string;
}

export interface RuleEvaluation {
  outcome: RuleOutcome;
  score?: number;
  findings: Finding[];
  summary?: string;
}

export interface RuleContext {
  inventory: AuditInventory;
  config: AuditConfig;
  signal?: AbortSignal;
}

export interface Rule {
  meta: RuleMeta;
  evaluate(context: RuleContext): RuleEvaluation | Promise<RuleEvaluation>;
}

export interface RuleRunResult {
  ruleId: string;
  title: string;
  description: string;
  category: RuleCategory;
  outcome: RuleOutcome;
  score: number;
  maxScore: number;
  weight: number;
  findings: Finding[];
  durationMs: number;
  summary?: string;
}

export interface CategoryScore {
  category: RuleCategory;
  score: number;
  maxScore: number;
  percentage: number;
  passed: number;
  failed: number;
  skipped: number;
  errored: number;
}

export interface AuditSummary {
  passed: number;
  failed: number;
  skipped: number;
  errored: number;
  total: number;
}

export interface AuditReport {
  schemaVersion: '1.0.0';
  generatedAt: string;
  target: AuditTarget;
  profile: AuditProfile;
  incomplete: boolean;
  score: number;
  maxScore: number;
  percentage: number;
  grade: Grade;
  durationMs: number;
  categories: CategoryScore[];
  results: RuleRunResult[];
  findings: Finding[];
  summary: AuditSummary;
  inventory: InventoryStats;
}
