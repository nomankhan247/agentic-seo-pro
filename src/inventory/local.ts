import { Buffer } from 'node:buffer';
import { constants, type Dirent } from 'node:fs';
import { open, opendir, realpath, stat } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';

import { Minimatch } from 'minimatch';

import { analyzePage, isPagePath, type AnalyzedPage } from './analyze.js';
import type {
  AuditInventory,
  InventoryDiagnostic,
  InventoryStats,
  LinkRecord,
  ResourceRecord,
} from '../types.js';

export interface LocalInventoryLimits {
  maxEntries?: number;
  maxFiles?: number;
  maxPages?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxDiscoveryCharacters?: number;
}

export interface LocalInventoryConfig {
  ignore?: string[];
  limits?: LocalInventoryLimits;
  signal?: AbortSignal;
}

export interface InventoryFile {
  path: string;
  bytes: number;
  kind: 'page' | 'resource';
}

export interface InventoryIssue {
  code: 'analysis-limit' | 'discovery-limit' | 'entry-limit' | 'file-limit' | 'page-limit' | 'file-too-large' | 'total-byte-limit' | 'read-error';
  path: string | null;
  message: string;
}

export interface LocalInventoryStats extends InventoryStats {
  filesRead: number;
  requests: number;
  bytesRead: number;
  durationMs: number;
  filesDiscovered: number;
  pages: number;
  skippedFiles: number;
  symlinksSkipped: number;
}

export interface LocalInventory extends AuditInventory {
  mode: 'local';
  root: string;
  pages: AnalyzedPage[];
  files: InventoryFile[];
  issues: InventoryIssue[];
  stats: LocalInventoryStats;
}

interface CandidateFile {
  absolutePath: string;
  path: string;
  page: boolean;
  resourceKey: string | null;
}

interface ResolvedLimits {
  maxEntries: number;
  maxFiles: number;
  maxPages: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxDiscoveryCharacters: number;
}

const DEFAULT_LIMITS: ResolvedLimits = {
  maxEntries: 100_000,
  maxFiles: 10_000,
  maxPages: 1_000,
  maxFileBytes: 2 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
  maxDiscoveryCharacters: 8_000_000,
};

const MAX_ANALYZED_LINKS = 25_000;
const MAX_ANALYZED_HTML_TAGS = 25_000;
const MAX_ANALYZED_TEXT_CHARACTERS = 5_000_000;
const MAX_ANALYZED_STRUCTURED_DATA_CHARACTERS = 1_000_000;
const MAX_ANALYZED_SOURCE_CHARACTERS = 5_000_000;
const MAX_ANALYZED_LINK_CHARACTERS = 2_000_000;
const MAX_INVENTORY_ISSUES = 5_000;

const DEFAULT_IGNORES = [
  '.git',
  '.git/**',
  '**/.git/**',
  'node_modules',
  'node_modules/**',
  '**/node_modules/**',
  'coverage',
  'coverage/**',
  '**/coverage/**',
  '.agentic-seo-cache',
  '.agentic-seo-cache/**',
  '**/.agentic-seo-cache/**',
];

const RESOURCE_KEYS = new Map<string, string>([
  ['agents.md', 'agents'],
  ['claude.md', 'claude'],
  ['robots.txt', 'robots'],
  ['sitemap.xml', 'sitemap'],
  ['llms.txt', 'llms'],
  ['skill.md', 'skill'],
  ['agent-permissions.json', 'permissions'],
  ['openapi.json', 'openapi'],
  ['openapi.yaml', 'openapi'],
  ['openapi.yml', 'openapi'],
  ['swagger.json', 'openapi'],
  ['swagger.yaml', 'openapi'],
  ['swagger.yml', 'openapi'],
]);

function positiveInteger(value: number | undefined, fallback: number, name: string, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new TypeError(`${name} must be a positive safe integer no greater than ${maximum}`);
  }
  return value;
}

function resolveLimits(config: LocalInventoryConfig): ResolvedLimits {
  return {
    maxEntries: positiveInteger(config.limits?.maxEntries, DEFAULT_LIMITS.maxEntries, 'maxEntries', 250_000),
    maxFiles: positiveInteger(config.limits?.maxFiles, DEFAULT_LIMITS.maxFiles, 'maxFiles', 100_000),
    maxPages: positiveInteger(config.limits?.maxPages, DEFAULT_LIMITS.maxPages, 'maxPages', 10_000),
    maxFileBytes: positiveInteger(config.limits?.maxFileBytes, DEFAULT_LIMITS.maxFileBytes, 'maxFileBytes', 5_000_000),
    maxTotalBytes: positiveInteger(config.limits?.maxTotalBytes, DEFAULT_LIMITS.maxTotalBytes, 'maxTotalBytes', 256_000_000),
    maxDiscoveryCharacters: positiveInteger(
      config.limits?.maxDiscoveryCharacters,
      DEFAULT_LIMITS.maxDiscoveryCharacters,
      'maxDiscoveryCharacters',
      32_000_000,
    ),
  };
}

