import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CONFIG_PROFILES, resolveConfig } from '../../src/config.js';

describe('resolveConfig', () => {
  it('uses the standard profile and secure defaults', () => {
    const config = resolveConfig();

    assert.equal(config.profile, 'standard');
    assert.equal(config.limits.maxPages, 100);
    assert.equal(config.limits.concurrency, 8);
    assert.equal(config.limits.perHostConcurrency, 4);
    assert.equal(config.network.allowPrivateHosts, false);
    assert.equal(config.network.includeExternal, false);
    assert.ok(config.ignore.includes('**/node_modules/**'));
  });

  it('resolves fast, standard, and deep profiles to increasing budgets', () => {
    const fast = resolveConfig({ profile: 'fast' });
    const standard = resolveConfig({ profile: 'standard' });
    const deep = resolveConfig({ profile: 'deep' });

    assert.deepEqual(Object.keys(CONFIG_PROFILES).sort(), ['deep', 'fast', 'standard']);
    assert.ok(fast.limits.maxPages < standard.limits.maxPages);
    assert.ok(standard.limits.maxPages < deep.limits.maxPages);
    assert.ok(fast.limits.auditTimeoutMs < deep.limits.auditTimeoutMs);
  });

  it('merges bounded overrides without mutating profile defaults', () => {
    const config = resolveConfig({
      profile: 'fast',
      limits: { maxPages: 12, concurrency: 3 },
      ignore: ['**/.private/**'],
    });

    assert.equal(config.limits.maxPages, 12);
    assert.equal(config.limits.concurrency, 3);
    assert.equal(config.limits.maxDepth, CONFIG_PROFILES.fast.limits.maxDepth);
    assert.deepEqual(config.ignore, ['**/.private/**']);
    assert.equal(CONFIG_PROFILES.fast.limits.maxPages, 25);
  });

  it('rejects unknown keys instead of silently ignoring invalid configuration', () => {
    assert.throws(
      () => resolveConfig({ profile: 'standard', unknown: true } as never),
      /unknown|unrecognized/i,
    );
  });

  it('rejects unsafe or unbounded numeric settings', () => {
    assert.throws(
      () => resolveConfig({ limits: { concurrency: 0 } }),
      /concurrency/i,
    );
    assert.throws(
      () => resolveConfig({ limits: { maxPages: 1_000_001 } }),
      /maxPages/i,
    );
    assert.throws(
      () => resolveConfig({ limits: { concurrency: 32, maxResponseBytes: 5_000_000 } }),
      /in-flight bytes/i,
    );
  });
});
