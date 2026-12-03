# Agentic SEO Pro

[![CI](https://github.com/nomankhan247/agentic-seo-pro/actions/workflows/ci.yml/badge.svg)](https://github.com/nomankhan247/agentic-seo-pro/actions/workflows/ci.yml)
[![CodeQL](https://github.com/nomankhan247/agentic-seo-pro/actions/workflows/codeql.yml/badge.svg)](https://github.com/nomankhan247/agentic-seo-pro/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 22+](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](https://nodejs.org/en/about/previous-releases)

Fast, reliable audits for AI-agent and search readiness.

Agentic SEO Pro inventories a local documentation build or safely crawls a live site once, then runs 16 deterministic rules against the shared evidence. It explains every point, isolates rule failures, produces CI-ready reports, and never sends audited content to an AI service.

## Why this version is different

- **One shared inventory:** rules reuse one acquisition pass; identical normalized request URLs are coalesced instead of being refetched by each rule.
- **Real live-site crawling:** robots sitemap directives, bounded sitemap indexes, llms.txt links, and same-site page links seed a concurrent crawl.
- **Fast but controlled:** global/per-host concurrency, request coalescing, sorted output, and cached page analysis.
- **Reliable networking:** retries only transient failures, respects `Retry-After`, enforces per-response and aggregate retained-byte budgets, and propagates cancellation.
- **Safe defaults:** remote audits block credentials and non-HTTP protocols, reject non-public address ranges, pin each validated DNS result into the connection, and revalidate every redirect.
- **Honest scoring:** `pass`, `fail`, `skip`, and `error` are distinct. Unsupported checks do not become false failures, and execution errors mark the audit incomplete.
- **Actionable evidence:** stable finding IDs, confidence, exact location, evidence, remediation, and per-rule timing.
- **CI-native:** JSON, Markdown, SARIF 2.1.0, severity gates, score thresholds, and baseline regression checks.
- **Private and free:** no API key, telemetry, browser runtime, or LLM judgment.

## Requirements

Node.js 22 or newer. Node's production guidance recommends Active or Maintenance LTS releases; this project tests Node 22, 24, and 26.

## Install

The package is prepared under the scoped name `@nomankhan247/agentic-seo-pro`. Until it is published to npm, run it from a checkout:

```bash
git clone https://github.com/nomankhan247/agentic-seo-pro.git
cd agentic-seo-pro
npm ci
npm run build
node dist/cli.js audit .
```

After an npm release:

```bash
npx @nomankhan247/agentic-seo-pro audit .
```

## Quick start

```bash
# Audit a local project or static build
agentic-seo-pro audit ./docs

# Crawl a live site
agentic-seo-pro audit https://docs.example.com

# Fast pull-request check
agentic-seo-pro audit . --profile fast --threshold 80

# Deep audit with a machine-readable report
agentic-seo-pro audit https://docs.example.com --profile deep --format json --output report.json

# SARIF for GitHub code scanning
agentic-seo-pro audit . --format sarif --output agentic-seo.sarif

# Scaffold missing readiness files without overwriting anything
agentic-seo-pro init . --dry-run
agentic-seo-pro init .

# Inspect all built-in rules
agentic-seo-pro rules
```

## Audit profiles

| Profile | Pages | Depth | Files | Concurrency | Audit deadline | Best for |
|---|---:|---:|---:|---:|---:|---|
| `fast` | 25 | 1 | 500 | 8 | 30 s | pull requests and quick checks |
| `standard` | 100 | 2 | 5,000 | 8 | 60 s | normal local and live audits |
| `deep` | 500 | 3 | 20,000 | 12 | 120 s | release and periodic audits |

Every limit can be tightened in configuration or on the CLI. The crawler does not follow cross-origin links unless `--include-external` is explicitly enabled.

## Rule catalog

The complete catalog is worth 100 points. A rule that cannot apply to a target is skipped and removed from the denominator.

| Rule | Points | What it checks |
|---|---:|---|
| `discovery/robots` | 8 | RFC 9309 rules and access for representative AI crawlers |
| `discovery/sitemap` | 7 | Sitemap XML structure and absolute `loc` entries |
| `discovery/llms-txt` | 8 | concise llms.txt v2.1 structure and `.md` link syntax |
| `capability/agent-instructions` | 5 | actionable AGENTS.md or CLAUDE.md context |
| `crawlability/http-status` | 8 | successful live-page responses |
| `trust/canonical-indexability` | 7 | canonical presence/self-reference and robots indexability |
| `crawlability/internal-links` | 7 | broken same-site links |
| `content/structure` | 7 | one H1, sequential headings, and a main landmark |
| `content/useful-ratio` | 6 | useful text versus HTML boilerplate |
| `content/markdown-alternatives` | 6 | matching `.md` files or page links |
| `content/token-budget` | 7 | pages within a 30,000-token default budget |
| `trust/page-metadata` | 6 | HTML title, description, and document language |
| `trust/structured-data` | 4 | parseable Schema.org JSON-LD with `@context` and `@type` |
| `capability/api-and-skill` | 5 | OpenAPI and agent skill documentation |
| `capability/permissions` | 3 | explicit permissions and rate limits |
| `content/duplicate-thin` | 6 | thin pages or exact normalized-text duplicates |

## Configuration

Create `.agentic-seo.json`, or use an `agenticSeo` object in `package.json`. Unknown keys and invalid values are errors; they are never silently ignored.

```json
{
  "profile": "standard",
  "limits": {
    "maxEntries": 50000,
    "maxPages": 150,
    "maxDepth": 2,
    "concurrency": 8,
    "requestTimeoutMs": 8000,
    "auditTimeoutMs": 60000,
    "maxResponseBytes": 3000000,
    "maxTotalResponseBytes": 64000000,
    "retries": 2
  },
  "network": {
    "allowPrivateHosts": false,
    "includeExternal": false
  },
  "ignore": [
    "**/node_modules/**",
    "**/.git/**",
    "**/generated/**"
  ],
  "rules": {
    "exclude": ["trust/structured-data"]
  }
}
```

Explicit API or CLI values override project configuration at the nested field level.

## CI gates

```bash
# Fail below 85
agentic-seo-pro audit . --format json --threshold 85

# Fail on warning or error findings
agentic-seo-pro audit . --fail-on warning

# Allow legacy debt but stop regressions
agentic-seo-pro audit . --format json --output current.json
agentic-seo-pro audit . --baseline baseline.json --max-regression 2
```

Exit codes are stable:

- `0`: audit completed and policy gates passed
- `1`: audit completed but a threshold, severity, or baseline gate failed
- `2`: configuration, input, network policy, or audit execution failed/incomplete

For local audits, `--output` never overwrites an existing file inside the audited tree. Choose a new path there, or write reports to a separate build-artifact directory.

## Programmatic API

```ts
import { audit, formatSarif } from '@nomankhan247/agentic-seo-pro';

const report = await audit('https://docs.example.com', {
  profile: 'standard',
  limits: { maxPages: 100 },
  rules: { exclude: ['trust/structured-data'] },
});

console.log(report.grade, report.percentage);
console.log(formatSarif(report));
```

The public report schema is versioned as `1.0.0`. Collections and finding IDs are deterministic so reports can be normalized, diffed, and baselined.
Baselines must come from a complete audit of the same target, profile, selected rule IDs, and rule weights. A rule becoming newly applicable does not invalidate the baseline.

## Security model

Audited content is untrusted data. The tool never executes page JavaScript. Before every request and redirect, it validates the protocol, URL credentials, hostname, and resolved addresses, then pins an approved address into the transport connection. Live crawling is bounded by page, depth, concurrency, per-response and aggregate retained bytes, redirect, retry, per-request, and overall-time limits. Local and remote inventories also cap retained path, parse-source, text, link, JSON-LD, diagnostic, and report-finding data; reaching one of those safety boundaries marks the audit incomplete instead of presenting partial evidence as complete.

`--allow-private-hosts` exists for an explicitly trusted development server. Do not enable it for untrusted user-supplied URLs.

See [SECURITY.md](SECURITY.md) for vulnerability reporting.

## Quality and performance

```bash
npm run lint
npm run typecheck
npm run test:coverage
npm run build
npm run test:pack
npm run bench
```

The repository gates at 90% line/function coverage and 85% branch coverage, smoke-tests the packed CLI and library from a clean tarball install, audits dependencies, and runs compatibility CI on supported Node lines. The synthetic 1,000-page full local audit target is at most 2 seconds and 256 MiB peak RSS on the benchmark worker.

## Standards and interpretation

- [RFC 9309](https://www.rfc-editor.org/rfc/rfc9309) defines the Robots Exclusion Protocol, including parsing, matching, errors, and caching.
- [Sitemaps.org](https://www.sitemaps.org/protocol.html) defines sitemap XML structure and URL constraints.
- [llms.txt v2.1](https://llmstxt.org/) is an emerging proposal—not an IETF or W3C standard—for concise agent guidance and Markdown alternatives.
- [Schema.org](https://schema.org/docs/gs.html) provides shared structured-data vocabularies.

Scores are diagnostic signals, not search-ranking guarantees.

## Acknowledgements

Inspired by [addyosmani/agentic-seo](https://github.com/addyosmani/agentic-seo), whose MIT-licensed project helped frame the opportunity. Agentic SEO Pro is an independent implementation with a shared-inventory engine, remote crawler, hardened network policy, deterministic CI contracts, and an expanded rule model.

## License

MIT © 2026 Noman Khan