function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/');
}

function compileIgnorePatterns(patterns: string[]): Minimatch[] {
  if (patterns.length > 256 + DEFAULT_IGNORES.length) {
    throw new TypeError('ignore must contain no more than 256 custom patterns');
  }
  return patterns.map((pattern) => {
    if (!pattern || pattern.length > 512 || pattern.includes('\0')) {
      throw new TypeError('ignore patterns must contain 1 to 512 safe characters');
    }
    return new Minimatch(pattern, {
      dot: true,
      nobrace: true,
      noext: true,
      nocomment: true,
      nonegate: true,
    });
  });
}

function ignored(path: string, directory: boolean, patterns: Minimatch[]): boolean {
  const candidates = directory ? [path, `${path}/`] : [path];
  return patterns.some((pattern) =>
    candidates.some((candidate) => pattern.match(candidate)),
  );
}

function rootResourceKey(relativePath: string): string | null {
  if (relativePath.includes('/')) return null;
  return RESOURCE_KEYS.get(basename(relativePath).toLowerCase()) ?? null;
}

function isEligible(relativePath: string): { page: boolean; resourceKey: string | null } | null {
  const resourceKey = rootResourceKey(relativePath);
  const page = isPagePath(relativePath) && resourceKey === null;
  return page || resourceKey ? { page, resourceKey } : null;
}

async function validateRoot(root: string): Promise<string> {
  try {
    const canonical = await realpath(resolve(root));
    const details = await stat(canonical);
    if (!details.isDirectory()) throw new Error('not a directory');
    return canonical;
  } catch {
    throw new Error(`Local audit target must be a readable directory: ${root}`);
  }
}

interface DiscoveryResult {
  candidates: CandidateFile[];
  directoryPaths: Set<string>;
  eligibleCount: number;
  entryLimitReached: boolean;
  characterLimitReached: boolean;
  regularPaths: Set<string>;
}

async function discover(
  root: string,
  patterns: Minimatch[],
  limits: ResolvedLimits,
  statsValue: LocalInventoryStats,
  signal?: AbortSignal,
): Promise<DiscoveryResult> {
  const candidates: CandidateFile[] = [];
  const regularPaths = new Set<string>();
  const directoryPaths = new Set<string>(['']);
  let entriesVisited = 0;
  let eligibleCount = 0;
  let entryLimitReached = false;
  let characterLimitReached = false;
  let discoveryCharacters = root.length;

  function reserveCharacters(characters: number): boolean {
    if (discoveryCharacters + characters > limits.maxDiscoveryCharacters) {
      characterLimitReached = true;
      return false;
    }
    discoveryCharacters += characters;
    return true;
  }

  async function walk(directory: string, relativeDirectory: string): Promise<void> {
    signal?.throwIfAborted();
    const handle = await opendir(directory);
    const entries: Dirent[] = [];
    try {
      for await (const entry of handle) {
        signal?.throwIfAborted();
        if (entriesVisited >= limits.maxEntries) {
          entryLimitReached = true;
          break;
        }
        entriesVisited += 1;
        if (!reserveCharacters(entry.name.length)) {
          entries.length = 0;
          break;
        }
        entries.push(entry);
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, 'en'));

    for (const entry of entries) {
      signal?.throwIfAborted();
      if (characterLimitReached) break;
      const relativePath = toPosix(relativeDirectory ? join(relativeDirectory, entry.name) : entry.name);
      const absolutePath = join(directory, entry.name);

      if (entry.isSymbolicLink()) {
        statsValue.symlinksSkipped += 1;
        continue;
      }
      if (entry.isDirectory()) {
        if (!reserveCharacters(relativePath.length)) break;
        directoryPaths.add(relativePath);
        if (!entryLimitReached && !characterLimitReached && !ignored(relativePath, true, patterns)) {
          const canonicalDirectory = await realpath(absolutePath);
          if (isInsideRoot(root, canonicalDirectory)) await walk(canonicalDirectory, relativePath);
        }
        continue;
      }
      if (!entry.isFile() || ignored(relativePath, false, patterns)) continue;
      if (!reserveCharacters(relativePath.length)) break;
      regularPaths.add(relativePath);

      const eligibility = isEligible(relativePath);
      if (eligibility) {
        eligibleCount += 1;
        if (candidates.length < limits.maxFiles) {
          if (!reserveCharacters(relativePath.length + absolutePath.length)) break;
          candidates.push({ absolutePath, path: relativePath, ...eligibility });
        }
      }
    }
  }

  await walk(root, '');
  candidates.sort((left, right) => left.path.localeCompare(right.path, 'en'));
  return {
    candidates,
    directoryPaths,
    eligibleCount,
    entryLimitReached,
    characterLimitReached,
    regularPaths,
  };
}

