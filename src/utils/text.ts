import { createHash } from 'node:crypto';

import { encode } from 'gpt-tokenizer';

export interface MarkdownHeading {
  level: number;
  text: string;
}

export interface MarkdownLink {
  href: string;
  text: string;
}

export interface FrontmatterResult {
  attributes: Record<string, string>;
  body: string;
}

export const MAX_MARKDOWN_HEADINGS = 512;
export const MAX_MARKDOWN_LINKS = 2_000;

export function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/gu, ' ').trim();
}

export function contentHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function countTokens(value: string): number {
  if (value.length === 0) return 0;

  try {
    return encode(value).length;
  } catch {
    return Math.ceil(value.length / 4);
  }
}

export function parseFrontmatter(markdown: string): FrontmatterResult {
  if (!markdown.startsWith('---\n') && !markdown.startsWith('---\r\n')) {
    return { attributes: {}, body: markdown };
  }

  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(markdown);
  if (!match) return { attributes: {}, body: markdown };

  const attributes: Record<string, string> = {};
  for (const line of (match[1] ?? '').split(/\r?\n/u)) {
    const separator = line.indexOf(':');
    if (separator <= 0) continue;

    const key = line.slice(0, separator).trim().toLowerCase();
    let value = line.slice(separator + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    attributes[key] = value;
  }

  return { attributes, body: markdown.slice(match[0].length) };
}

function startsFence(markdown: string, index: number): boolean {
  return markdown.startsWith('```', index) || markdown.startsWith('~~~', index);
}

function closesFence(markdown: string, start: number, end: number): boolean {
  if (!startsFence(markdown, start)) return false;
  for (let index = start + 3; index < end; index += 1) {
    if (!/\s/u.test(markdown[index] ?? '')) return false;
  }
  return true;
}

function withoutFencedCode(markdown: string): string {
  let output = '';
  let copyFrom = 0;
  let lineStart = 0;

  while (lineStart < markdown.length) {
    const lineEnd = markdown.indexOf('\n', lineStart);
    if (lineEnd < 0) break;
    if (!startsFence(markdown, lineStart)) {
      lineStart = lineEnd + 1;
      continue;
    }

    let closingStart = lineEnd + 1;
    let closingEnd = -1;
    while (closingStart < markdown.length) {
      const newline = markdown.indexOf('\n', closingStart);
      const candidateEnd = newline < 0 ? markdown.length : newline;
      if (closesFence(markdown, closingStart, candidateEnd)) {
        closingEnd = candidateEnd;
        break;
      }
      if (newline < 0) break;
      closingStart = newline + 1;
    }

    if (closingEnd < 0) break;
    output += markdown.slice(copyFrom, lineStart);
    if (closingEnd < markdown.length) output += '\n';
    copyFrom = closingEnd < markdown.length ? closingEnd + 1 : markdown.length;
    lineStart = copyFrom;
  }

  return output + markdown.slice(copyFrom);
}

function isWhitespace(value: string): boolean {
  return /\s/u.test(value);
}

function replaceHtmlComments(markdown: string): string {
  let output = '';
  let copyFrom = 0;
  let searchFrom = 0;

  while (searchFrom < markdown.length) {
    const start = markdown.indexOf('<!--', searchFrom);
    if (start < 0) break;
    const end = markdown.indexOf('-->', start + 4);
    if (end < 0) break;
    output += `${markdown.slice(copyFrom, start)} `;
    copyFrom = end + 3;
    searchFrom = copyFrom;
  }

  return output + markdown.slice(copyFrom);
}

function replaceMarkdownConstructs(markdown: string, image: boolean): string {
  const opener = image ? '![' : '[';
  const labelOffset = opener.length;
  let output = '';
  let copyFrom = 0;
  let searchFrom = 0;

  while (searchFrom < markdown.length) {
    const start = markdown.indexOf(opener, searchFrom);
    if (start < 0) break;
    const labelStart = start + labelOffset;
    const labelEnd = markdown.indexOf(']', labelStart);
    if (labelEnd < 0) break;
    if ((!image && labelEnd === labelStart) || markdown[labelEnd + 1] !== '(') {
      searchFrom = labelEnd + 1;
      continue;
    }
    const end = markdown.indexOf(')', labelEnd + 2);
    if (end < 0) break;

    output += markdown.slice(copyFrom, start) + markdown.slice(labelStart, labelEnd);
    copyFrom = end + 1;
    searchFrom = copyFrom;
  }

  return output + markdown.slice(copyFrom);
}

export function extractMarkdownHeadings(markdown: string): MarkdownHeading[] {
  const clean = withoutFencedCode(markdown);
  const headings: MarkdownHeading[] = [];

  let lineStart = 0;
  while (lineStart <= clean.length && headings.length < MAX_MARKDOWN_HEADINGS) {
    const newline = clean.indexOf('\n', lineStart);
    const lineEnd = newline < 0 ? clean.length : newline;
    let cursor = lineStart;
    let level = 0;
    while (cursor < lineEnd && clean[cursor] === '#' && level < 6) {
      cursor += 1;
      level += 1;
    }
    if (level > 0 && (clean[cursor] === ' ' || clean[cursor] === '\t')) {
      while (cursor < lineEnd && (clean[cursor] === ' ' || clean[cursor] === '\t')) cursor += 1;
      let text = clean.slice(cursor, lineEnd).trim();
      while (text.endsWith('#')) text = text.slice(0, -1).trimEnd();
      if (text) headings.push({ level, text: normalizeWhitespace(text) });
    }
    if (newline < 0) break;
    lineStart = newline + 1;
  }

  return headings;
}

export function extractMarkdownLinks(markdown: string): MarkdownLink[] {
  const clean = withoutFencedCode(markdown);
  const links: MarkdownLink[] = [];
  let searchFrom = 0;

  while (searchFrom < clean.length && links.length < MAX_MARKDOWN_LINKS) {
    const start = clean.indexOf('[', searchFrom);
    if (start < 0) break;
    if (start > 0 && clean[start - 1] === '!') {
      searchFrom = start + 1;
      continue;
    }
    const labelEnd = clean.indexOf(']', start + 1);
    if (labelEnd < 0) break;
    if (labelEnd === start + 1 || clean[labelEnd + 1] !== '(') {
      searchFrom = labelEnd + 1;
      continue;
    }
    const hrefStart = labelEnd + 2;
    let cursor = hrefStart;
    let nestedLabel = -1;
    while (cursor < clean.length && clean[cursor] !== ')' && !isWhitespace(clean[cursor] ?? '')) {
      if (clean[cursor] === '[') {
        nestedLabel = cursor;
        break;
      }
      cursor += 1;
    }
    if (nestedLabel >= 0) {
      searchFrom = nestedLabel;
      continue;
    }
    if (cursor === hrefStart) {
      searchFrom = cursor + 1;
      continue;
    }
    const hrefEnd = cursor;
    let matchEnd = -1;
    if (clean[cursor] === ')') matchEnd = cursor + 1;
    else {
      while (cursor < clean.length && isWhitespace(clean[cursor] ?? '')) cursor += 1;
      const quote = clean[cursor];
      if (quote === '"' || quote === "'") {
        const titleEnd = clean.indexOf(quote, cursor + 1);
        if (titleEnd >= 0 && clean[titleEnd + 1] === ')') matchEnd = titleEnd + 2;
      }
    }
    if (matchEnd < 0) {
      searchFrom = Math.max(labelEnd + 1, cursor);
      continue;
    }
    links.push({
      href: clean.slice(hrefStart, hrefEnd),
      text: normalizeWhitespace(clean.slice(start + 1, labelEnd)),
    });
    searchFrom = matchEnd;
  }

  return links;
}

export function stripMarkdown(markdown: string): string {
  const clean = replaceMarkdownConstructs(
    replaceMarkdownConstructs(replaceHtmlComments(withoutFencedCode(markdown)), true),
    false,
  );

  const lines: string[] = [];
  let lineStart = 0;
  while (lineStart <= clean.length) {
    const newline = clean.indexOf('\n', lineStart);
    const lineEnd = newline < 0 ? clean.length : newline;
    const line = clean.slice(lineStart, lineEnd);
    let cursor = 0;
    while (cursor < line.length && (line[cursor] === ' ' || line[cursor] === '\t')) cursor += 1;
    const markerStart = cursor;
    if (line[cursor] === '#') {
      while (cursor < line.length && line[cursor] === '#' && cursor - markerStart < 6) cursor += 1;
      if (line[cursor] !== ' ' && line[cursor] !== '\t') cursor = markerStart;
    } else if (line[cursor] === '>') {
      cursor += 1;
    } else if ((line[cursor] === '-' || line[cursor] === '*' || line[cursor] === '+')
      && (line[cursor + 1] === ' ' || line[cursor + 1] === '\t')) {
      cursor += 1;
    } else if ((line[cursor] ?? '') >= '0' && (line[cursor] ?? '') <= '9') {
      while ((line[cursor] ?? '') >= '0' && (line[cursor] ?? '') <= '9') cursor += 1;
      if ((line[cursor] !== '.' && line[cursor] !== ')')
        || (line[cursor + 1] !== ' ' && line[cursor + 1] !== '\t')) cursor = markerStart;
      else cursor += 1;
    }
    while (cursor < line.length && (line[cursor] === ' ' || line[cursor] === '\t')) cursor += 1;
    lines.push(line.slice(cursor).replace(/[`*_~]/gu, ' '));
    if (newline < 0) break;
    lineStart = newline + 1;
  }

  return normalizeWhitespace(lines.join('\n'));
}
