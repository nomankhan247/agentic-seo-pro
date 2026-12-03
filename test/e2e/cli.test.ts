import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { spawnSync } from 'node:child_process';

const testDir = dirname(fileURLToPath(import.meta.url));
const root = resolve(testDir, '../..');
const cli = join(root, 'src/cli.ts');
const fixture = join(root, 'test/fixtures/local');

function run(...args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', cli, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
    timeout: 20_000,
  });
}

describe('CLI', () => {
  it('lists the stable rule catalog as JSON', () => {
    const result = run('rules', '--format', 'json');
    assert.equal(result.status, 0, result.stderr);
    const rules = JSON.parse(result.stdout) as Array<{ id: string; weight: number }>;
    assert.equal(rules.length, 16);
    assert.equal(rules.reduce((sum, rule) => sum + rule.weight, 0), 100);
  });

  it('audits a local fixture with JSON-only stdout', () => {
    const result = run('audit', fixture, '--format', 'json');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const report = JSON.parse(result.stdout) as { schemaVersion: string; target: { mode: string }; results: unknown[] };
    assert.equal(report.schemaVersion, '1.0.0');
    assert.equal(report.target.mode, 'local');
    assert.equal(report.results.length, 16);
  });

  it('uses exit code 1 for a policy threshold failure', () => {
    const result = run('audit', fixture, '--format', 'json', '--threshold', '100');
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotThrow(() => JSON.parse(result.stdout));
  });

  it('uses exit code 2 and a structured error for operational failure', () => {
    const result = run('audit', join(root, 'does-not-exist'), '--format', 'json');
    assert.equal(result.status, 2);
    const error = JSON.parse(result.stderr) as { error: { message: string; code: string } };
    assert.equal(error.error.code, 'AUDIT_FAILED');
    assert.match(error.error.message, /readable directory/i);
  });

  it('previews init without writing files', async () => {
    const target = await mkdtemp(join(tmpdir(), 'agentic-seo-init-'));
    const result = run('init', target, '--dry-run', '--format', 'json');
    assert.equal(result.status, 0, result.stderr);
    const preview = JSON.parse(result.stdout) as { files: Array<{ path: string; action: string }> };
    assert.ok(preview.files.length >= 4);
    assert.equal(preview.files.every((file) => file.action === 'create'), true);
    assert.equal(existsSync(join(target, 'llms.txt')), false);
  });
});
