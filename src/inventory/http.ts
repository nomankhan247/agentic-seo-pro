import type {
  AuditConfig,
  AuditInventory,
  InventoryDiagnostic,
  InventoryResponse,
  InventoryStats,
  LinkRecord,
  PageRecord,
  ResourceRecord,
} from '../types.js';
import { analyzePage, type AnalyzedPage, type PageKind } from './analyze.js';
import {
  createHttpClient as createNetworkClient,
  validateRemoteUrl,
  type HttpClient,
  type HttpClientOptions,
  type HttpFetchResult,
} from '../utils/network.js';
import { parseSitemapDocument } from '../utils/sitemap.js';
import { extractMarkdownLinks } from '../utils/text.js';

export { createHttpClient } from '../utils/network.js';

export interface FlatHttpInventoryOptions extends HttpClientOptions {
  maxPages: number;
  maxDepth: number;
  totalTimeoutMs: number;
  includeExternal?: boolean;
}

export type HttpInventoryConfig = AuditConfig | FlatHttpInventoryOptions;

export interface HttpInventoryRunOptions {
  signal?: AbortSignal;
}

export interface HttpInventoryStats extends InventoryStats {
  networkRequests: number;
  coalescedRequests: number;
  retries: number;
}

export interface HttpAuditInventory extends Omit<AuditInventory, 'stats'> {
  stats: HttpInventoryStats;
  limitReached: boolean;
}

type NormalizedHttpInventoryOptions = FlatHttpInventoryOptions & {
  includeExternal: boolean;
  retryBaseDelayMs: number;
  maxRetryDelayMs: number;
};

interface QueueEntry {
  url: string;
  depth: number;
}

interface RootResourceProbe {
  key: string;
  pathnames: readonly string[];
}

const ROOT_RESOURCES: readonly RootResourceProbe[] = [
  { key: 'agents', pathnames: ['/AGENTS.md', '/CLAUDE.md'] },
  { key: 'llms.txt', pathnames: ['/llms.txt'] },
  { key: 'openapi', pathnames: ['/openapi.json', '/openapi.yaml', '/openapi.yml', '/swagger.json', '/swagger.yaml', '/swagger.yml'] },
  { key: 'permissions', pathnames: ['/agent-permissions.json'] },
  { key: 'robots.txt', pathnames: ['/robots.txt'] },
  { key: 'sitemap.xml', pathnames: ['/sitemap.xml'] },
  { key: 'skill', pathnames: ['/skill.md', '/SKILL.md'] },
] as const;

const RESOURCE_PATHS = new Map<string, string>([
  ['/agents.md', 'agents'],
  ['/claude.md', 'claude'],
  ['/agent-permissions.json', 'permissions'],
  ['/openapi.json', 'openapi'],
  ['/openapi.yaml', 'openapi'],
  ['/openapi.yml', 'openapi'],
  ['/swagger.json', 'openapi'],
  ['/swagger.yaml', 'openapi'],
  ['/swagger.yml', 'openapi'],
  ['/skill.md', 'skill'],
]);

const MAX_ANALYZED_LINKS = 25_000;
const MAX_ANALYZED_HTML_TAGS = 25_000;
const MAX_ANALYZED_TEXT_CHARACTERS = 5_000_000;
const MAX_ANALYZED_STRUCTURED_DATA_CHARACTERS = 1_000_000;
const MAX_ANALYZED_SOURCE_CHARACTERS = 5_000_000;
const MAX_ANALYZED_LINK_CHARACTERS = 2_000_000;
const MAX_INVENTORY_LINKS = 25_000;
const MAX_ROBOTS_DISCOVERY_CHARACTERS = 512 * 1024;
const MAX_ROBOTS_DISCOVERY_LINE_CHARACTERS = 64 * 1024;