function isInsideRoot(root: string, candidate: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate === root || candidate.startsWith(prefix);
}

function issue(
  code: InventoryIssue['code'],
  path: string | null,
  message: string,
): InventoryIssue {
  return { code, path, message };
}

async function readBoundedFile(
  root: string,
  path: string,
  maximumBytes: number,
  signal?: AbortSignal,
): Promise<{ content: string; bytes: number; tooLarge: boolean }> {
  signal?.throwIfAborted();
  const canonicalPath = await realpath(path);
  if (!isInsideRoot(root, canonicalPath)) throw new Error('resolved path escapes the audit root');
  const handle = await open(
    canonicalPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const details = await handle.stat();
    if (!details.isFile()) throw new Error('path is not a regular file');
    if (details.size > maximumBytes) return { content: '', bytes: 0, tooLarge: true };

    const decoder = new TextDecoder();
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maximumBytes + 1));
    let content = '';
    let bytes = 0;
    while (bytes <= maximumBytes) {
      signal?.throwIfAborted();
      const readLength = Math.min(buffer.length, maximumBytes - bytes + 1);
      const read = await handle.read(buffer, 0, readLength, null);
      if (read.bytesRead === 0) break;
      bytes += read.bytesRead;
      if (bytes > maximumBytes) return { content: '', bytes: 0, tooLarge: true };
      content += decoder.decode(buffer.subarray(0, read.bytesRead), { stream: true });
    }
    content += decoder.decode();
    return { content, bytes, tooLarge: false };
  } finally {
    await handle.close();
  }
}

function localLinkRecord(
  from: string,
  rawTarget: string,
  regularPaths: ReadonlySet<string>,
  directoryPaths: ReadonlySet<string>,
  ignorePatterns: Minimatch[],
  completeDiscovery: boolean,
): LinkRecord {
  try {
    const base = new URL(`/${from.replace(/^\/+/, '')}`, 'https://agentic-seo.local/');
    const resolved = new URL(rawTarget, base);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return { from, to: rawTarget, internal: false };
    }
    if (resolved.origin !== base.origin) return { from, to: rawTarget, internal: false };

    const path = decodeURIComponent(resolved.pathname).replace(/^\/+/, '');
    if (targetIsIgnored(path, ignorePatterns)) return { from, to: rawTarget, internal: true };
    const candidates = new Set<string>([path]);
    const directory = path.replace(/\/+$/, '');
    if (path === '' || path.endsWith('/') || directoryPaths.has(directory)) {
      candidates.add(directory ? `${directory}/index.html` : 'index.html');
      candidates.add(directory ? `${directory}/index.md` : 'index.md');
    }
    if (path !== '' && !/\.[^/]+$/u.test(path)) {
      candidates.add(`${path}.html`);
      candidates.add(`${path}.md`);
      candidates.add(`${path}/index.html`);
      candidates.add(`${path}/index.md`);
    }
    const exists = [...candidates].some((candidate) => regularPaths.has(candidate));
    return {
      from,
      to: rawTarget,
      internal: true,
      ...(exists ? { status: 200 } : completeDiscovery ? { status: 404 } : {}),
    };
  } catch {
    return { from, to: rawTarget, internal: true, ...(completeDiscovery ? { status: 404 } : {}) };
  }
}

function targetIsIgnored(path: string, patterns: Minimatch[]): boolean {
  if (ignored(path, false, patterns)) return true;
  const segments = path.split('/');
  for (let index = 1; index < segments.length; index += 1) {
    if (ignored(segments.slice(0, index).join('/'), true, patterns)) return true;
  }
  return false;
}

