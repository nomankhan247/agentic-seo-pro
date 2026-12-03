# Contributing

Thank you for improving Agentic SEO Pro.

## Development

1. Install Node.js 22 or newer and run `npm ci`.
2. Create a short-lived branch from `main`.
3. Add or update a failing test before changing behavior.
4. Run the focused test while iterating.
5. Run `npm run test:all` before opening a pull request.

Keep changes small and deterministic. Rules must return evidence and remediation, document their primary source, declare supported target modes, and skip unsupported targets instead of failing them.

## Adding a rule

- Use a stable namespaced ID such as `discovery/sitemap`.
- Add the rule to the catalog with an explicit category and weight.
- Test pass, fail, skip, malformed-input, and boundary cases.
- Avoid network or filesystem access inside the rule. Read only the shared inventory.
- Add the rule to the README catalog and cite the standard or proposal it evaluates.

## Security reports

Do not open public issues for vulnerabilities. Follow [SECURITY.md](SECURITY.md).
