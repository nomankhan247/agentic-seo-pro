import { Buffer } from 'node:buffer';
import { load } from 'cheerio';

import {
  contentHash,
  countTokens,
  extractMarkdownHeadings,
  extractMarkdownLinks,
  MAX_MARKDOWN_HEADINGS,
  MAX_MARKDOWN_LINKS,
  normalizeWhitespace,
  parseFrontmatter,
  stripMarkdown,
} from '../utils/text.js';
import type { PageRecord, TargetMode } from '../types.js';

export type PageKind = 'html' | 'markdown';

export interface PageHeading {
  level: number;
  text: string;
}

export interface PageLink {
  href: string;
  text: string;
  rel: string[];
  type: string | null;
}

export interface AnalyzedPage extends PageRecord {
  kind: PageKind;
  usefulText: string;
  fullText: string;
  headings: PageHeading[];
  structuredData: unknown[];
  tokens: number;
  usefulContentRatio: number;
  contentHash: string;
  hasMain: boolean;
  linkDetails: PageLink[];
  jsonLdErrors: number;
  analysisTruncated: boolean;
  htmlTagsAnalyzed: number;
  textCharactersAnalyzed: number;
  structuredDataCharactersAnalyzed: number;
  sourceCharactersAnalyzed: number;
  linkCharactersAnalyzed: number;
}

export interface AnalyzePageOptions {
  kind?: PageKind;
  source?: TargetMode;
  path?: string;
  url?: string;
  mediaType?: string;
  maxHtmlTags?: number;
  maxTextCharacters?: number;
  maxStructuredDataCharacters?: number;
  maxSourceCharacters?: number;
  maxLinkCharacters?: number;
}

export function isPagePath(path: string): boolean {
  return /\.(?:html?|mdx?)$/iu.test(path);
}

function inferPageKind(id: string): PageKind | null {
  if (/\.html?$/iu.test(id)) return 'html';
  if (/\.mdx?$/iu.test(id)) return 'markdown';
  return null;
}

function ratio(useful: string, full: string): number {
  if (full.length === 0) return useful.length === 0 ? 0 : 1;
  return Math.min(1, useful.length / full.length);
}

const MAX_ANALYSIS_BYTES = 1_000_000;
const MAX_HTML_TAGS = 1_000;
const MAX_HTML_TAG_CHARACTERS = 65_536;
const MAX_DOM_NODES = 5_000;
const MAX_TEXT_CHARACTERS = 250_000;
const MAX_LINKS = 1_000;
const MAX_HEADINGS = 512;
const MAX_JSON_LD_DOCUMENTS = 64;
const MAX_JSON_LD_CHARACTERS = 256_000;
const MAX_LINK_CHARACTERS = 1_000_000;

interface DomNode {
  type?: string;
  name?: string;
  tagName?: string;
  data?: string;
  attribs?: Record<string, string>;
  children?: DomNode[];
}

const NON_CONTENT_ELEMENTS = new Set(['script', 'style', 'template', 'noscript', 'svg']);
const NON_USEFUL_ELEMENTS = new Set([
  ...NON_CONTENT_ELEMENTS,
  'nav',
  'header',
  'footer',
  'aside',
  'form',
]);

function elementName(node: DomNode): string {
  return (node.name ?? node.tagName ?? '').toLowerCase();
}

function attribute(node: DomNode, name: string): string | undefined {
  const direct = node.attribs?.[name];
  if (direct !== undefined) return direct;
  const entry = Object.entries(node.attribs ?? {}).find(([key]) => key.toLowerCase() === name);
  return entry?.[1];
}

function boundedTokens(
  value: string,
  separator: (character: string) => boolean,
  maximumTokens: number,
  maximumCharacters = 4_096,
): { values: string[]; truncated: boolean } {
  const values: string[] = [];
  const scanLength = Math.min(value.length, maximumCharacters);
  let start = 0;
  for (let index = 0; index <= scanLength; index += 1) {
    if (index < scanLength && !separator(value[index] ?? '')) continue;
    const token = value.slice(start, index).trim().toLowerCase();
    if (token) {
      if (values.length >= maximumTokens) return { values, truncated: true };
      values.push(token);
    }
    start = index + 1;
  }
  return { values, truncated: value.length > maximumCharacters };
}

