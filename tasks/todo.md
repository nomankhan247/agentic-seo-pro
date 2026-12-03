# Tasks

- [ ] Contracts and configuration
  - Acceptance: strict target/config validation and a versioned public report type exist.
  - Verify: focused unit tests and `npm run typecheck`.
- [ ] Deterministic concurrent engine
  - Acceptance: bounded concurrency, stable ordering, failure isolation, and skip-aware scoring.
  - Verify: repeated-order and thrown-rule unit tests.
- [ ] Shared local inventory
  - Acceptance: each eligible file is read once, parsed once, bounded, and sorted.
  - Verify: fixture integration tests and read-count assertions.
- [ ] Hardened HTTP inventory
  - Acceptance: bounded crawl, retries, timeout, abort, size/redirect limits, request coalescing, and SSRF protection.
  - Verify: local HTTP server integration matrix.
- [ ] Sixteen-rule catalog
  - Acceptance: all rules return structured evidence, remediation, confidence, and target-aware skip behavior.
  - Verify: rule unit tests and representative fixtures.
- [ ] JSON, Markdown, terminal, and SARIF reporters
  - Acceptance: deterministic output and schema-valid SARIF.
  - Verify: golden tests.
- [ ] Baseline and regression gates
  - Acceptance: CI can fail on score/severity regressions without requiring a perfect legacy score.
  - Verify: baseline unit and CLI E2E tests.
- [ ] CLI and safe scaffolding
  - Acceptance: audit, rules, and init/dry-run commands have documented exit codes and never leak spinner text into JSON.
  - Verify: subprocess E2E tests.
- [ ] Package, CI, docs, and benchmark
  - Acceptance: packed CLI runs in a clean temp project; all quality gates and benchmark targets pass.
  - Verify: `npm run test:all && npm run bench`.

