import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

import robotsParser from 'robots-parser';
import { parseDocument } from 'yaml';

import { parseSitemapDocument } from '../utils/sitemap.js';
import { extractMarkdownHeadings, extractMarkdownLinks } from '../utils/text.js';

import type {
  AuditInventory,
  Finding,
  FindingLocation,
  FindingSeverity,
  PageRecord,
  ResourceRecord,
  Rule,
  RuleEvaluation,
  RuleMeta,
} from '../types.js';

const AI_CRAWLERS = ['GPTBot', 'ClaudeBot', 'PerplexityBot', 'Google-Extended'] as const;
const MAX_ROBOTS_POLICY_BYTES = 512 * 1024;
const MAX_OPENAPI_BYTES = 1_000_000;
const MAX_OPENAPI_FLOW_DEPTH = 64;
const MAX_OPENAPI_LINE_CHARACTERS = 65_536;
const MAX_OPENAPI_LINES = 20_000;
const MAX_OPENAPI_TOKENS = 100_000;
const MAX_PERMISSION_BYTES = 512 * 1024;
const MAX_PERMISSION_DEPTH = 64;
const MAX_PERMISSION_TOKENS = 20_000;

function resource(inventory: AuditInventory, ...keys: string[]): ResourceRecord | undefined {
  return [...inventory.resources.values()].find((entry) => (
    resourceIsAvailable(entry) && keys.some((key) => resourceMatchesKey(entry, key))
  ));
}

function resourceIsAvailable(value: ResourceRecord): boolean {
  if (value.truncated === true) return false;
  if (value.status === undefined) return value.url === undefined;
  return value.status >= 200 && value.status < 300;
}

function uncertainResource(inventory: AuditInventory, ...keys: string[]): ResourceRecord | undefined {
  return [...inventory.resources.values()].find((entry) => (
    keys.some((key) => resourceMatchesKey(entry, key))
    && !resourceIsAvailable(entry)
    && (entry.status === undefined || entry.status >= 500 || entry.truncated === true)
  ));
}