function boundedText(
  root: DomNode | undefined,
  skipped: ReadonlySet<string>,
  maximumCharacters = MAX_TEXT_CHARACTERS,
): { text: string; truncated: boolean } {
  if (!root) return { text: '', truncated: false };
  const stack = [root];
  const chunks: string[] = [];
  let characters = 0;
  let visited = 0;
  let truncated = false;

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    visited += 1;
    if (visited > MAX_DOM_NODES) {
      truncated = true;
      break;
    }
    if (skipped.has(elementName(node))) continue;
    if (node.type === 'text' && node.data) {
      const remaining = maximumCharacters - characters;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const value = node.data.slice(0, remaining);
      chunks.push(value);
      characters += value.length;
      if (value.length < node.data.length) {
        truncated = true;
        break;
      }
    }
    const children = node.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child) stack.push(child);
    }
  }
  return { text: normalizeWhitespace(chunks.join(' ')), truncated };
}

function boundedRawText(
  root: DomNode | undefined,
  maximumCharacters: number,
): { text: string; truncated: boolean } {
  if (!root) return { text: '', truncated: false };
  const stack = [root];
  const chunks: string[] = [];
  let characters = 0;
  let visited = 0;

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    visited += 1;
    if (visited > MAX_DOM_NODES) return { text: chunks.join(''), truncated: true };
    if (node.type === 'text' && node.data) {
      const remaining = maximumCharacters - characters;
      if (remaining <= 0) return { text: chunks.join(''), truncated: true };
      const value = node.data.slice(0, remaining);
      chunks.push(value);
      characters += value.length;
      if (value.length < node.data.length) return { text: chunks.join(''), truncated: true };
    }
    const children = node.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child) stack.push(child);
    }
  }
  return { text: chunks.join(''), truncated: false };
}

function boundedAnalysisSource(
  content: string,
  maximumCharacters = MAX_ANALYSIS_BYTES,
): { source: string; truncated: boolean } {
  if (maximumCharacters <= 0) {
    return { source: '', truncated: content.length > 0 };
  }
  let source = content.slice(0, maximumCharacters);
  let truncated = source.length < content.length;
  if (Buffer.byteLength(source) > MAX_ANALYSIS_BYTES) {
    source = Buffer.from(source).subarray(0, MAX_ANALYSIS_BYTES).toString('utf8');
    truncated = true;
  }
  return { source, truncated };
}

function boundedHtmlSource(
  content: string,
  maximumTags = MAX_HTML_TAGS,
  maximumCharacters = MAX_ANALYSIS_BYTES,
): { source: string; truncated: boolean; tags: number } {
  let { source, truncated } = boundedAnalysisSource(content, maximumCharacters);

  let cursor = 0;
  let tags = 0;
  while (cursor < source.length) {
    const start = source.indexOf('<', cursor);
    if (start < 0) break;
    const marker = source[start + 1] ?? '';
    if (marker !== '/' && marker !== '!' && marker !== '?') {
      if (tags >= maximumTags) {
        source = source.slice(0, start);
        truncated = true;
        break;
      }
      tags += 1;
    }
    const end = source.indexOf('>', start + 1);
    if (end < 0 || end - start > MAX_HTML_TAG_CHARACTERS) {
      source = source.slice(0, start);
      truncated = true;
      break;
    }
    cursor = end + 1;
  }
  return { source, truncated, tags };
}