/** Build one shared, bounded inventory for every remote audit rule. */
export async function buildHttpInventory(
  startUrl: string | URL,
  input: HttpInventoryConfig,
  runOptions: HttpInventoryRunOptions = {},
): Promise<HttpAuditInventory> {
  const started = performance.now();
  const options = normalizeInventoryOptions(input);
  const timeoutSignal = AbortSignal.timeout(options.totalTimeoutMs);
  const auditSignal = runOptions.signal
    ? AbortSignal.any([runOptions.signal, timeoutSignal])
    : timeoutSignal;
  const validatedStart = await validateRemoteUrl(
    startUrl,
    options.allowPrivateHosts,
    options.lookup,
    auditSignal,
  );
  const targetOrigin = validatedStart.origin;
  const client = createNetworkClient(options);
  try {
  const diagnostics: InventoryDiagnostic[] = [];
  const resources = new Map<string, ResourceRecord>();
  const links: LinkRecord[] = [];
  const responses: InventoryResponse[] = [];
  const pages: PageRecord[] = [];
  const pageByUrl = new Map<string, PageRecord>();
  const statusByUrl = new Map<string, number>();
  const scheduled = new Map<string, number>();
  const queue: QueueEntry[] = [];
  let limitReached = false;
  let linkLimitReached = false;
  let retainedAnalyzedLinks = 0;
  let retainedHtmlTags = 0;
  let retainedTextCharacters = 0;
  let retainedStructuredDataCharacters = 0;
  let analyzedSourceCharacters = 0;
  let analyzedLinkCharacters = 0;

  const rootResultsPromise = fetchRootResources(client, targetOrigin, auditSignal);

  enqueue(validatedStart.href, 0);
  const rootResults = await rootResultsPromise;
  for (const { key, result } of rootResults.sort((left, right) => left.key.localeCompare(right.key))) {
    resources.set(key, toResource(key, result));
  }

  const sitemap = rootResults.find(({ key }) => key === 'sitemap.xml')?.result;
  const robots = rootResults.find(({ key }) => key === 'robots.txt')?.result;
  const sitemapQueue: { url: string; depth: number; result?: HttpFetchResult }[] = [];
  const scheduledSitemaps = new Set<string>();
  if (sitemap?.ok) scheduleSitemap(sitemap.finalUrl, 0, sitemap);
  if (robots?.ok) {
    const advertisedSitemaps = extractRobotsSitemaps(robots.body, robots.finalUrl);
    for (const url of advertisedSitemaps.urls) scheduleSitemap(url, 0);
    if (advertisedSitemaps.truncated) {
      limitReached = true;
      diagnostics.push({
        id: 'http/robots-discovery-limit',
        severity: 'error',
        message: 'robots.txt sitemap discovery reached its parsing safety limit; sitemap coverage may be incomplete.',
        location: robots.finalUrl,
      });
    }
  }
  while (sitemapQueue.length > 0 && scheduledSitemaps.size <= 16 && !auditSignal.aborted) {
    sitemapQueue.sort((left, right) => left.depth - right.depth || left.url.localeCompare(right.url));
    const entry = sitemapQueue.shift();
    if (!entry) break;
    const result = entry.result ?? await client.fetch(entry.url, { signal: auditSignal });
    if (!result.ok) {
      const existingSitemap = resources.get('sitemap.xml');
      if (!existingSitemap || !resourceAvailable(existingSitemap)) {
        resources.set('sitemap.xml', toResource('sitemap.xml', result));
      }
      if (result.error !== undefined || (result.status ?? 0) >= 500) {
        addFetchDiagnostic(diagnostics, result, entry.url);
      } else if (result.status !== null && result.status >= 400) {
        diagnostics.push({
          id: 'http/sitemap-status',
          severity: 'warning',
          message: `Advertised sitemap returned HTTP ${result.status}: ${entry.url}`,
          location: entry.url,
        });
      }
      continue;
    }
    const existingSitemap = resources.get('sitemap.xml');
    if (!existingSitemap || !resourceAvailable(existingSitemap)) {
      resources.set('sitemap.xml', toResource('sitemap.xml', result));
    }
    const document = extractSitemapDocument(result.body, result.finalUrl);
    if (!document.ok) {
      diagnostics.push({
        id: 'http/sitemap-invalid',
        severity: 'error',
        message: `Advertised sitemap is malformed or structurally invalid: ${document.error}`,
        location: result.finalUrl,
      });
      continue;
    }
    for (const url of document.pageUrls) {
      if (isCrawlable(url, targetOrigin, options.includeExternal)) enqueue(url, 0);
    }
    if (entry.depth < 2) {
      for (const url of document.sitemapUrls) scheduleSitemap(url, entry.depth + 1);
    } else if (document.sitemapUrls.length > 0) {
      limitReached = true;
    }
  }
  const llms = rootResults.find(({ key }) => key === 'llms.txt')?.result;
  if (llms?.ok) {
    for (const url of extractMarkdownUrls(llms.body, llms.finalUrl)) {
      const internal = sameCrawlSite(new URL(targetOrigin), new URL(url));
      recordLink({ from: llms.finalUrl, to: url, internal });
      if (isCrawlable(url, targetOrigin, options.includeExternal)) enqueue(url, 0);
    }
  }

  while (queue.length > 0 && pages.length < options.maxPages && !auditSignal.aborted) {
    queue.sort(compareQueueEntries);
    const capacity = Math.min(options.concurrency, options.maxPages - pages.length);
    const batch = queue.splice(0, capacity);
    const results = await Promise.all(batch.map(async (entry) => ({
      entry,
      result: await client.fetch(entry.url, { signal: auditSignal }),
    })));

    for (const { entry, result } of results.sort((left, right) => left.entry.url.localeCompare(right.entry.url))) {
      responses.push({
        requestedUrl: entry.url,
        finalUrl: result.finalUrl,
        status: result.status,
        depth: entry.depth,
        ...(result.error === undefined ? {} : {
          errorCode: result.error.code,
          errorMessage: result.error.message,
        }),
      });
      if (result.status !== null) {
        statusByUrl.set(entry.url, result.status);
        statusByUrl.set(result.finalUrl, result.status);
      }
      if (!result.ok) {
        addFetchDiagnostic(diagnostics, result, entry.url);
        continue;
      }
      const discoveredResourceKey = resourceKeyForUrl(result.finalUrl);
      if (discoveredResourceKey) {
        const existing = resources.get(discoveredResourceKey);
        if (!existing || !resourceAvailable(existing)) {
          resources.set(discoveredResourceKey, toResource(discoveredResourceKey, result));
        }
      }
      const analyzedResult = analyzeHttpPage(
        result,
        entry.depth,
        Math.max(0, MAX_ANALYZED_LINKS - retainedAnalyzedLinks),
        Math.max(0, MAX_ANALYZED_HTML_TAGS - retainedHtmlTags),
        Math.max(0, MAX_ANALYZED_TEXT_CHARACTERS - retainedTextCharacters),
        Math.max(
          0,
          MAX_ANALYZED_STRUCTURED_DATA_CHARACTERS - retainedStructuredDataCharacters,
        ),
        Math.max(0, MAX_ANALYZED_SOURCE_CHARACTERS - analyzedSourceCharacters),
        Math.max(0, MAX_ANALYZED_LINK_CHARACTERS - analyzedLinkCharacters),
      );
      if (!analyzedResult) continue;
      const analyzed = analyzedResult.page;
      if (!analyzed.url || pageByUrl.has(analyzed.url)) continue;
      retainedAnalyzedLinks += analyzed.linkDetails.length;
      retainedHtmlTags += analyzed.htmlTagsAnalyzed;
      retainedTextCharacters += analyzed.textCharactersAnalyzed;
      retainedStructuredDataCharacters += analyzed.structuredDataCharactersAnalyzed;
      analyzedSourceCharacters += analyzed.sourceCharactersAnalyzed;
      analyzedLinkCharacters += analyzed.linkCharactersAnalyzed;
      linkLimitReached ||= analyzedResult.linkLimitReached;
      pages.push(analyzed);
      pageByUrl.set(analyzed.url, analyzed);
      if (analyzed.analysisTruncated) {
        diagnostics.push({
          id: 'http/analysis-limit',
          severity: 'error',
          message: 'Page analysis reached a structural or text safety limit; findings may be incomplete.',
          location: analyzed.url,
        });
      }

      for (const rawLink of analyzed.linkDetails) {
        const resolved = resolveWebLink(rawLink.href, result.finalUrl);
        if (!resolved) continue;
        const internal = sameCrawlSite(new URL(targetOrigin), resolved);
        recordLink({ from: result.finalUrl, to: resolved.href, internal });
        if (!isCrawlable(resolved.href, targetOrigin, options.includeExternal)) continue;
        if (entry.depth >= options.maxDepth) {
          if (!scheduled.has(resolved.href)) limitReached = true;
          continue;
        }
        enqueue(resolved.href, entry.depth + 1);
      }
    }
  }

  if (queue.length > 0) limitReached = true;
  if (linkLimitReached) {
    diagnostics.push({
      id: 'http/link-limit',
      severity: 'error',
      message: `Aggregate link safety limit ${MAX_ANALYZED_LINKS} reached; findings may be incomplete.`,
      location: validatedStart.href,
    });
  }
  if (auditSignal.aborted) {
    const externallyAborted = runOptions.signal?.aborted === true;
    diagnostics.push({
      id: externallyAborted ? 'http/audit-aborted' : 'http/audit-timeout',
      severity: 'error',
      message: externallyAborted
        ? 'HTTP inventory was cancelled'
        : `HTTP inventory exceeded the ${options.totalTimeoutMs}ms audit deadline`,
      location: validatedStart.href,
    });
  }
  if (limitReached) {
    diagnostics.push({
      id: 'http/crawl-limit',
      severity: 'warning',
      message: `HTTP inventory stopped at the configured ${options.maxPages}-page or ${options.maxDepth}-depth crawl boundary`,
      location: validatedStart.href,
    });
  }

  pages.sort((left, right) => (left.url ?? left.id).localeCompare(right.url ?? right.id));
  const normalizedLinks = deduplicateLinks(links).map((link) => {
    const status = statusByUrl.get(link.to) ?? pageByUrl.get(link.to)?.status;
    return status === undefined ? link : { ...link, status };
  });
  diagnostics.sort((left, right) => diagnosticKey(left).localeCompare(diagnosticKey(right)));
  responses.sort((left, right) => (
    left.requestedUrl.localeCompare(right.requestedUrl) || left.finalUrl.localeCompare(right.finalUrl)
  ));

  const inventory: HttpAuditInventory = {
    target: { mode: 'http', value: validatedStart.href },
    pages,
    resources,
    links: normalizedLinks,
    responses,
    diagnostics,
    stats: {
      filesRead: 0,
      requests: client.stats.networkRequests,
      networkRequests: client.stats.networkRequests,
      coalescedRequests: client.stats.coalescedRequests,
      retries: client.stats.retries,
      bytesRead: client.stats.bytesRead,
      durationMs: elapsed(started),
    },
    limitReached,
  };
  return inventory;

  function enqueue(rawUrl: string, depth: number): void {
    if (depth > options.maxDepth) {
      limitReached = true;
      return;
    }
    const normalized = normalizeCrawlUrl(rawUrl);
    if (!normalized || scheduled.has(normalized)) return;
    if (scheduled.size >= options.maxPages) {
      limitReached = true;
      return;
    }
    scheduled.set(normalized, depth);
    queue.push({ url: normalized, depth });
  }

  function recordLink(link: LinkRecord): void {
    if (links.length >= MAX_INVENTORY_LINKS) {
      linkLimitReached = true;
      return;
    }
    links.push(link);
  }

  function scheduleSitemap(rawUrl: string, depth: number, result?: HttpFetchResult): void {
    const normalized = normalizeCrawlUrl(rawUrl);
    if (!normalized || scheduledSitemaps.has(normalized)) return;
    if (!isCrawlable(normalized, targetOrigin, options.includeExternal)) return;
    if (scheduledSitemaps.size >= 16) {
      limitReached = true;
      return;
    }
    scheduledSitemaps.add(normalized);
    sitemapQueue.push({ url: normalized, depth, ...(result === undefined ? {} : { result }) });
  }
  } finally {
    await client.close();
  }
}

