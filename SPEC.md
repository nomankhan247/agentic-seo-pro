# Spec: Agentic SEO Pro

## Objective

Create a public, zero-API-key Node.js CLI and library for auditing local documentation builds and live websites for AI-agent and search readiness. It should preserve the useful structural ideas of `addyosmani/agentic-seo` while materially improving crawl depth, speed, failure isolation, evidence quality, deterministic output, CI integration, and security.

Primary users are developers, technical SEO teams, and documentation owners. Success means the tool can scan a realistic site quickly, explain every score with verifiable evidence, produce machine-consumable CI output, and never mistake unsupported or transient checks for definitive failures.

## Tech Stack

- Node.js 22+ ESM. Node 22, 24, and 26 are supported LTS lines as of December 2026.
- Strict TypeScript compiled with `tsc`.
- Node's test runner plus `tsx` and built-in coverage.
- Focused runtime dependencies for HTML/YAML parsing, CLI and configuration validation, bounded HTTP transport, glob matching, terminal color, and token counting.
- GitHub Actions for validation, package smoke tests, CodeQL, and dependency review.

## Commands

- Build: `npm run build`
- Type check: `npm run typecheck`
- Lint: `npm run lint`
- Unit tests: `npm run test:unit`
- Integration tests: `npm run test:integration`
- End-to-end tests: `npm run test:e2e`
- Coverage: `npm run test:coverage`
- Package smoke: `npm run test:pack`
- Benchmark: `npm run bench`
- Complete gate: `npm run test:all`
- Development CLI: `npm run dev -- audit <path-or-url>`

## Project Structure

```text
src/
  cli.ts                 CLI parsing and exit-code mapping
  index.ts               public library surface
  types.ts               stable contracts and report schema
  config.ts              strict configuration and profiles
  engine/                inventory orchestration, rules, scoring
  inventory/             bounded local scan and HTTP crawl
  rules/                 independent, target-aware audit rules
  reporters/             terminal, JSON, Markdown, SARIF
  utils/                 concurrency, paths, text, HTTP safety
test/
  unit/                  pure logic and rule tests
  integration/           filesystem and local HTTP server tests
  e2e/                   packaged CLI behavior and exit codes
  fixtures/              deterministic representative sites
scripts/                  package smoke test and benchmark
docs/                     standards, architecture, report schema
tasks/                    plan and checklist
```

## Code Style

```ts
export const sitemapRule: Rule = {
  meta: {
    id: 'discovery/sitemap',
    category: 'discovery',
    weight: 8,
    supports: ['local', 'http'],
  },
  async evaluate(context) {
    const sitemap = context.inventory.resources.get('sitemap');
    return sitemap ? pass(this.meta, 'Sitemap is reachable') : fail(this.meta, 'Sitemap is missing');
  },
};
```

Use named exports, explicit result types, stable rule IDs, small pure functions, dependency injection at network/filesystem boundaries, and deterministic sorting before public output.

## Functional Scope

### Audit targets

- Local project/build directory with bounded, symlink-safe traversal.
- HTTP(S) site crawled from the start page, sitemap, and same-origin internal links.
- Profiles: `fast`, `standard` (default), and `deep`.

### Core rules

1. robots.txt validity and AI-crawler policy
2. sitemap discovery, protocol structure, and absolute URL validity
3. llms.txt v2.1 structure and Markdown link syntax
4. AGENTS.md / CLAUDE.md project guidance
5. HTTP status and redirect health
6. canonical presence/self-reference and robots indexability
7. broken internal links
8. heading and landmark structure
9. useful-content ratio / HTML noise
10. matching Markdown alternatives discovered as files or page links
11. a default per-page token budget
12. HTML title, description, and document language
13. Schema.org JSON-LD parseability and minimum identity fields
14. OpenAPI / skill capability discovery
15. permission and rate-limit signaling
16. exact normalized-text duplicate and thin content detection

### Reliability and speed

- Build one shared inventory; rules do not independently recrawl or reread targets.
- Default HTTP concurrency 8 globally and 4 per host.
- Per-request timeout, overall deadline, redirect cap, per-response and aggregate retained-byte caps, retry budget, `Retry-After` support, identical-request coalescing, and abort propagation.
- Retry only transient network errors plus HTTP 408, 429, and selected 5xx responses.
- Stable report ordering regardless of task completion order.
- `pass`, `fail`, `skip`, and `error` are distinct; skipped rules are excluded from the score.
- One rule failure never aborts other rules.

### Outputs and CI

- Human terminal report.
- Versioned JSON report.
- Markdown report.
- SARIF 2.1.0 report.
- Stable finding IDs, severity, confidence, target location, evidence, remediation, and elapsed time.
- Threshold, fail-on severity, and baseline regression gates.

## Testing Strategy

- Unit test every score boundary, parser, normalizer, rule, and reporter.
- Integration test local filesystem limits and HTTP 200/404/408/429/5xx, redirects, retry, timeout, compression, truncation, cancellation, and private-address protection.
- End-to-end test CLI help, JSON cleanliness, exit codes, baseline behavior, server cleanup, and packed tarball execution.
- Round-trip and structural reporter tests cover JSON and SARIF schema fields, ordering, severity, escaping, and locations.
- Coverage gates: 90% lines/statements/functions and 85% branches.
- Benchmark 100 and 1,000-page full audits from the built package; the 1,000-page local target is <=2 seconds and <=256 MiB peak RSS on the benchmark worker.

## Boundaries

- Always: validate inputs, keep reads/crawls bounded, escape terminal output, make reports deterministic, test behavior first, cite the standard behind non-obvious rules.
- Ask first: add telemetry, require a paid/external API, introduce browser rendering, publish to npm, or enable remote auto-fixes.
- Never: send audited content to an AI service, follow cross-origin links by default, access loopback/private/link-local targets in remote URL mode, execute page content, overwrite target files during `audit`, commit secrets, or silently ignore invalid configuration.

## Success Criteria

- Local and HTTP audits complete through the public API and CLI.
- At least 16 rules across discovery, crawlability, content, capability, and trust categories.
- A shared inventory reads each selected local file once and coalesces each identical normalized request URL unless a documented retry occurs. Distinct redirecting URLs may converge on the same final URL.
- Concurrency never changes normalized report ordering.
- HTTP failure-path tests prove bounded retries, timeouts, cancellation, response limits, and SSRF protection.
- JSON, Markdown, and SARIF reporters validate in tests.
- All quality-gate commands pass, coverage gates hold, and package smoke test runs the built CLI from a tarball.
- README includes install, usage, CI, library API, rule catalog, performance, security model, and standards citations.

## Open Questions Resolved by Default

- Repository: `nomankhan247/agentic-seo-pro`.
- npm name: `@nomankhan247/agentic-seo-pro` (not published without explicit approval).
- Visibility: public.
- License: MIT.
- Browser rendering and LLM-based scoring are deferred to keep v0.1 fast, deterministic, private, and free.