function analyzeHtml(id: string, content: string, options: AnalyzePageOptions): AnalyzedPage {
  const maximumTags = Math.max(0, Math.min(MAX_HTML_TAGS, Math.floor(options.maxHtmlTags ?? MAX_HTML_TAGS)));
  const maximumSourceCharacters = Math.max(
    0,
    Math.min(MAX_ANALYSIS_BYTES, Math.floor(options.maxSourceCharacters ?? MAX_ANALYSIS_BYTES)),
  );
  const maximumLinkCharacters = Math.max(
    0,
    Math.min(MAX_LINK_CHARACTERS, Math.floor(options.maxLinkCharacters ?? MAX_LINK_CHARACTERS)),
  );
  const textBudget = Math.max(
    0,
    Math.min(MAX_TEXT_CHARACTERS, Math.floor(options.maxTextCharacters ?? MAX_TEXT_CHARACTERS)),
  );
  const bounded = boundedHtmlSource(content, maximumTags, maximumSourceCharacters);
  const $ = load(bounded.source);
  const document = $.root().get(0) as unknown as DomNode | undefined;
  const headings: PageHeading[] = [];
  const anchorLinks: PageLink[] = [];
  const resourceLinks: PageLink[] = [];
  const jsonLd: unknown[] = [];
  let jsonLdErrors = 0;
  let structuredDataCharactersAnalyzed = 0;
  const structuredDataBudget = Math.max(
    0,
    Math.min(
      MAX_JSON_LD_CHARACTERS,
      Math.floor(options.maxStructuredDataCharacters ?? MAX_JSON_LD_CHARACTERS),
    ),
  );
  const robots: string[] = [];
  let htmlNode: DomNode | undefined;
  let bodyNode: DomNode | undefined;
  let mainNode: DomNode | undefined;
  let articleNode: DomNode | undefined;
  let title: string | undefined;
  let description: string | undefined;
  let language: string | undefined;
  let canonical: string | undefined;
  let visited = 0;
  let structuralTruncated = false;
  let metadataCharacters = 0;
  let linkCharacters = 0;
  const retainMetadata = (rawValue: string | undefined, maximumCharacters: number): string | undefined => {
    if (rawValue === undefined) return undefined;
    const value = rawValue.trim();
    const remaining = Math.max(0, textBudget - metadataCharacters);
    const retained = value.slice(0, Math.min(maximumCharacters, remaining));
    metadataCharacters += retained.length;
    if (retained.length < value.length) structuralTruncated = true;
    return retained || undefined;
  };
  const stack = document ? [document] : [];

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    visited += 1;
    if (visited > MAX_DOM_NODES) {
      structuralTruncated = true;
      break;
    }
    const name = elementName(node);
    if (name === 'html' && !htmlNode) {
      htmlNode = node;
      language = retainMetadata(attribute(node, 'lang'), 128);
    } else if (name === 'body' && !bodyNode) bodyNode = node;
    else if (name === 'main' && !mainNode) mainNode = node;
    else if (name === 'article' && !articleNode) articleNode = node;

    if (/^h[1-6]$/u.test(name)) {
      if (headings.length < MAX_HEADINGS) {
        const heading = boundedText(node, NON_CONTENT_ELEMENTS, 4_096);
        if (heading.text) headings.push({ level: Number(name.slice(1)), text: heading.text });
        structuralTruncated ||= heading.truncated;
      } else {
        structuralTruncated = true;
      }
    }

    const rawHref = name === 'a' || name === 'link' ? attribute(node, 'href') : undefined;
    const href = rawHref?.slice(0, 8_192);
    if (rawHref && rawHref.length > 8_192) structuralTruncated = true;
    const relResult = name === 'a' || name === 'link'
      ? boundedTokens(attribute(node, 'rel') ?? '', (character) => /\s/u.test(character), 32)
      : { values: [], truncated: false };
    const rel = relResult.values;
    structuralTruncated ||= relResult.truncated;
    const normalizedRel = rel;
    const isDocumentLink = name === 'a' && Boolean(href);
    const isAlternateLink = name === 'link'
      && Boolean(href)
      && (normalizedRel.includes('alternate') || normalizedRel.includes('describedby'));
    if (isDocumentLink || isAlternateLink) {
      if (anchorLinks.length + resourceLinks.length < MAX_LINKS && href) {
        const linkText = name === 'a' ? boundedText(node, NON_CONTENT_ELEMENTS, 2_048) : { text: '', truncated: false };
        const rawType = attribute(node, 'type');
        if (rawType && rawType.length > 256) structuralTruncated = true;
        const link = { href, text: linkText.text, rel, type: rawType?.slice(0, 256) ?? null };
        const linkSize = link.href.length
          + link.text.length
          + link.rel.reduce((total, value) => total + value.length, 0)
          + (link.type?.length ?? 0);
        if (linkCharacters + linkSize <= maximumLinkCharacters) {
          linkCharacters += linkSize;
          if (isDocumentLink) anchorLinks.push(link);
          else resourceLinks.push(link);
        } else {
          structuralTruncated = true;
        }
        structuralTruncated ||= linkText.truncated;
      } else {
        structuralTruncated = true;
      }
    }

    if (name === 'link' && !canonical && href && normalizedRel.includes('canonical')) {
      canonical = retainMetadata(href, 8_192);
    }
    if (name === 'meta') {
      const metaName = (attribute(node, 'name') ?? '').toLowerCase();
      const metaContent = attribute(node, 'content') ?? '';
      if (metaName === 'description' && !description) {
        description = retainMetadata(metaContent, 4_096);
      }
      if (metaName === 'robots' && robots.length < 64) {
        const parsedRobots = boundedTokens(metaContent, (character) => character === ',', 64 - robots.length);
        robots.push(...parsedRobots.values);
        structuralTruncated ||= parsedRobots.truncated;
      }
    }
    if (name === 'title' && !title) {
      const titleText = boundedText(node, NON_CONTENT_ELEMENTS, 4_096);
      title = retainMetadata(titleText.text, 4_096);
      structuralTruncated ||= titleText.truncated;
    }
    if (name === 'script' && (attribute(node, 'type') ?? '').toLowerCase() === 'application/ld+json') {
      if (jsonLd.length + jsonLdErrors >= MAX_JSON_LD_DOCUMENTS) {
        structuralTruncated = true;
      } else {
        const aggregateRemaining = Math.max(
          0,
          structuredDataBudget - structuredDataCharactersAnalyzed,
        );
        const script = boundedRawText(node, Math.min(MAX_JSON_LD_CHARACTERS, aggregateRemaining));
        if (script.truncated) {
          structuralTruncated = true;
        } else if (script.text) {
          structuredDataCharactersAnalyzed += script.text.length;
          try {
            jsonLd.push(JSON.parse(script.text) as unknown);
          } catch {
            jsonLdErrors += 1;
          }
        }
      }
    }

    const children = node.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child) stack.push(child);
    }
  }

  const robotsText = retainMetadata(robots.join(', '), 4_096);
  const remainingTextBudget = Math.max(0, textBudget - metadataCharacters);
  const usefulBudget = Math.ceil(remainingTextBudget / 2);
  const fullBudget = Math.floor(remainingTextBudget / 2);
  const full = boundedText(bodyNode ?? htmlNode ?? document, NON_CONTENT_ELEMENTS, fullBudget);
  const useful = boundedText(
    mainNode ?? articleNode ?? bodyNode ?? htmlNode ?? document,
    NON_USEFUL_ELEMENTS,
    usefulBudget,
  );
  const fullText = full.text;
  const usefulText = useful.text;
  const links = [...anchorLinks, ...resourceLinks];
  const analysisTruncated = bounded.truncated || structuralTruncated || full.truncated || useful.truncated;

  return {
    id,
    kind: 'html',
    source: options.source ?? 'local',
    mediaType: options.mediaType ?? 'text/html',
    content: '',
    text: usefulText,
    bytes: Buffer.byteLength(content),
    usefulText,
    fullText,
    usefulContentRatio: ratio(usefulText, fullText),
    tokens: countTokens(usefulText),
    contentHash: contentHash(usefulText),
    links: links.map((link) => link.href),
    linkDetails: links,
    headings,
    structuredData: jsonLd,
    jsonLdErrors,
    hasMain: mainNode !== undefined,
    analysisTruncated,
    htmlTagsAnalyzed: bounded.tags,
    textCharactersAnalyzed: metadataCharacters + fullText.length + usefulText.length,
    structuredDataCharactersAnalyzed,
    sourceCharactersAnalyzed: bounded.source.length,
    linkCharactersAnalyzed: linkCharacters,
    ...(options.path ? { path: options.path } : {}),
    ...(options.url ? { url: options.url } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(language ? { language } : {}),
    ...(canonical ? { canonical } : {}),
    ...(robotsText ? { robots: robotsText } : {}),
  };
}

