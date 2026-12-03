# Implementation Plan

## Slice 1 - Contracts and deterministic engine

Define report, rule, inventory, finding, score, and configuration contracts. Write failing unit tests for score boundaries, skip/error semantics, failure isolation, bounded rule concurrency, and stable ordering. Implement only enough engine code to pass.

Verification: `npm run test:unit` and `npm run typecheck`.

## Slice 2 - Shared local inventory and first rules

Write filesystem fixtures and failing tests for one-read indexing, sorted traversal, ignore patterns, symlinks, unreadable/oversized files, HTML/Markdown parsing, and token caching. Add discovery and content rules against the shared inventory.

Verification: `npm run test:unit && npm run test:integration`.

## Slice 3 - Hardened HTTP inventory

Write local-server integration tests for crawl limits, same-origin behavior, sitemap seeding, redirects, status codes, retries, `Retry-After`, timeout, response limits, request coalescing, cancellation, and private-address blocking. Implement the HTTP transport and crawler.

Verification: `npm run test:integration` with zero open handles.

## Slice 4 - Complete rule catalog and reporters

Add the remaining crawlability, capability, content, and trust rules. Add JSON, Markdown, terminal, and SARIF reporters with golden tests. Add baseline/regression comparison.

Verification: unit tests plus golden-output tests.

## Slice 5 - CLI, scaffolding, packaging, and CI

Build the CLI without calling `process.exit` from command handlers. Add safe `init --dry-run`, profile selection, formats, thresholds, and baseline options. Add E2E subprocess tests, package smoke test, GitHub Actions, CodeQL, dependency review, docs, and benchmarks.

Verification: `npm run test:all && npm run bench`.

## Risks and Mitigations

- Network nondeterminism: test against local servers; use explicit deadlines and fixed retry policy.
- Large sites: cap pages, depth, bytes, and concurrency; stream or truncate evidence.
- Scoring disputes: version the schema/rules and include complete evidence per result.
- SSRF: reject non-HTTP protocols, credentials, loopback, private, link-local, and unspecified addresses by default.
- Package drift: pin lockfile, test supported LTS versions, and smoke-test the tarball.

