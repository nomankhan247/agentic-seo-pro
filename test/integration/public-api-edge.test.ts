import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { allRules, audit, loadConfigFromDirectory, mergeConfigInputs } from '../../src/index.js';
import { applyScaffold, planScaffold, type ScaffoldPlan } from '../../src/scaffold.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const fixture = join(root, 'test/fixtures/local');

describe('public API edge paths', () => {
  it('validates empty, unsupported, and URL-object targets', async () => {
    await assert.rejects(() => audit(''), /cannot be empty/i);
    await assert.rejects(() => audit('ftp://example.test'), /unsupported.*protocol/i);
    await assert.rejects(() => audit(new URL('file:///tmp/site')), /unsupported.*protocol/i);
  });

  it('resolves relative targets from cwd and rejects an empty rule selection', async () => {
    const report = await audit('test/fixtures/local', {
      cwd: root,
      rules: { include: ['discovery/robots'] },
    });
    assert.equal(report.target.mode, 'local');
    assert.equal(report.results.length, 1);

    await assert.rejects(() => audit(fixture, {
      rules: { exclude: allRules.map((rule) => rule.meta.id) },
    }), /no audit rules are selected/i);
    await assert.rejects(() => audit(fixture, {
      rules: { include: ['crawlability/http-status'] },
    }), /no selected audit rules support local targets/i);
  });

  it('honors a pre-aborted caller signal', async () => {
    const controller = new AbortController();
    controller.abort(new Error('caller stopped'));
    await assert.rejects(() => audit(fixture, { signal: controller.signal }), /abort|caller stopped/i);
  });

  it('prefers dedicated config and validates package roots and package config', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agentic-seo-config-edge-'));
    await writeFile(join(directory, 'package.json'), JSON.stringify({
      agenticSeo: { rules: { include: ['discovery/sitemap'] } },
    }));
    await writeFile(join(directory, '.agentic-seo.json'), JSON.stringify({
      profile: 'fast',
      rules: { include: ['discovery/robots'] },
    }));
    assert.deepEqual(await loadConfigFromDirectory(directory), {
      profile: 'fast',
      rules: { include: ['discovery/robots'] },
    });

    const invalidRoot = await mkdtemp(join(tmpdir(), 'agentic-seo-package-root-'));
    await writeFile(join(invalidRoot, 'package.json'), '[]');
    await assert.rejects(() => loadConfigFromDirectory(invalidRoot), /root value must be an object/i);

    const invalidConfig = await mkdtemp(join(tmpdir(), 'agentic-seo-package-config-'));
    await writeFile(join(invalidConfig, 'package.json'), JSON.stringify({ agenticSeo: { unknown: true } }));
    await assert.rejects(() => loadConfigFromDirectory(invalidConfig), /unknown|unrecognized/i);
  });

  it('rejects linked, non-regular, and oversized configuration files', async () => {
    const linked = await mkdtemp(join(tmpdir(), 'agentic-seo-config-link-'));
    const linkTarget = join(linked, 'actual.json');
    await writeFile(linkTarget, '{}');
    await symlink(linkTarget, join(linked, '.agentic-seo.json'));
    await assert.rejects(() => loadConfigFromDirectory(linked), /could not read|symbolic|loop/i);

    const nonRegular = await mkdtemp(join(tmpdir(), 'agentic-seo-config-directory-'));
    await mkdir(join(nonRegular, '.agentic-seo.json'));
    await assert.rejects(() => loadConfigFromDirectory(nonRegular), /regular file/i);

    const oversized = await mkdtemp(join(tmpdir(), 'agentic-seo-config-oversized-'));
    await writeFile(join(oversized, '.agentic-seo.json'), ' '.repeat(2 * 1024 * 1024 + 1));
    await assert.rejects(() => loadConfigFromDirectory(oversized), /configuration limit/i);
  });

  it('merges empty and nested configuration inputs without mutation', () => {
    assert.deepEqual(mergeConfigInputs(), {});
    const base = { limits: { maxPages: 10 }, network: { includeExternal: false } };
    const override = { limits: { concurrency: 3 }, network: { allowPrivateHosts: true } };
    assert.deepEqual(mergeConfigInputs(base, override), {
      limits: { maxPages: 10, concurrency: 3 },
      network: { includeExternal: false, allowPrivateHosts: true },
    });
    assert.deepEqual(base, { limits: { maxPages: 10 }, network: { includeExternal: false } });
  });
});