async function fetchRootResources(
  client: HttpClient,
  origin: string,
  signal: AbortSignal,
): Promise<{ key: string; result: HttpFetchResult }[]> {
  const primaryPromises = ROOT_RESOURCES.map((probe) => {
    const pathname = probe.pathnames[0];
    if (!pathname) throw new Error(`Root resource probe ${probe.key} requires a pathname`);
    return client.fetch(new URL(pathname, origin), { signal });
  });
  const primaries = await Promise.all(primaryPromises);

  const pendingAlternatives: Promise<{ probeIndex: number; result: HttpFetchResult }>[] = [];
  for (let probeIndex = 0; probeIndex < ROOT_RESOURCES.length; probeIndex += 1) {
    const probe = ROOT_RESOURCES[probeIndex];
    const primary = primaries[probeIndex];
    if (!probe || !primary || primary.ok) continue;
    for (const pathname of probe.pathnames.slice(1)) {
      pendingAlternatives.push(client.fetch(new URL(pathname, origin), { signal })
        .then((result) => ({ probeIndex, result })));
    }
  }
  const resolvedAlternatives = await Promise.all(pendingAlternatives);
  const alternatives = new Map<number, HttpFetchResult[]>();
  for (const entry of resolvedAlternatives) {
    const values = alternatives.get(entry.probeIndex) ?? [];
    values.push(entry.result);
    alternatives.set(entry.probeIndex, values);
  }

  return ROOT_RESOURCES.map((probe, probeIndex) => {
    const primary = primaries[probeIndex];
    if (!primary) throw new Error(`Root resource probe ${probe.key} did not return a result`);
    return {
      key: probe.key,
      result: selectResourceResult(primary, alternatives.get(probeIndex) ?? []),
    };
  });
}