export async function buildLocalInventory(
  root: string,
  config: LocalInventoryConfig = {},
): Promise<LocalInventory> {
  const startedAt = performance.now();
  const canonicalRoot = await validateRoot(root);
  const limits = resolveLimits(config);
  const patterns = compileIgnorePatterns([...DEFAULT_IGNORES, ...(config.ignore ?? [])]);
  const statsValue: LocalInventoryStats = {
    filesDiscovered: 0,
    filesRead: 0,
    requests: 0,
    pages: 0,
    bytesRead: 0,
    skippedFiles: 0,
    symlinksSkipped: 0,
    durationMs: 0,
  };
  const pages: AnalyzedPage[] = [];
  const resources = new Map<string, ResourceRecord>();
  const files: InventoryFile[] = [];
  const issues: InventoryIssue[] = [];
  let omittedIssues = 0;
  const recordIssue = (value: InventoryIssue): void => {
    if (issues.length < MAX_INVENTORY_ISSUES - 1) issues.push(value);
    else omittedIssues += 1;
  };
  let retainedAnalyzedLinks = 0;
  let retainedHtmlTags = 0;
  let retainedTextCharacters = 0;
  let retainedStructuredDataCharacters = 0;
  let analyzedSourceCharacters = 0;
  let analyzedLinkCharacters = 0;
  const discovery = await discover(canonicalRoot, patterns, limits, statsValue, config.signal);
  statsValue.filesDiscovered = discovery.eligibleCount;

  const selected = discovery.candidates;
  if (discovery.entryLimitReached) {
    recordIssue(issue(
      'entry-limit',
      null,
      `Directory entry limit ${limits.maxEntries} reached; unvisited paths were not audited.`,
    ));
  }
  if (discovery.characterLimitReached) {
    recordIssue(issue(
      'discovery-limit',
      null,
      `Discovery path data exceeded the ${limits.maxDiscoveryCharacters}-character safety limit; unvisited paths were not audited.`,
    ));
  }
  if (selected.length < discovery.eligibleCount && !discovery.characterLimitReached) {
    statsValue.skippedFiles += discovery.eligibleCount - selected.length;
    recordIssue(issue(
      'file-limit',
      null,
      `File limit ${limits.maxFiles} reached; ${discovery.eligibleCount - selected.length} eligible files were skipped.`,
    ));
  }

  let pageLimitReported = false;
  let totalLimitReported = false;

  for (const candidate of selected) {
    config.signal?.throwIfAborted();
    try {
      if (candidate.page && pages.length >= limits.maxPages) {
        statsValue.skippedFiles += 1;
        if (!pageLimitReported) {
          recordIssue(issue(
            'page-limit',
            candidate.path,
            `Page limit ${limits.maxPages} reached; additional pages were not analyzed.`,
          ));
          pageLimitReported = true;
        }
        continue;
      }

      const remainingTotalBytes = limits.maxTotalBytes - statsValue.bytesRead;
      if (remainingTotalBytes <= 0) {
        statsValue.skippedFiles += 1;
        if (!totalLimitReported) {
          recordIssue(issue(
            'total-byte-limit',
            candidate.path,
            `Total byte limit ${limits.maxTotalBytes} reached; remaining eligible files were skipped.`,
          ));
          totalLimitReported = true;
        }
        continue;
      }

      const read = await readBoundedFile(
        canonicalRoot,
        candidate.absolutePath,
        Math.min(limits.maxFileBytes, remainingTotalBytes),
        config.signal,
      );
      if (read.tooLarge) {
        statsValue.skippedFiles += 1;
        if (remainingTotalBytes < limits.maxFileBytes) {
          if (!totalLimitReported) {
            recordIssue(issue(
              'total-byte-limit',
              candidate.path,
              `Total byte limit ${limits.maxTotalBytes} reached; remaining eligible files were skipped.`,
            ));
            totalLimitReported = true;
          }
        } else {
          recordIssue(issue(
            'file-too-large',
            candidate.path,
            `File exceeds the per-file limit of ${limits.maxFileBytes} bytes.`,
          ));
        }
        continue;
      }
      const { content, bytes } = read;
      statsValue.filesRead += 1;
      statsValue.bytesRead += bytes;
      files.push({
        path: candidate.path,
        bytes,
        kind: candidate.page ? 'page' : 'resource',
      });

      if (candidate.resourceKey && !resources.has(candidate.resourceKey)) {
        resources.set(candidate.resourceKey, {
          key: candidate.resourceKey,
          mediaType: candidate.path.endsWith('.json')
            ? 'application/json'
            : candidate.path.endsWith('.xml')
              ? 'application/xml'
              : candidate.path.endsWith('.md')
                ? 'text/markdown'
                : 'text/plain',
          path: candidate.path,
          bytes,
          content,
        });
      }

      if (candidate.page) {
        const analyzed = analyzePage(candidate.path, content, {
          source: 'local',
          path: candidate.path,
          maxHtmlTags: Math.max(0, MAX_ANALYZED_HTML_TAGS - retainedHtmlTags),
          maxTextCharacters: Math.max(0, MAX_ANALYZED_TEXT_CHARACTERS - retainedTextCharacters),
          maxStructuredDataCharacters: Math.max(
            0,
            MAX_ANALYZED_STRUCTURED_DATA_CHARACTERS - retainedStructuredDataCharacters,
          ),
          maxSourceCharacters: Math.max(0, MAX_ANALYZED_SOURCE_CHARACTERS - analyzedSourceCharacters),
          maxLinkCharacters: Math.max(0, MAX_ANALYZED_LINK_CHARACTERS - analyzedLinkCharacters),
        });
        if (analyzed) {
          retainedHtmlTags += analyzed.htmlTagsAnalyzed;
          retainedTextCharacters += analyzed.textCharactersAnalyzed;
          retainedStructuredDataCharacters += analyzed.structuredDataCharactersAnalyzed;
          analyzedSourceCharacters += analyzed.sourceCharactersAnalyzed;
          analyzedLinkCharacters += analyzed.linkCharactersAnalyzed;
          const remainingLinks = Math.max(0, MAX_ANALYZED_LINKS - retainedAnalyzedLinks);
          const linkLimitReached = analyzed.linkDetails.length > remainingLinks;
          const linkDetails = linkLimitReached
            ? analyzed.linkDetails.slice(0, remainingLinks)
            : analyzed.linkDetails;
          const page = linkLimitReached
            ? {
                ...analyzed,
                linkDetails,
                links: linkDetails.map((link) => link.href),
                analysisTruncated: true,
              }
            : analyzed;
          retainedAnalyzedLinks += linkDetails.length;
          pages.push(page);
          if (page.analysisTruncated) {
            recordIssue(issue(
              'analysis-limit',
              candidate.path,
              linkLimitReached
                ? `Aggregate analyzed-link limit ${MAX_ANALYZED_LINKS} reached; findings may be incomplete.`
                : 'Page analysis reached a structural or text safety limit; findings may be incomplete.',
            ));
          }
        }
      }
    } catch (error) {
      statsValue.skippedFiles += 1;
      const message = error instanceof Error ? error.message : String(error);
      recordIssue(issue('read-error', candidate.path, `Could not read file: ${message}`));
    }
  }

  if (omittedIssues > 0) {
    issues.push(issue(
      'analysis-limit',
      null,
      `${omittedIssues} additional inventory issue${omittedIssues === 1 ? ' was' : 's were'} omitted by the ${MAX_INVENTORY_ISSUES}-issue safety limit.`,
    ));
  }

  pages.sort((left, right) => left.id.localeCompare(right.id, 'en'));
  files.sort((left, right) => left.path.localeCompare(right.path, 'en'));
  issues.sort((left, right) =>
    (left.path ?? '').localeCompare(right.path ?? '', 'en') || left.code.localeCompare(right.code, 'en'),
  );
  statsValue.pages = pages.length;
  statsValue.durationMs = Math.round((performance.now() - startedAt) * 100) / 100;

  const uniqueLinksBySource = new Map<string, Map<string, LinkRecord>>();
  for (const page of pages) {
    for (const to of page.links) {
      const link = localLinkRecord(
        page.id,
        to,
        discovery.regularPaths,
        discovery.directoryPaths,
        patterns,
        !discovery.entryLimitReached && !discovery.characterLimitReached,
      );
      let byTarget = uniqueLinksBySource.get(link.from);
      if (!byTarget) {
        byTarget = new Map<string, LinkRecord>();
        uniqueLinksBySource.set(link.from, byTarget);
      }
      byTarget.set(link.to, link);
    }
  }
  const links = [...uniqueLinksBySource.values()].flatMap((byTarget) => [...byTarget.values()]);
  links.sort((left, right) =>
    left.from.localeCompare(right.from, 'en') || left.to.localeCompare(right.to, 'en'),
  );
  const diagnostics: InventoryDiagnostic[] = issues.map((inventoryIssue) => ({
    id: `local/${inventoryIssue.code}`,
    severity: inventoryIssue.code === 'read-error'
      || inventoryIssue.code === 'analysis-limit'
      || inventoryIssue.code === 'discovery-limit'
      ? 'error'
      : 'warning',
    message: inventoryIssue.message,
    ...(inventoryIssue.path ? { location: inventoryIssue.path } : {}),
  }));

  return {
    target: { mode: 'local', value: canonicalRoot },
    mode: 'local',
    root: canonicalRoot,
    pages,
    resources,
    links,
    diagnostics,
    files,
    issues,
    stats: statsValue,
  };
}