function analyzeMarkdown(id: string, content: string, options: AnalyzePageOptions): AnalyzedPage {
  const textBudget = Math.max(
    0,
    Math.min(MAX_TEXT_CHARACTERS, Math.floor(options.maxTextCharacters ?? MAX_TEXT_CHARACTERS)),
  );
  const sourceBudget = Math.max(
    0,
    Math.min(
      MAX_ANALYSIS_BYTES,
      Math.floor(options.maxSourceCharacters ?? MAX_ANALYSIS_BYTES),
      textBudget,
    ),
  );
  const linkBudget = Math.max(
    0,
    Math.min(MAX_LINK_CHARACTERS, Math.floor(options.maxLinkCharacters ?? MAX_LINK_CHARACTERS)),
  );
  const bounded = boundedAnalysisSource(content, sourceBudget);
  const { attributes, body } = parseFrontmatter(bounded.source);
  const headings = extractMarkdownHeadings(body);
  const rawTitle = attributes.title;
  const rawDescription = attributes.description;
  const rawLanguage = attributes.lang ?? attributes.language;
  const rawCanonical = attributes.canonical;
  const rawRobots = attributes.robots;
  let retainedMetadataCharacters = 0;
  let metadataTruncated = false;
  const retainMetadata = (rawValue: string | undefined, maximumCharacters: number): string | undefined => {
    if (rawValue === undefined) return undefined;
    const remaining = Math.max(0, textBudget - retainedMetadataCharacters);
    const retained = rawValue.slice(0, Math.min(maximumCharacters, remaining));
    retainedMetadataCharacters += retained.length;
    metadataTruncated ||= retained.length < rawValue.length;
    return retained || undefined;
  };
  let title = retainMetadata(rawTitle, 4_096);
  const description = retainMetadata(rawDescription, 4_096);
  const language = retainMetadata(rawLanguage, 128);
  const canonical = retainMetadata(rawCanonical, 8_192);
  const robotsResult = boundedTokens(rawRobots ?? '', (character) => character === ',', 64, 4_096);
  const robots = retainMetadata(robotsResult.values.join(', '), 4_096);
  const linkDetails: PageLink[] = [];
  let linkCharacters = 0;
  let linksTruncated = false;
  for (const link of extractMarkdownLinks(body)) {
    const linkSize = link.href.length + link.text.length;
    if (linkCharacters + linkSize > linkBudget) {
      linksTruncated = true;
      continue;
    }
    linkCharacters += linkSize;
    linkDetails.push({ ...link, rel: [], type: null });
  }
  metadataTruncated ||= robotsResult.truncated;
  const rawUsefulText = stripMarkdown(body);
  const usefulTextBudget = Math.max(0, textBudget - retainedMetadataCharacters);
  const usefulText = rawUsefulText.slice(0, usefulTextBudget);
  const usefulTextTruncated = usefulText.length < rawUsefulText.length;
  if (rawTitle === undefined) {
    const headingTitle = headings.find((heading) => heading.level === 1)?.text;
    const remainingAfterText = Math.max(
      0,
      textBudget - retainedMetadataCharacters - usefulText.length,
    );
    title = headingTitle?.slice(0, Math.min(4_096, remainingAfterText));
    retainedMetadataCharacters += title?.length ?? 0;
    metadataTruncated ||= (title?.length ?? 0) < (headingTitle?.length ?? 0);
  }
  const analysisTruncated = bounded.truncated
    || metadataTruncated
    || usefulTextTruncated
    || linksTruncated
    || headings.length >= MAX_MARKDOWN_HEADINGS
    || linkDetails.length >= MAX_MARKDOWN_LINKS;

  return {
    id,
    kind: 'markdown',
    source: options.source ?? 'local',
    mediaType: options.mediaType ?? 'text/markdown',
    content: '',
    text: usefulText,
    bytes: Buffer.byteLength(content),
    usefulText,
    fullText: usefulText,
    usefulContentRatio: usefulText.length === 0 ? 0 : 1,
    tokens: countTokens(usefulText),
    contentHash: contentHash(usefulText),
    links: linkDetails.map((link) => link.href),
    linkDetails,
    headings,
    structuredData: [],
    jsonLdErrors: 0,
    hasMain: true,
    analysisTruncated,
    htmlTagsAnalyzed: 0,
    textCharactersAnalyzed: usefulText.length + retainedMetadataCharacters,
    structuredDataCharactersAnalyzed: 0,
    sourceCharactersAnalyzed: bounded.source.length,
    linkCharactersAnalyzed: linkCharacters,
    ...(options.path ? { path: options.path } : {}),
    ...(options.url ? { url: options.url } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(language ? { language } : {}),
    ...(canonical ? { canonical } : {}),
    ...(robots ? { robots } : {}),
  };
}

export function analyzePage(
  id: string,
  content: string,
  options: AnalyzePageOptions = {},
): AnalyzedPage | null {
  const kind = options.kind ?? inferPageKind(id);
  if (!kind) return null;
  return kind === 'html'
    ? analyzeHtml(id, content, options)
    : analyzeMarkdown(id, content, options);
}
