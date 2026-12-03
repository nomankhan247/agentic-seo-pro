import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';

import { applyScaffold, planScaffold } from '../../src/scaffold.js';

const expectedFiles = [
  '.agentic-seo.json',
  'AGENTS.md',
  'agent-permissions.json',
  'llms.txt',
  'skill.md',
];

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test('plans deterministic project-aware files without unsafe placeholders', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-scaffold-'));
  await writeFile(join(root, 'package.json'), JSON.stringify({
    name: '@acme/docs-kit',
    scripts: { build: 'vite build', test: 'node --test' },
  }));

  const plan = await planScaffold(root);

  assert.equal(plan.projectName, '@acme/docs-kit');
  assert.deepEqual(plan.files.map((file) => file.relativePath), expectedFiles);
  assert.ok(plan.files.every((file) => file.action === 'create'));
  assert.ok(plan.files.some((file) => file.content.includes('@acme/docs-kit')));
  assert.ok(plan.files.some((file) => file.content.includes('npm run build')));

  const combined = plan.files.map((file) => file.content).join('\n').toLowerCase();
  assert.ok(!combined.includes('example.com'));
  assert.ok(!combined.includes('your-email'));
  assert.ok(!combined.includes('api_key'));
  assert.ok(!combined.includes('password'));
});

test('supports a true dry run, then creates files without overwriting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-apply-'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'safe-project' }));
  const plan = await planScaffold(root);

  const dryRun = await applyScaffold(plan, { dryRun: true });
  assert.equal(dryRun.dryRun, true);
  assert.deepEqual(dryRun.planned, expectedFiles);
  assert.deepEqual(dryRun.created, []);
  assert.deepEqual(dryRun.skipped, []);
  assert.equal(await exists(join(root, 'llms.txt')), false);

  const applied = await applyScaffold(plan);
  assert.equal(applied.dryRun, false);
  assert.deepEqual(applied.created, expectedFiles);
  assert.deepEqual(applied.skipped, []);

  const original = await readFile(join(root, 'llms.txt'), 'utf8');
  await writeFile(join(root, 'llms.txt'), 'user-owned content\n');
  const secondPlan = await planScaffold(root);
  assert.equal(secondPlan.files.find((file) => file.relativePath === 'llms.txt')?.action, 'skip');
  const second = await applyScaffold(secondPlan);
  assert.deepEqual(second.created, []);
  assert.deepEqual(second.skipped, expectedFiles);
  assert.equal(await readFile(join(root, 'llms.txt'), 'utf8'), 'user-owned content\n');
  assert.notEqual(original, 'user-owned content\n');
});

test('rechecks exclusive creation at apply time to prevent race overwrites', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-race-'));
  const plan = await planScaffold(root);
  await writeFile(join(root, 'AGENTS.md'), 'created after planning\n');

  const result = await applyScaffold(plan);

  assert.ok(result.skipped.includes('AGENTS.md'));
  assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), 'created after planning\n');
});

test('uses the directory name when package.json is absent and rejects malformed metadata', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-seo-no-package-'));
  const plan = await planScaffold(root);
  assert.equal(plan.projectName, basename(root));

  await writeFile(join(root, 'package.json'), '{ invalid');
  await assert.rejects(() => planScaffold(root), /invalid package\.json/i);
});