function selectResourceResult(primary: HttpFetchResult, alternatives: HttpFetchResult[]): HttpFetchResult {
  if (primary.ok) return primary;
  const successful = alternatives.find((result) => result.ok);
  if (successful) return successful;
  return [primary, ...alternatives].find((result) => (
    result.error !== undefined
    || result.status === null
    || result.status >= 500
    || result.truncated
  )) ?? primary;
}

function normalizeInventoryOptions(input: HttpInventoryConfig): NormalizedHttpInventoryOptions {
  let normalized: NormalizedHttpInventoryOptions;
  if ('limits' in input) {
    normalized = {
      allowPrivateHosts: input.network.allowPrivateHosts,
      includeExternal: input.network.includeExternal,
      userAgent: input.network.userAgent,
      concurrency: input.limits.concurrency,
      perHostConcurrency: input.limits.perHostConcurrency,
      requestTimeoutMs: input.limits.requestTimeoutMs,
      maxRedirects: input.limits.maxRedirects,
      maxResponseBytes: input.limits.maxResponseBytes,
      maxTotalResponseBytes: input.limits.maxTotalResponseBytes,
      retries: input.limits.retries,
      allowCrossOriginRedirects: input.network.includeExternal,
      retryBaseDelayMs: 100,
      maxRetryDelayMs: 2_000,
      maxPages: input.limits.maxPages,
      maxDepth: input.limits.maxDepth,
      totalTimeoutMs: input.limits.auditTimeoutMs,
    };
  } else {
    normalized = {
      ...input,
      includeExternal: input.includeExternal ?? false,
      retryBaseDelayMs: input.retryBaseDelayMs ?? 100,
      maxRetryDelayMs: input.maxRetryDelayMs ?? 2_000,
    };
  }
  requireBoundedInteger(normalized.maxPages, 'maxPages', 1, 10_000);
  requireBoundedInteger(normalized.maxDepth, 'maxDepth', 0, 20);
  requireBoundedInteger(normalized.totalTimeoutMs, 'totalTimeoutMs', 1, 900_000);
  if (typeof normalized.includeExternal !== 'boolean') throw new TypeError('includeExternal must be a boolean');
  if (typeof normalized.allowPrivateHosts !== 'boolean') throw new TypeError('allowPrivateHosts must be a boolean');
  return normalized;
}

