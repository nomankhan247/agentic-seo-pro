# Security Policy

## Supported versions

Until the first stable release, security fixes are applied to the latest `0.x` release and `main`.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting feature for this repository. Include reproduction steps, affected versions, impact, and any proposed mitigation. Please do not disclose the issue publicly before a fix is available.

## Threat model

Audited files and HTTP responses are untrusted input. Agentic SEO Pro does not execute page scripts or send content to an external AI service. Remote audits block loopback, private, link-local, and unspecified addresses by default, pin validated DNS answers into the transport connection, reject unapproved redirect origins, and release completed request bodies from the coalescing cache. Bounded crawl, in-flight allocation, byte, redirect, retry, depth, time, discovery-path, parser, retained-evidence, diagnostic, and report budgets reduce resource-exhaustion risk. A reached safety boundary produces an incomplete audit with an error finding.
