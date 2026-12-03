import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { clearInterval, setInterval } from 'node:timers';

import { audit } from '../dist/index.js';

const pageCount = Number(process.argv[2]);
if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > 10_000) {
  throw new Error('Benchmark worker expects a page count from 1 to 10,000');
}

const root = await mkdtemp(join(tmpdir(), `agentic-seo-bench-${pageCount}-`));
try {
  for (let index = 0; index < pageCount; index += 1) {
    const content = `<!doctype html><html lang="en"><head><title>Guide ${index}</title><meta name="description" content="Benchmark guide ${index}"><link rel="canonical" href="https://example.test/guides/${index}"></head><body><main><h1>Guide ${index}</h1><h2>Usage</h2><p>This deterministic benchmark page explains inputs, outputs, limits, errors, and examples for operation ${index}. ${'Useful documentation. '.repeat(20)}</p><a href="${(index + 1) % pageCount}.html">Next</a></main></body></html>`;
    await writeFile(join(root, `${String(index).padStart(5, '0')}.html`), content, 'utf8');
  }

  const started = performance.now();
  let peakRss = process.memoryUsage().rss;
  const monitor = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }, 5);
  const report = await audit(root, {
    profile: 'deep',
    limits: {
      maxEntries: pageCount + 10,
      maxFiles: pageCount + 10,
      maxPages: pageCount,
      maxFileBytes: 1_000_000,
      auditTimeoutMs: 30_000,
    },
  }).finally(() => clearInterval(monitor));
  const elapsedMs = Math.round((performance.now() - started) * 100) / 100;
  peakRss = Math.max(
    peakRss,
    process.memoryUsage().rss,
    process.resourceUsage().maxRSS * 1024,
  );
  if (report.inventory.pages !== pageCount) throw new Error(`Expected ${pageCount} pages, got ${report.inventory.pages ?? 0}`);
  if (report.results.length !== 16) throw new Error(`Expected 16 rule results, got ${report.results.length}`);
  const rssMiB = Math.round((peakRss / 1024 / 1024) * 10) / 10;
  process.stdout.write(`${JSON.stringify({ elapsedMs, rssMiB })}\n`);
} finally {
  await rm(root, { recursive: true, force: true });
}