function requireBoundedInteger(value: number, name: string, minimum: number, maximum: number): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
}

function analyzeHttpPage(
  result: HttpFetchResult,
  depth: number,
  maximumLinks: number,
  maximumHtmlTags: number,
  maximumTextCharacters: number,
  maximumStructuredDataCharacters: number,
  maximumSourceCharacters: number,
  maximumLinkCharacters: number,
): { page: AnalyzedPage; linkLimitReached: boolean } | null {
  const kind = pageKind(result.headers['content-type'], result.finalUrl);
  if (!kind) return null;
  const page = analyzePage(result.finalUrl, result.body, {
    kind,
    source: 'http',
    url: result.finalUrl,
    mediaType: result.headers['content-type'] ?? (kind === 'html' ? 'text/html' : 'text/markdown'),
    maxHtmlTags: maximumHtmlTags,
    maxTextCharacters: maximumTextCharacters,
    maxStructuredDataCharacters: maximumStructuredDataCharacters,
    maxSourceCharacters: maximumSourceCharacters,
    maxLinkCharacters: maximumLinkCharacters,
  });
  if (!page) return null;

  const linkLimitReached = page.linkDetails.length > maximumLinks;
  const linkDetails = linkLimitReached ? page.linkDetails.slice(0, maximumLinks) : page.linkDetails;
  const resolvedLinks = linkDetails
    .map((link) => resolveWebLink(link.href, result.finalUrl)?.href)
    .filter((link): link is string => Boolean(link));
  return {
    linkLimitReached,
    page: {
      ...page,
      linkDetails,
      links: [...new Set(resolvedLinks)].sort(),
      analysisTruncated: page.analysisTruncated || linkLimitReached,
      ...(page.canonical
        ? { canonical: resolveWebLink(page.canonical, result.finalUrl)?.href ?? page.canonical }
        : {}),
      ...(result.status === null ? {} : { status: result.status }),
      depth,
    },
  };
}

