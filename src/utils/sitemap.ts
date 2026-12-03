import { createRequire } from 'node:module';

const MAX_SITEMAP_ENTRIES = 50_000;
const MAX_LOCATION_LENGTH = 2_048;
const MAX_XML_DEPTH = 64;
const MAX_XML_TAGS = 300_000;

interface XmlTag {
  name: string;
}

interface XmlParser {
  on(name: 'error', handler: (error: Error) => void): void;
  on(name: 'doctype', handler: () => void): void;
  on(name: 'opentag' | 'closetag', handler: (tag: XmlTag) => void): void;
  on(name: 'text' | 'cdata', handler: (value: string) => void): void;
  write(value: string): XmlParser;
  close(): XmlParser;
}

interface XmlParserModule {
  SaxesParser: new (options: { fragment: boolean; xmlns: boolean }) => XmlParser;
}

export type SitemapDocument =
  | { ok: true; kind: 'urlset' | 'sitemapindex'; locations: string[] }
  | { ok: false; error: string };

const saxesModule: unknown = createRequire(import.meta.url)('saxes');
const { SaxesParser } = saxesModule as XmlParserModule;

function localName(name: string): string {
  const separator = name.lastIndexOf(':');
  return (separator < 0 ? name : name.slice(separator + 1)).toLowerCase();
}

/** Parse and structurally validate a Sitemap protocol document in linear time. */
export function parseSitemapDocument(xml: string): SitemapDocument {
  const stack: string[] = [];
  const locations: string[] = [];
  let kind: 'urlset' | 'sitemapindex' | undefined;
  let expectedEntry: 'url' | 'sitemap' | undefined;
  let entryCount = 0;
  let entryLocationCount = 0;
  let currentLocation: string | undefined;
  let error: string | undefined;
  let tagCount = 0;

  const invalidate = (message: string): void => {
    error ??= message;
  };
  const parser = new SaxesParser({ fragment: false, xmlns: false });
  parser.on('error', (parseError) => invalidate(parseError.message || 'Malformed XML'));
  parser.on('doctype', () => invalidate('DOCTYPE declarations are not allowed in sitemaps'));
  parser.on('opentag', (tag) => {
    const name = localName(tag.name);
    stack.push(name);
    const depth = stack.length;
    tagCount += 1;
    if (depth > MAX_XML_DEPTH) throw new Error(`Sitemap XML exceeds the ${MAX_XML_DEPTH}-element depth limit`);
    if (tagCount > MAX_XML_TAGS) throw new Error(`Sitemap XML exceeds the ${MAX_XML_TAGS}-tag safety limit`);

    if (depth === 1) {
      if (name === 'urlset' || name === 'sitemapindex') {
        kind = name;
        expectedEntry = name === 'urlset' ? 'url' : 'sitemap';
      } else {
        invalidate('Root element must be urlset or sitemapindex');
      }
      return;
    }

    if (depth === 2) {
      if (!expectedEntry || name !== expectedEntry) {
        invalidate(`Unexpected ${name} element beneath the sitemap root`);
        return;
      }
      entryCount += 1;
      if (entryCount > MAX_SITEMAP_ENTRIES) {
        throw new Error(`Sitemap exceeds the ${MAX_SITEMAP_ENTRIES}-entry protocol limit`);
      }
      entryLocationCount = 0;
      return;
    }

    if (depth === 3 && expectedEntry && stack[1] === expectedEntry && name === 'loc') {
      entryLocationCount += 1;
      if (entryLocationCount > 1) invalidate('Each sitemap entry must contain exactly one loc element');
      currentLocation = '';
      return;
    }

    if (currentLocation !== undefined) invalidate('loc elements may contain text only');
  });
  const appendText = (value: string): void => {
    if (currentLocation === undefined) return;
    if (currentLocation.length + value.length > MAX_LOCATION_LENGTH) {
      throw new Error(`Sitemap loc exceeds ${MAX_LOCATION_LENGTH} characters`);
    }
    currentLocation += value;
  };
  parser.on('text', appendText);
  parser.on('cdata', appendText);
  parser.on('closetag', (tag) => {
    const name = localName(tag.name);
    const depth = stack.length;
    if (depth === 3 && name === 'loc' && currentLocation !== undefined) {
      const location = currentLocation.trim();
      if (!location) invalidate('Sitemap loc elements cannot be empty');
      else if (locations.length < MAX_SITEMAP_ENTRIES) locations.push(location);
      currentLocation = undefined;
    } else if (depth === 2 && expectedEntry && name === expectedEntry && entryLocationCount !== 1) {
      invalidate('Each sitemap entry must contain exactly one loc element');
    }
    stack.pop();
  });

  try {
    parser.write(xml).close();
  } catch (parseError) {
    invalidate(parseError instanceof Error ? parseError.message : String(parseError));
  }

  if (!kind) invalidate('Sitemap root element is missing');
  if (entryCount === 0) invalidate('Sitemap must contain at least one entry');
  if (error || !kind) return { ok: false, error: error ?? 'Invalid sitemap XML' };
  return { ok: true, kind, locations };
}