function resourceMatchesKey(entry: ResourceRecord, key: string): boolean {
  const normalizedKey = key.toLowerCase();
  if (entry.key.toLowerCase() === normalizedKey) return true;
  const suffix = `/${normalizedKey}`;
  const path = entry.path?.toLowerCase();
  let urlPath: string | undefined;
  if (entry.url) {
    try {
      urlPath = new URL(entry.url).pathname.toLowerCase();
    } catch {
      urlPath = entry.url.toLowerCase().split(/[?#]/u, 1)[0];
    }
  }
  return path === normalizedKey
    || path?.endsWith(suffix) === true
    || urlPath === suffix
    || urlPath?.endsWith(suffix) === true;
}

function acquisitionError(meta: RuleMeta, label: string, value: ResourceRecord): RuleEvaluation {
  return {
    outcome: 'error',
    summary: `${label} could not be acquired reliably`,
    findings: [finding(
      meta.id,
      'acquisition-error',
      'error',
      `${label} could not be acquired reliably, so this rule was not scored.`,
      {
        location: value.url ? { url: value.url } : value.path ? { path: value.path } : undefined,
        evidence: value.status === undefined ? 'No HTTP status was available' : `HTTP ${value.status}`,
        remediation: 'Resolve the acquisition failure and rerun the audit.',
      },
    )],
  };
}

function pageLocation(page: PageRecord): FindingLocation | undefined {
  if (page.path) return { path: page.path };
  if (page.url) return { url: page.url };
  return undefined;
}

function stableSuffix(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

function finding(
  ruleId: string,
  suffix: string,
  severity: FindingSeverity,
  message: string,
  options: {
    confidence?: Finding['confidence'] | undefined;
    location?: FindingLocation | undefined;
    evidence?: string | undefined;
    remediation?: string | undefined;
  } = {},
): Finding {
  return {
    id: `${ruleId}/${suffix}`,
    severity,
    confidence: options.confidence ?? 'high',
    message,
    ...(options.location === undefined ? {} : { location: options.location }),
    ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
    ...(options.remediation === undefined ? {} : { remediation: options.remediation }),
  };
}

function pass(summary: string, findings: Finding[] = []): RuleEvaluation {
  return { outcome: 'pass', findings, summary };
}

function fail(score: number, summary: string, findings: Finding[]): RuleEvaluation {
  return { outcome: 'fail', score, findings, summary };
}

function skip(summary: string): RuleEvaluation {
  return { outcome: 'skip', findings: [], summary };
}

function proportional(
  meta: RuleMeta,
  passed: number,
  total: number,
  findings: Finding[],
  passingSummary: string,
  failingSummary: string,
): RuleEvaluation {
  if (total === 0) return skip('No applicable pages were found');
  if (passed === total) return pass(passingSummary, findings);
  return fail(Math.round((passed / total) * meta.weight), failingSummary, findings);
}

function htmlPages(inventory: AuditInventory): PageRecord[] {
  return inventory.pages.filter((page) => page.mediaType.includes('html'));
}

function pageIdentity(page: PageRecord): string {
  return page.url ?? page.path ?? page.id;
}

function baseUrl(inventory: AuditInventory): string {
  if (inventory.target.mode === 'http') return new URL(inventory.target.value).origin;
  return 'https://local.invalid';
}

const robotsMeta: RuleMeta = {
  id: 'discovery/robots',
  title: 'AI crawler access',
  description: 'Checks robots.txt validity and access for representative AI crawlers.',
  category: 'discovery',
  weight: 8,
  supports: ['local', 'http'],
  standard: 'https://www.rfc-editor.org/rfc/rfc9309',
};

const robotsRule: Rule = {
  meta: robotsMeta,
  evaluate({ inventory }) {
    const robots = resource(inventory, 'robots.txt');
    if (!robots) {
      const uncertain = uncertainResource(inventory, 'robots.txt');
      if (uncertain) return acquisitionError(robotsMeta, 'robots.txt', uncertain);
      return fail(0, 'robots.txt is missing', [finding(
        robotsMeta.id,
        'missing',
        'error',
        'No robots.txt resource was discovered.',
        { remediation: 'Publish /robots.txt and declare crawler access intentionally.' },
      )]);
    }
    if (Buffer.byteLength(robots.content) > MAX_ROBOTS_POLICY_BYTES) {
      return {
        outcome: 'error',
        summary: 'robots.txt exceeds the safe parser boundary',
        findings: [finding(
          robotsMeta.id,
          'too-large',
          'error',
          `robots.txt exceeds the ${MAX_ROBOTS_POLICY_BYTES}-byte policy-analysis limit, so crawler access was not scored.`,
          {
            evidence: `${robots.bytes} bytes`,
            remediation: 'Reduce robots.txt to a concise policy file and rerun the audit.',
          },
        )],
      };
    }

    const origin = baseUrl(inventory);
    const parser = robotsParser(`${origin}/robots.txt`, robots.content);
    const paths = htmlPages(inventory)
      .map((page) => page.url ?? `/${(page.path ?? '').replace(/^\/+/, '')}`)
      .filter(Boolean);
    if (paths.length === 0) paths.push(`${origin}/docs/`);
    const blocked: string[] = [];

    for (const crawler of AI_CRAWLERS) {
      for (const path of paths.slice(0, 25)) {
        const url = new URL(path, origin).href;
        if (parser.isAllowed(url, crawler) === false) {
          blocked.push(`${crawler} -> ${new URL(url).pathname}`);
          break;
        }
      }
    }

    if (blocked.length === 0) return pass('Representative AI crawlers can reach audited content');
    const score = Math.max(0, robotsMeta.weight - blocked.length * 2);
    return fail(score, `${blocked.length} AI crawler policies block audited content`, [finding(
      robotsMeta.id,
      'blocked',
      'error',
      'robots.txt blocks one or more representative AI crawlers from audited content.',
      {
        evidence: blocked.join(', '),
        remediation: 'Review the matching RFC 9309 groups and allow the intended documentation paths.',
      },
    )]);
  },
};

const sitemapMeta: RuleMeta = {
  id: 'discovery/sitemap',
  title: 'Sitemap discovery',
  description: 'Checks Sitemap protocol structure and loc entries.',
  category: 'discovery',
  weight: 7,
  supports: ['local', 'http'],
  standard: 'https://www.sitemaps.org/protocol.html',
};

const sitemapRule: Rule = {
  meta: sitemapMeta,
  evaluate({ inventory }) {
    const sitemap = resource(inventory, 'sitemap.xml');
    if (!sitemap) {
      const uncertain = uncertainResource(inventory, 'sitemap.xml');
      if (uncertain) return acquisitionError(sitemapMeta, 'sitemap.xml', uncertain);
      return fail(0, 'Sitemap is missing', [finding(
        sitemapMeta.id,
        'missing',
        'error',
        'No sitemap.xml resource was discovered.',
        { remediation: 'Publish a UTF-8 sitemap.xml and reference it from robots.txt.' },
      )]);
    }
    const document = parseSitemapDocument(sitemap.content);
    if (document.ok) {
      const invalid = document.locations.filter((value) => {
        try {
          const parsed = new URL(value);
          return parsed.protocol !== 'http:' && parsed.protocol !== 'https:';
        } catch {
          return true;
        }
      });
      if (invalid.length === 0) {
        return pass(`Sitemap contains ${document.locations.length} valid location${document.locations.length === 1 ? '' : 's'}`);
      }
      return fail(3, 'Sitemap contains invalid locations', [finding(
        sitemapMeta.id,
        'invalid',
        'error',
        'sitemap.xml does not contain a valid urlset/sitemapindex with absolute HTTP(S) loc entries.',
        {
          evidence: `${document.locations.length} loc entries; ${invalid.length} invalid`,
          remediation: 'Validate the file against the Sitemap protocol and include at least one absolute loc URL.',
        },
      )]);
    }
    return fail(0, 'Sitemap XML could not be parsed', [finding(
      sitemapMeta.id,
      'parse-error',
      'error',
      'sitemap.xml could not be parsed or did not follow the Sitemap protocol.',
      { evidence: document.error, remediation: 'Publish well-formed Sitemap protocol XML.' },
    )]);
  },
};

const llmsMeta: RuleMeta = {
  id: 'discovery/llms-txt',
  title: 'llms.txt guidance',
  description: 'Checks the emerging llms.txt v2.1 structure and linked Markdown guidance.',
  category: 'discovery',
  weight: 8,
  supports: ['local', 'http'],
  standard: 'https://llmstxt.org/',
};

function hasBlockquoteSummary(value: string): boolean {
  let lineStart = 0;
  while (lineStart < value.length) {
    const lineEnd = value.indexOf('\n', lineStart);
    const end = lineEnd < 0 ? value.length : lineEnd;
    let cursor = lineStart;
    while (cursor < end && (value[cursor] === ' ' || value[cursor] === '\t' || value[cursor] === '\r')) cursor += 1;
    if (value[cursor] === '>') {
      cursor += 1;
      while (cursor < end && (value[cursor] === ' ' || value[cursor] === '\t' || value[cursor] === '\r')) cursor += 1;
      if (cursor < end) return true;
    }
    if (lineEnd < 0) break;
    lineStart = lineEnd + 1;
  }
  return false;
}

const llmsRule: Rule = {
  meta: llmsMeta,
  evaluate({ inventory }) {
    const llms = resource(inventory, 'llms.txt');
    if (!llms) {
      const uncertain = uncertainResource(inventory, 'llms.txt');
      if (uncertain) return acquisitionError(llmsMeta, 'llms.txt', uncertain);
      return fail(0, 'llms.txt is missing', [finding(
        llmsMeta.id,
        'missing',
        'warning',
        'No llms.txt guidance file was discovered.',
        { remediation: 'Publish a concise /llms.txt with an H1, summary, sections, and links to clean Markdown content.' },
      )]);
    }
    const analyzedContent = llms.content.slice(0, 50_001);
    const hasTitle = extractMarkdownHeadings(analyzedContent).some((heading) => heading.level === 1 && heading.text.length > 0);
    const hasSummary = hasBlockquoteSummary(analyzedContent);
    const links = extractMarkdownLinks(analyzedContent).map((link) => link.href);
    const markdownLinks = links.filter((link) => /\.md(?:[#?]|$)/i.test(link));
    const concise = llms.content.length <= 50_000;
    const earned = [hasTitle, hasSummary, links.length > 0, markdownLinks.length > 0, concise].filter(Boolean).length;
    if (earned === 5) return pass(`llms.txt provides ${links.length} guided link${links.length === 1 ? '' : 's'}`);
    const missing = [
      !hasTitle && 'H1 title',
      !hasSummary && 'blockquote summary',
      links.length === 0 && 'documentation links',
      markdownLinks.length === 0 && 'Markdown targets',
      !concise && 'bounded length',
    ].filter((item): item is string => typeof item === 'string');
    return fail(Math.round((earned / 5) * llmsMeta.weight), 'llms.txt needs stronger structure', [finding(
      llmsMeta.id,
      'structure',
      'warning',
      `llms.txt is missing: ${missing.join(', ')}.`,
      { evidence: `${links.length} links, ${Buffer.byteLength(llms.content)} bytes`, remediation: 'Follow the llms.txt v2.1 proposal and link to clean Markdown resources.' },
    )]);
  },
};

const agentInstructionsMeta: RuleMeta = {
  id: 'capability/agent-instructions',
  title: 'Agent instructions',
  description: 'Checks for useful AGENTS.md or CLAUDE.md project context.',
  category: 'capability',
  weight: 5,
  supports: ['local', 'http'],
};

const agentInstructionsRule: Rule = {
  meta: agentInstructionsMeta,
  evaluate({ inventory }) {
    const instructions = resource(inventory, 'AGENTS.md', 'CLAUDE.md');
    if (!instructions) {
      const uncertain = uncertainResource(inventory, 'AGENTS.md', 'CLAUDE.md');
      if (uncertain) return acquisitionError(agentInstructionsMeta, 'Agent instructions', uncertain);
      return fail(0, 'Agent instructions are missing', [finding(
      agentInstructionsMeta.id,
      'missing',
      'warning',
      'No AGENTS.md or CLAUDE.md resource was discovered.',
      { remediation: 'Add concise project purpose, structure, commands, conventions, and constraints.' },
      )]);
    }
    const sections = ['project', 'command', 'structure', 'constraint'];
    const matched = sections.filter((section) => instructions.content.toLowerCase().includes(section));
    if (matched.length >= 3) return pass('Agent instructions include actionable project context');
    return fail(Math.round((matched.length / 3) * agentInstructionsMeta.weight), 'Agent instructions are incomplete', [finding(
      agentInstructionsMeta.id,
      'incomplete',
      'warning',
      'Agent instructions lack actionable development context.',
      { evidence: `Detected sections: ${matched.join(', ') || 'none'}`, remediation: 'Document the project overview, structure, executable commands, and constraints.' },
    )]);
  },
};

const statusMeta: RuleMeta = {
  id: 'crawlability/http-status',
  title: 'HTTP status health',
  description: 'Checks crawled pages for successful status codes and redirect failures.',
  category: 'crawlability',
  weight: 8,
  supports: ['http'],
  standard: 'https://www.rfc-editor.org/rfc/rfc9110',
};

const statusRule: Rule = {
  meta: statusMeta,
  evaluate({ inventory }) {
    const operationalFailures = inventory.responses?.filter((response) => (
      response.status === null || response.errorCode !== undefined
    )) ?? [];
    if (operationalFailures.length > 0) {
      return {
        outcome: 'error',
        summary: `${operationalFailures.length} page request${operationalFailures.length === 1 ? '' : 's'} could not be evaluated`,
        findings: operationalFailures.map((response) => finding(
          statusMeta.id,
          `request-${stableSuffix(response.requestedUrl)}`,
          'error',
          response.errorMessage ?? `Request failed before an HTTP status was available: ${response.requestedUrl}`,
          {
            location: { url: response.finalUrl },
            remediation: 'Retry the audit after resolving the network, policy, timeout, or response-limit failure.',
          },
        )),
      };
    }
    const responseCandidates = inventory.responses?.filter((response) => response.status !== null);
    const candidates = responseCandidates ?? inventory.pages.filter((page) => page.status !== undefined).map((page) => ({
      requestedUrl: pageIdentity(page),
      finalUrl: pageIdentity(page),
      status: page.status ?? null,
      depth: page.depth ?? 0,
    }));
    const bad = candidates.filter((response) => (response.status ?? 0) < 200 || (response.status ?? 0) >= 300);
    const findings = bad.map((response) => finding(
      statusMeta.id,
      stableSuffix(response.requestedUrl),
      'error',
      `${response.requestedUrl} returned HTTP ${response.status ?? 'unknown'}.`,
      {
        location: { url: response.finalUrl },
        remediation: 'Restore a successful response or update inbound links and discovery files.',
      },
    ));
    return proportional(statusMeta, candidates.length - bad.length, candidates.length, findings, 'All crawled pages returned successful status codes', `${bad.length} crawled page${bad.length === 1 ? '' : 's'} failed`);
  },
};

const canonicalMeta: RuleMeta = {
  id: 'trust/canonical-indexability',
  title: 'Canonical and indexability consistency',
  description: 'Checks canonical presence, self-reference, and robots meta directives for contradictory signals.',
  category: 'trust',
  weight: 7,
  supports: ['local', 'http'],
};

const canonicalRule: Rule = {
  meta: canonicalMeta,
  evaluate({ inventory }) {
    const candidates = htmlPages(inventory);
    let passed = 0;
    const findings: Finding[] = [];
    for (const page of candidates) {
      const noindex = /(?:^|[,\s])noindex(?:[,\s]|$)/i.test(page.robots ?? '');
      const canonicalMatches = canonicalMatchesPage(page);
      if (canonicalMatches && !noindex) {
        passed += 1;
      } else {
        findings.push(finding(
          canonicalMeta.id,
          stableSuffix(pageIdentity(page)),
          noindex ? 'error' : 'warning',
          noindex ? 'A crawled content page is marked noindex.' : 'A content page is missing a self-referencing canonical URL.',
          { location: pageLocation(page), evidence: page.canonical ?? page.robots ?? 'canonical missing', remediation: 'Publish a valid preferred canonical URL and remove unintended noindex directives.' },
        ));
      }
    }
    return proportional(canonicalMeta, passed, candidates.length, findings, 'Canonical and indexability signals are consistent', 'Canonical or indexability signals conflict');
  },
};

function canonicalMatchesPage(page: PageRecord): boolean {
  if (!page.canonical) return false;
  try {
    if (page.url === undefined) {
      const localPageUrl = new URL((page.path ?? page.id).replace(/\\/gu, '/'), 'https://local.invalid/');
      const canonical = new URL(page.canonical, localPageUrl);
      return (canonical.protocol === 'http:' || canonical.protocol === 'https:')
        && normalizeDocumentPath(canonical.pathname) === normalizeDocumentPath(localPageUrl.pathname);
    }
    return new URL(page.canonical, page.url).href === page.url;
  } catch {
    return false;
  }
}

function normalizeDocumentPath(value: string): string {
  const normalized = value.replace(/\/index\.html?$/iu, '/');
  return normalized.length > 1 ? normalized.replace(/\/$/u, '') : normalized;
}

const linksMeta: RuleMeta = {
  id: 'crawlability/internal-links',
  title: 'Internal link health',
  description: 'Checks discovered same-site links for broken targets.',
  category: 'crawlability',
  weight: 7,
  supports: ['local', 'http'],
};

const linksRule: Rule = {
  meta: linksMeta,
  evaluate({ inventory }) {
    const internal = inventory.links.filter((link) => link.internal);
    if (internal.length === 0) return skip('No internal links were discovered');
    const checked = internal.filter((link) => link.status !== undefined);
    if (checked.length === 0) return skip('No internal link targets were checked');
    const broken = checked.filter((link) => (link.status ?? 0) >= 400);
    const findings = broken.map((link) => finding(
      linksMeta.id,
      stableSuffix(`${link.from}->${link.to}`),
      'error',
      `Internal link target returned HTTP ${link.status ?? 'unknown'}.`,
      { evidence: `${link.from} -> ${link.to}`, remediation: 'Fix or remove the link, or restore the target.' },
    ));
    return proportional(linksMeta, checked.length - broken.length, checked.length, findings, 'No broken checked internal links were found', `${broken.length} internal link${broken.length === 1 ? '' : 's'} failed`);
  },
};

const structureMeta: RuleMeta = {
  id: 'content/structure',
  title: 'Content structure',
  description: 'Checks headings and primary content landmarks.',
  category: 'content',
  weight: 7,
  supports: ['local', 'http'],
};

function hasValidHeadings(headings: PageRecord['headings']): boolean {
  if (headings?.filter((heading) => heading.level === 1).length !== 1) return false;
  for (let index = 1; index < headings.length; index += 1) {
    const current = headings[index];
    const previous = headings[index - 1];
    if (current && previous && current.level > previous.level + 1) return false;
  }
  return true;
}

const structureRule: Rule = {
  meta: structureMeta,
  evaluate({ inventory }) {
    const candidates = inventory.pages.filter((page) => page.mediaType.includes('html') || page.mediaType.includes('markdown'));
    const invalid = candidates.filter((page) => !hasValidHeadings(page.headings) || (page.mediaType.includes('html') && page.hasMain !== true));
    const findings = invalid.map((page) => finding(
      structureMeta.id,
      stableSuffix(pageIdentity(page)),
      'warning',
      'Page needs one H1, sequential heading levels, and a primary main landmark.',
      { location: pageLocation(page), remediation: 'Use one descriptive H1, avoid skipped heading levels, and wrap primary HTML content in <main>.' },
    ));
    return proportional(structureMeta, candidates.length - invalid.length, candidates.length, findings, 'Pages have clear semantic structure', `${invalid.length} page${invalid.length === 1 ? '' : 's'} need structural fixes`);
  },
};

const ratioMeta: RuleMeta = {
  id: 'content/useful-ratio',
  title: 'Context efficiency',
  description: 'Measures useful page text relative to HTML boilerplate.',
  category: 'content',
  weight: 6,
  supports: ['local', 'http'],
};

const ratioRule: Rule = {
  meta: ratioMeta,
  evaluate({ inventory }) {
    const candidates = htmlPages(inventory).filter((page) => page.usefulContentRatio !== undefined);
    const noisy = candidates.filter((page) => (page.usefulContentRatio ?? 0) < 0.55);
    const findings = noisy.map((page) => finding(
      ratioMeta.id,
      stableSuffix(pageIdentity(page)),
      'warning',
      'Useful content is less than 55% of extracted page text.',
      { location: pageLocation(page), evidence: `${Math.round((page.usefulContentRatio ?? 0) * 100)}% useful content`, remediation: 'Reduce repeated navigation/boilerplate or provide a clean Markdown alternative.' },
    ));
    return proportional(ratioMeta, candidates.length - noisy.length, candidates.length, findings, 'HTML pages have an efficient useful-content ratio', `${noisy.length} HTML page${noisy.length === 1 ? '' : 's'} contain excessive boilerplate`);
  },
};

const markdownMeta: RuleMeta = {
  id: 'content/markdown-alternatives',
  title: 'Markdown alternatives',
  description: 'Checks whether HTML documentation exposes clean Markdown equivalents.',
  category: 'content',
  weight: 6,
  supports: ['local', 'http'],
  standard: 'https://llmstxt.org/',
};

function markdownCandidates(page: PageRecord): string[] {
  const identity = page.url ?? page.path ?? page.id;
  const withoutTrailing = identity.replace(/\/$/, '');
  const withoutHtml = withoutTrailing.replace(/\.html?$/i, '');
  return [`${withoutTrailing}.md`, `${withoutHtml}.md`, `${withoutTrailing}/index.md`];
}

function isMarkdownCandidate(link: string, page: PageRecord): boolean {
  try {
    const pageUrl = new URL(page.url ?? page.path ?? page.id, 'https://local.invalid/');
    const linkedUrl = new URL(link, pageUrl);
    return markdownCandidates(page).some((candidate) => {
      const candidateUrl = new URL(candidate, pageUrl);
      return linkedUrl.origin === candidateUrl.origin
        && normalizeDocumentPath(linkedUrl.pathname) === normalizeDocumentPath(candidateUrl.pathname);
    });
  } catch {
    return false;
  }
}

const markdownRule: Rule = {
  meta: markdownMeta,
  evaluate({ inventory }) {
    const candidates = htmlPages(inventory);
    const identities = new Set(inventory.pages.map(pageIdentity));
    let passed = 0;
    const findings: Finding[] = [];
    for (const page of candidates) {
      const linked = page.links.some((link) => isMarkdownCandidate(link, page));
      const paired = markdownCandidates(page).some((candidate) => identities.has(candidate));
      if (linked || paired) {
        passed += 1;
      } else {
        findings.push(finding(
          markdownMeta.id,
          stableSuffix(pageIdentity(page)),
          'warning',
          'No clean Markdown alternative was discovered for an HTML page.',
          { location: pageLocation(page), remediation: 'Publish a matching .md equivalent and link it from the HTML page or llms.txt.' },
        ));
      }
    }
    return proportional(markdownMeta, passed, candidates.length, findings, 'HTML pages expose Markdown alternatives', `${candidates.length - passed} HTML page${candidates.length - passed === 1 ? '' : 's'} lack Markdown alternatives`);
  },
};

const tokenMeta: RuleMeta = {
  id: 'content/token-budget',
  title: 'Token budgets',
  description: 'Checks whether individual pages fit comfortably in agent context.',
  category: 'content',
  weight: 7,
  supports: ['local', 'http'],
};

const tokenRule: Rule = {
  meta: tokenMeta,
  evaluate({ inventory }) {
    const candidates = inventory.pages.filter((page) => page.tokens !== undefined);
    const oversized = candidates.filter((page) => (page.tokens ?? 0) > 30_000);
    const findings = oversized.map((page) => finding(
      tokenMeta.id,
      stableSuffix(pageIdentity(page)),
      (page.tokens ?? 0) > 50_000 ? 'error' : 'warning',
      'Page exceeds the recommended 30,000-token budget.',
      { location: pageLocation(page), evidence: `${page.tokens ?? 0} tokens`, remediation: 'Split the page by task or concept and link the smaller pages from llms.txt.' },
    ));
    return proportional(tokenMeta, candidates.length - oversized.length, candidates.length, findings, 'Pages stay within the default token budget', `${oversized.length} page${oversized.length === 1 ? '' : 's'} exceed the token budget`);
  },
};

const metadataMeta: RuleMeta = {
  id: 'trust/page-metadata',
  title: 'Page metadata',
  description: 'Checks HTML title, description, and document language.',
  category: 'trust',
  weight: 6,
  supports: ['local', 'http'],
};

const metadataRule: Rule = {
  meta: metadataMeta,
  evaluate({ inventory }) {
    const candidates = htmlPages(inventory);
    let passed = 0;
    const findings: Finding[] = [];
    for (const page of candidates) {
      const missing = [
        !page.title && 'title',
        !page.description && 'description',
        !page.language && 'language',
      ].filter((item): item is string => typeof item === 'string');
      if (missing.length === 0) {
        passed += 1;
      } else {
        findings.push(finding(
          metadataMeta.id,
          stableSuffix(pageIdentity(page)),
          'warning',
          `Page is missing ${missing.join(', ')} metadata.`,
          { location: pageLocation(page), remediation: 'Add a unique title, concise description, and valid document language.' },
        ));
      }
    }
    return proportional(metadataMeta, passed, candidates.length, findings, 'Pages expose descriptive metadata', `${candidates.length - passed} page${candidates.length - passed === 1 ? '' : 's'} have incomplete metadata`);
  },
};

const structuredMeta: RuleMeta = {
  id: 'trust/structured-data',
  title: 'Structured data',
  description: 'Checks for parseable Schema.org JSON-LD on HTML content.',
  category: 'trust',
  weight: 4,
  supports: ['local', 'http'],
  standard: 'https://schema.org/docs/gs.html',
};

function includesSchemaOrgContext(value: unknown): boolean {
  if (typeof value === 'string') {
    try {
      const hostname = new URL(value).hostname.toLowerCase();
      return hostname === 'schema.org' || hostname.endsWith('.schema.org');
    } catch {
      return /^(?:[\w-]+\.)*schema\.org(?:\/|$)/iu.test(value.trim());
    }
  }
  if (Array.isArray(value)) return value.some(includesSchemaOrgContext);
  if (!value || typeof value !== 'object') return false;
  return Object.values(value as Record<string, unknown>).some(includesSchemaOrgContext);
}

function hasSchemaOrgNode(value: unknown, inheritedContext = false): boolean {
  if (Array.isArray(value)) return value.some((entry) => hasSchemaOrgNode(entry, inheritedContext));
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  const context = inheritedContext || includesSchemaOrgContext(record['@context']);
  const type = record['@type'];
  const typed = typeof type === 'string'
    ? type.trim().length > 0
    : Array.isArray(type) && type.some((entry) => typeof entry === 'string' && entry.trim().length > 0);
  if (context && typed) return true;
  return hasSchemaOrgNode(record['@graph'], context);
}

const structuredRule: Rule = {
  meta: structuredMeta,
  evaluate({ inventory }) {
    const candidates = htmlPages(inventory);
    const valid = candidates.filter((page) => (
      page.structuredData?.some((value) => hasSchemaOrgNode(value)) === true
      && (page.jsonLdErrors ?? 0) === 0
    ));
    const validPages = new Set(valid);
    const findings = candidates
      .filter((page) => !validPages.has(page))
      .map((page) => {
        const invalidScripts = page.jsonLdErrors ?? 0;
        return finding(
          structuredMeta.id,
          stableSuffix(pageIdentity(page)),
          invalidScripts > 0 ? 'error' : 'notice',
          invalidScripts > 0
            ? `Page contains ${invalidScripts} invalid JSON-LD script${invalidScripts === 1 ? '' : 's'}.`
            : 'No parseable Schema.org JSON-LD node with @context and @type was discovered.',
          {
            location: pageLocation(page),
            confidence: invalidScripts > 0 ? 'high' : 'medium',
            remediation: invalidScripts > 0
              ? 'Correct or remove malformed JSON-LD, then validate it against the intended Schema.org vocabulary.'
              : 'Add relevant Schema.org JSON-LD when it accurately describes this content.',
          },
        );
      });
    return proportional(structuredMeta, valid.length, candidates.length, findings, 'HTML pages include valid structured data', `${candidates.length - valid.length} HTML page${candidates.length - valid.length === 1 ? '' : 's'} lack valid structured data`);
  },
};

const capabilityMeta: RuleMeta = {
  id: 'capability/api-and-skill',
  title: 'Machine-readable capabilities',
  description: 'Checks for OpenAPI or skill documentation that explains supported actions.',
  category: 'capability',
  weight: 5,
  supports: ['local', 'http'],
};

const capabilityRule: Rule = {
  meta: capabilityMeta,
  evaluate({ inventory }) {
    const openapi = resource(
      inventory,
      'openapi',
      'openapi.json',
      'openapi.yaml',
      'openapi.yml',
      'swagger.json',
      'swagger.yaml',
      'swagger.yml',
    );
    const skill = resource(inventory, 'skill.md', 'SKILL.md');
    if (!openapi && !skill) {
      const uncertain = uncertainResource(
        inventory,
        'openapi.json',
        'openapi.yaml',
        'openapi.yml',
        'swagger.json',
        'swagger.yaml',
        'swagger.yml',
        'skill.md',
        'SKILL.md',
      );
      if (uncertain) return acquisitionError(capabilityMeta, 'Capability documents', uncertain);
    }
    const openapiValidation = openapi === undefined
      ? { valid: false, limited: false }
      : validateOpenApiDocument(openapi.content);
    if (openapiValidation.limited) {
      return {
        outcome: 'error',
        summary: 'OpenAPI document exceeds safe parser boundaries',
        findings: [finding(
          capabilityMeta.id,
          'openapi-analysis-limit',
          'error',
          'The OpenAPI document exceeded structural or size safety limits, so capability discovery was not scored.',
          { remediation: 'Reduce or split the OpenAPI document and keep collection nesting within practical bounds.' },
        )],
      };
    }
    const openapiValid = openapiValidation.valid;
    const skillValid = skill !== undefined && /(?:^|\n)(?:name:|#\s+|##\s+(?:inputs|constraints|capabilities))/im.test(skill.content);
    if (openapiValid && skillValid) return pass('OpenAPI and skill documentation advertise capabilities');
    if (openapiValid || skillValid) return fail(3, 'Only one machine-readable capability format was discovered', [finding(
      capabilityMeta.id,
      'partial',
      'notice',
      openapiValid ? 'A skill document was not discovered.' : 'An OpenAPI document was not discovered.',
      { remediation: 'Add the missing capability format so agents can discover operations and operating constraints.' },
    )]);
    return fail(0, 'No machine-readable capability documentation was discovered', [finding(
      capabilityMeta.id,
      'missing',
      'warning',
      'No valid OpenAPI or skill document was discovered.',
      { remediation: 'Publish an OpenAPI definition for APIs and a concise skill document for agent workflows.' },
    )]);
  },
};

function openApiStructureWithinLimits(content: string): boolean {
  if (Buffer.byteLength(content) > MAX_OPENAPI_BYTES) return false;
  const flowStack: string[] = [];
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let comment = false;
  let lineStart = 0;
  let lineCount = 1;
  let tokenCount = 0;
  let aliasCount = 0;

  for (let index = 0; index < content.length; index += 1) {
    const character = content[index] ?? '';
    if (character === '\n') {
      if (index - lineStart > MAX_OPENAPI_LINE_CHARACTERS) return false;
      lineStart = index + 1;
      lineCount += 1;
      if (lineCount > MAX_OPENAPI_LINES) return false;
      comment = false;
      continue;
    }
    if (index - lineStart > MAX_OPENAPI_LINE_CHARACTERS) return false;
    if (comment) continue;
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && character === '\\') {
        escaped = true;
        continue;
      }
      if (character === quote) {
        if (quote === "'" && content[index + 1] === "'") index += 1;
        else quote = null;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '#' && (index === lineStart || /[ \t]/u.test(content[index - 1] ?? ''))) {
      comment = true;
      continue;
    }
    if ((character === ' ' || character === '\t') && index === lineStart) {
      let indentation = 1;
      while (content[index + 1] === ' ' || content[index + 1] === '\t') {
        indentation += 1;
        index += 1;
      }
      if (indentation > MAX_OPENAPI_FLOW_DEPTH * 2) return false;
      continue;
    }
    if (character === '[' || character === '{') {
      flowStack.push(character);
      tokenCount += 1;
      if (flowStack.length > MAX_OPENAPI_FLOW_DEPTH) return false;
    } else if (character === ']' || character === '}') {
      const expected = character === ']' ? '[' : '{';
      if (flowStack.at(-1) === expected) flowStack.pop();
      else flowStack.length = 0;
      tokenCount += 1;
    } else if (character === ',' || character === ':') {
      tokenCount += 1;
    } else if (character === '&' || character === '*') {
      aliasCount += 1;
      if (aliasCount > 100) return false;
    }
    if (tokenCount > MAX_OPENAPI_TOKENS) return false;
  }
  return true;
}

function validateOpenApiDocument(content: string): { valid: boolean; limited: boolean } {
  if (!openApiStructureWithinLimits(content)) return { valid: false, limited: true };
  try {
    const document = parseDocument(content, {
      schema: 'core',
      strict: true,
      uniqueKeys: true,
    });
    if (document.errors.length > 0) return { valid: false, limited: false };
    const parsed = document.toJS({ maxAliasCount: 50 }) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { valid: false, limited: false };
    const record = parsed as Record<string, unknown>;
    const version = record.openapi ?? record.swagger;
    return {
      valid: (typeof version === 'string' || typeof version === 'number')
        && /^(?:2(?:\.0)?|3\.\d+(?:\.\d+)?)$/u.test(String(version)),
      limited: false,
    };
  } catch {
    return { valid: false, limited: false };
  }
}

const permissionsMeta: RuleMeta = {
  id: 'capability/permissions',
  title: 'Permissions and rate limits',
  description: 'Checks whether agent access, permissions, and rate limits are explicit.',
  category: 'capability',
  weight: 3,
  supports: ['local', 'http'],
};

function hasPermissionPolicy(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.entries(record).some(([key, policy]) => {
    if (!/^(?:access|actions?|allow|capabilities|deny|interactions|permissions|scopes)$/iu.test(key)) return false;
    if (typeof policy === 'boolean') return true;
    if (typeof policy === 'string') return policy.trim().length > 0;
    if (Array.isArray(policy)) return policy.length > 0;
    return policy !== null && typeof policy === 'object' && Object.keys(policy).length > 0;
  });
}

function permissionStructureWithinLimits(content: string): boolean {
  if (Buffer.byteLength(content) > MAX_PERMISSION_BYTES) return false;
  const stack: string[] = [];
  let quoted = false;
  let escaped = false;
  let tokens = 0;
  for (const character of content) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quoted = false;
      continue;
    }
    if (character === '"') {
      quoted = true;
      continue;
    }
    if (character === '{' || character === '[') {
      stack.push(character);
      tokens += 1;
      if (stack.length > MAX_PERMISSION_DEPTH) return false;
    } else if (character === '}' || character === ']') {
      const expected = character === '}' ? '{' : '[';
      if (stack.at(-1) === expected) stack.pop();
      else stack.length = 0;
      tokens += 1;
    } else if (character === ':' || character === ',') {
      tokens += 1;
    }
    if (tokens > MAX_PERMISSION_TOKENS) return false;
  }
  return true;
}

function isAsciiWhitespace(value: string): boolean {
  return value === ' ' || value === '\t' || value === '\r' || value === '\n';
}

function hasRateLimitSignal(value: string): boolean {
  const lower = value.toLowerCase();
  if (lower.includes('rate limit') || lower.includes('rate-limit')) return true;

  for (let index = 0; index < lower.length; index += 1) {
    const character = lower[index] ?? '';
    if (character >= '0' && character <= '9') {
      let cursor = index + 1;
      while (cursor < lower.length && (lower[cursor] ?? '') >= '0' && (lower[cursor] ?? '') <= '9') cursor += 1;
      while (cursor < lower.length && isAsciiWhitespace(lower[cursor] ?? '')) cursor += 1;
      if (lower[cursor] === '/') {
        cursor += 1;
        while (cursor < lower.length && isAsciiWhitespace(lower[cursor] ?? '')) cursor += 1;
        const unit = lower[cursor];
        if (unit === 's' || unit === 'm' || unit === 'h') return true;
      }
      index = cursor - 1;
      continue;
    }

    if (!lower.startsWith('request', index)) continue;
    let cursor = index + 'request'.length;
    if (lower[cursor] === 's') cursor += 1;
    while (cursor < lower.length && isAsciiWhitespace(lower[cursor] ?? '')) cursor += 1;
    if (lower[cursor] === '/') cursor += 1;
    else if (lower.startsWith('per', cursor)) cursor += 3;
    else continue;
    while (cursor < lower.length && isAsciiWhitespace(lower[cursor] ?? '')) cursor += 1;
    if (lower.startsWith('second', cursor) || lower.startsWith('minute', cursor) || lower.startsWith('hour', cursor)) return true;
  }
  return false;
}

const permissionsRule: Rule = {
  meta: permissionsMeta,
  evaluate({ inventory }) {
    const permissions = resource(inventory, 'agent-permissions.json');
    const skill = resource(inventory, 'skill.md', 'SKILL.md');
    if (!permissions && !skill) {
      const uncertain = uncertainResource(inventory, 'agent-permissions.json', 'skill.md', 'SKILL.md');
      if (uncertain) return acquisitionError(permissionsMeta, 'Permission documents', uncertain);
    }
    if (permissions && !permissionStructureWithinLimits(permissions.content)) {
      return {
        outcome: 'error',
        summary: 'Permission document exceeds safe parser boundaries',
        findings: [finding(
          permissionsMeta.id,
          'analysis-limit',
          'error',
          'agent-permissions.json exceeded structural or size safety limits, so permissions were not scored.',
          { remediation: 'Publish a concise permission document with bounded nesting and policy entries.' },
        )],
      };
    }
    let permissionsExplicit = false;
    if (permissions) {
      try {
        permissionsExplicit = hasPermissionPolicy(JSON.parse(permissions.content) as unknown);
      } catch {
        permissionsExplicit = false;
      }
    }
    const signalsLimits = hasRateLimitSignal(`${permissions?.content ?? ''}\n${skill?.content ?? ''}`);
    if (permissionsExplicit && signalsLimits) return pass('Agent permissions and rate limits are explicit');
    return fail(permissionsExplicit || signalsLimits ? 1 : 0, 'Permissions or rate limits are incomplete', [finding(
      permissionsMeta.id,
      'incomplete',
      'warning',
      'Agent permissions and rate-limit signals are incomplete.',
      { evidence: `permissions policy: ${permissionsExplicit ? 'present' : 'missing/invalid'}; rate limits: ${signalsLimits ? 'present' : 'missing'}`, remediation: 'Publish agent-permissions.json with explicit access/interactions and document concrete rate limits.' },
    )]);
  },
};

const duplicateMeta: RuleMeta = {
  id: 'content/duplicate-thin',
  title: 'Duplicate and thin content',
  description: 'Checks for thin pages and exact normalized-text duplicates.',
  category: 'content',
  weight: 6,
  supports: ['local', 'http'],
};

const duplicateRule: Rule = {
  meta: duplicateMeta,
  evaluate({ inventory }) {
    const candidates = inventory.pages.filter((page) => page.mediaType.includes('html') || page.mediaType.includes('markdown'));
    const counts = new Map<string, number>();
    for (const page of candidates) {
      if (page.contentHash) counts.set(page.contentHash, (counts.get(page.contentHash) ?? 0) + 1);
    }
    const invalid = candidates.filter((page) => page.text.trim().length < 120 || (page.contentHash !== undefined && (counts.get(page.contentHash) ?? 0) > 1));
    const findings = invalid.map((page) => {
      const duplicated = page.contentHash !== undefined && (counts.get(page.contentHash) ?? 0) > 1;
      return finding(
        duplicateMeta.id,
        stableSuffix(pageIdentity(page)),
        'warning',
        duplicated ? 'Page content exactly duplicates another audited page after text normalization.' : 'Page contains less than 120 characters of useful text.',
        { location: pageLocation(page), evidence: duplicated ? `content hash ${page.contentHash ?? ''}` : `${page.text.trim().length} text characters`, remediation: duplicated ? 'Consolidate duplicates or clearly differentiate each page.' : 'Add task-complete, specific information or merge the page into a stronger guide.' },
      );
    });
    return proportional(duplicateMeta, candidates.length - invalid.length, candidates.length, findings, 'Pages contain substantial, unique content', `${invalid.length} page${invalid.length === 1 ? '' : 's'} are thin or duplicated`);
  },
};

export const allRules: readonly Rule[] = Object.freeze([
  robotsRule,
  sitemapRule,
  llmsRule,
  agentInstructionsRule,
  statusRule,
  canonicalRule,
  linksRule,
  structureRule,
  ratioRule,
  markdownRule,
  tokenRule,
  metadataRule,
  structuredRule,
  capabilityRule,
  permissionsRule,
  duplicateRule,
]);

export function getRule(id: string): Rule | undefined {
  return allRules.find((rule) => rule.meta.id === id);
}