function toResource(key: string, result: HttpFetchResult): ResourceRecord {
  return {
    key,
    mediaType: result.headers['content-type'] ?? 'application/octet-stream',
    content: result.body,
    bytes: result.bytes,
    url: result.finalUrl,
    ...(result.status === null ? {} : { status: result.status }),
    headers: { ...result.headers },
    durationMs: result.durationMs,
    truncated: result.truncated,
  };
}

function resourceKeyForUrl(value: string): string | null {
  try {
    return RESOURCE_PATHS.get(new URL(value).pathname.toLowerCase()) ?? null;
  } catch {
    return null;
  }
}

function resourceAvailable(value: ResourceRecord): boolean {
  return value.status === undefined || (value.status >= 200 && value.status < 300 && value.truncated !== true);
}

function addFetchDiagnostic(
  diagnostics: InventoryDiagnostic[],
  result: HttpFetchResult,
  location: string,
): void {
  if (result.error) {
    diagnostics.push({
      id: `http/${result.error.code}`,
      severity: 'error',
      message: result.error.message,
      location,
    });
    return;
  }
  if (result.status !== null && result.status >= 500) {
    diagnostics.push({
      id: 'http/status',
      severity: 'error',
      message: `HTTP ${result.status} returned for ${location}`,
      location,
    });
  }
}

function extractSitemapDocument(
  xml: string,
  baseUrl: string,
): { ok: true; pageUrls: string[]; sitemapUrls: string[] } | { ok: false; error: string } {
  const document = parseSitemapDocument(xml);
  if (!document.ok) return document;
  const urls: string[] = [];
  for (const value of document.locations) {
    const resolved = resolveWebLink(value, baseUrl);
    if (resolved) urls.push(resolved.href);
  }
  const unique = [...new Set(urls)].sort();
  return document.kind === 'sitemapindex'
    ? { ok: true, pageUrls: [], sitemapUrls: unique }
    : { ok: true, pageUrls: unique, sitemapUrls: [] };
}

