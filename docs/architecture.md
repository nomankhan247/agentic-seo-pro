# Architecture

Agentic SEO Pro separates target acquisition from evaluation. A local directory and an HTTP site produce the same normalized inventory. Rules consume that shared inventory without rereading files or refetching URLs and are required to treat it as immutable.

```text
target -> bounded inventory -> concurrent pure rules -> deterministic score -> reporters
```

## Inventory

The inventory stores pages, root signals, links, parsed metadata, useful text, token counts, content hashes, request/read telemetry, and acquisition errors. Every collection exposed to rules is sorted or key-addressed. Local reads are descriptor-bound; remote DNS results are validated and pinned into pooled connections. Limits are applied before content is retained, and identical normalized HTTP requests are coalesced.

## Rule engine

Rules declare a stable ID, category, weight, supported target modes, and primary source. The engine snapshots validated rule metadata and acquisition diagnostics before running applicable rules with bounded concurrency, then captures thrown failures as `error` results. `skip` and `error` results are not silently treated as site failures; errors mark the audit incomplete so the CLI can use an operational exit code.

## Reporters

Reporters receive the same normalized report. Terminal and Markdown formats prioritize remediation. JSON is the versioned interchange format. SARIF maps each finding to a stable rule and physical or web location for code-scanning systems.

## Security

Remote inventory validation happens before each request and redirect. The default policy disallows credentials in URLs, non-HTTP protocols, unapproved cross-origin redirects, and DNS results in private, loopback, link-local, multicast, or unspecified ranges. Validated addresses are pinned into the actual transport connection to avoid DNS rebinding. `allowPrivateHosts` exists for explicit trusted-local testing and is disabled by default.