describe('scaffold edge paths', () => {
  it('plans and creates a previously missing directory', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'agentic-seo-new-root-'));
    const target = join(parent, 'new-project');
    const plan = await planScaffold(target);
    assert.equal(plan.projectName, basename(target));
    const result = await applyScaffold(plan);
    assert.equal(result.created.length, 5);
    assert.match(await readFile(join(target, 'AGENTS.md'), 'utf8'), /new-project/);
  });

  it('normalizes unsafe project names and ignores non-string scripts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agentic-seo-name-edge-'));
    await writeFile(join(directory, 'package.json'), JSON.stringify({
      name: '@@@',
      scripts: { build: 42, test: 'node --test' },
    }));
    const plan = await planScaffold(directory);
    const skill = plan.files.find((file) => file.relativePath === 'skill.md');
    const agents = plan.files.find((file) => file.relativePath === 'AGENTS.md');
    assert.match(skill?.content ?? '', /name: "project-docs"/);
    assert.doesNotMatch(agents?.content ?? '', /npm run build/);
    assert.match(agents?.content ?? '', /npm run test/);
  });

  it('bounds package metadata reads and neutralizes multiline project names', async () => {
    const linked = await mkdtemp(join(tmpdir(), 'agentic-seo-package-link-'));
    const linkedTarget = join(linked, 'actual-package.json');
    await writeFile(linkedTarget, '{"name":"linked"}');
    await symlink(linkedTarget, join(linked, 'package.json'));
    await assert.rejects(() => planScaffold(linked), /invalid package\.json|symbolic|loop/i);

    const nonRegular = await mkdtemp(join(tmpdir(), 'agentic-seo-package-directory-'));
    await mkdir(join(nonRegular, 'package.json'));
    await assert.rejects(() => planScaffold(nonRegular), /regular file/i);

    const oversized = await mkdtemp(join(tmpdir(), 'agentic-seo-package-oversized-'));
    const oversizedPackage = join(oversized, 'package.json');
    await writeFile(oversizedPackage, '');
    await truncate(oversizedPackage, 2 * 1024 * 1024 + 1);
    await assert.rejects(() => planScaffold(oversized), /metadata limit/i);

    const hostile = await mkdtemp(join(tmpdir(), 'agentic-seo-package-hostile-'));
    await writeFile(join(hostile, 'package.json'), JSON.stringify({
      name: 'Trusted\n---\n# injected\u202e',
    }));
    const plan = await planScaffold(hostile);
    assert.equal(plan.projectName.includes('\n'), false);
    const skill = plan.files.find((file) => file.relativePath === 'skill.md')?.content ?? '';
    assert.equal(skill.split('\n').filter((line) => line === '---').length, 2);
    assert.match(skill, /^---\nname: "trusted-injected"\ndescription: "Agent-readable project guidance for Trusted --- # injected"\n---/u);
  });

  it('rejects non-object packages, file targets, and unsafe plan paths', async () => {
    const invalidPackage = await mkdtemp(join(tmpdir(), 'agentic-seo-package-array-'));
    await writeFile(join(invalidPackage, 'package.json'), '[]');
    await assert.rejects(() => planScaffold(invalidPackage), /expected a JSON object/i);

    const parent = await mkdtemp(join(tmpdir(), 'agentic-seo-file-target-'));
    const file = join(parent, 'target');
    await writeFile(file, 'not a directory');
    await assert.rejects(() => planScaffold(file), /must be a directory/i);

    const rootDirectory = await mkdtemp(join(tmpdir(), 'agentic-seo-unsafe-plan-'));
    const unsafe: ScaffoldPlan = {
      root: rootDirectory,
      projectName: 'unsafe',
      files: [{ relativePath: '../escape', action: 'create', content: 'bad' }],
    };
    await assert.rejects(() => applyScaffold(unsafe), /unsafe scaffold path/i);
  });
});