function extractRobotsSitemaps(content: string, baseUrl: string): { urls: string[]; truncated: boolean } {
  const urls = new Set<string>();
  const scanEnd = Math.min(content.length, MAX_ROBOTS_DISCOVERY_CHARACTERS);
  let truncated = content.length > scanEnd;
  let lineStart = 0;
  while (lineStart < scanEnd) {
    let lineEnd = lineStart;
    while (lineEnd < scanEnd && content[lineEnd] !== '\n') lineEnd += 1;
    const rawLineLength = lineEnd - lineStart;
    if (rawLineLength > MAX_ROBOTS_DISCOVERY_LINE_CHARACTERS) {
      truncated = true;
      lineStart = lineEnd + 1;
      continue;
    }
    const line = content.slice(lineStart, lineEnd).replace(/\r$/u, '');
    const separator = line.indexOf(':');
    if (separator >= 0 && line.slice(0, separator).trim().toLowerCase() === 'sitemap') {
      const resolved = resolveWebLink(line.slice(separator + 1).trim(), baseUrl);
      if (resolved && !urls.has(resolved.href)) {
        if (urls.size >= 16) {
          truncated = true;
          break;
        }
        urls.add(resolved.href);
      }
    }
    lineStart = lineEnd + 1;
  }
  return { urls: [...urls].sort(), truncated };
}

function extractMarkdownUrls(markdown: string, baseUrl: string): string[] {
  const urls: string[] = [];
  for (const link of extractMarkdownLinks(markdown)) {
    const resolved = resolveWebLink(link.href, baseUrl);
    if (resolved) urls.push(resolved.href);
  }
  return [...new Set(urls)].sort();
}

function resolveWebLink(raw: string, base: string): URL | null {
  const value = raw.trim();
  if (!value || value.startsWith('#')) return null;
  try {
    const url = new URL(value, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

function normalizeCrawlUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function isCrawlable(url: string, targetOrigin: string, includeExternal: boolean): boolean {
  try {
    const parsed = new URL(url);
    return sameCrawlSite(new URL(targetOrigin), parsed) || includeExternal;
  } catch {
    return false;
  }
}

function sameCrawlSite(source: URL, destination: URL): boolean {
  if (source.origin === destination.origin) return true;
  return source.protocol === 'http:'
    && destination.protocol === 'https:'
    && source.hostname === destination.hostname
    && source.port === destination.port;
}

function pageKind(contentType: string | undefined, url: string): PageKind | null {
  const type = (contentType ?? '').split(';', 1)[0]?.trim().toLowerCase();
  if (type === 'text/html' || type === 'application/xhtml+xml') return 'html';
  if (type === 'text/markdown' || type === 'text/x-markdown') return 'markdown';
  if (!type || type === 'application/octet-stream') {
    const pathname = new URL(url).pathname;
    if (/\.html?$/iu.test(pathname) || pathname.endsWith('/')) return 'html';
    if (/\.mdx?$/iu.test(pathname)) return 'markdown';
  }
  return null;
}

function deduplicateLinks(links: LinkRecord[]): LinkRecord[] {
  const unique = new Map<string, Map<string, LinkRecord>>();
  for (const link of links) {
    let byTarget = unique.get(link.from);
    if (!byTarget) {
      byTarget = new Map<string, LinkRecord>();
      unique.set(link.from, byTarget);
    }
    byTarget.set(link.to, link);
  }
  return [...unique.values()].flatMap((byTarget) => [...byTarget.values()]).sort((left, right) => {
    const from = left.from.localeCompare(right.from);
    return from === 0 ? left.to.localeCompare(right.to) : from;
  });
}

function compareQueueEntries(left: QueueEntry, right: QueueEntry): number {
  return left.depth - right.depth || left.url.localeCompare(right.url);
}

function diagnosticKey(diagnostic: InventoryDiagnostic): string {
  return `${diagnostic.id}\u0000${diagnostic.location ?? ''}\u0000${diagnostic.message}`;
}

function elapsed(started: number): number {
  return Math.max(0, Math.round((performance.now() - started) * 100) / 100);
}

export type { HttpClient, HttpClientOptions };
