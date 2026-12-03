import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const projectRoot = resolve(import.meta.dirname, '..');
const temporary = await mkdtemp(join(tmpdir(), 'agentic-seo-pack-'));
const npmEnvironment = { ...process.env, npm_config_cache: join(temporary, '.npm-cache') };

async function exitCode(executable, arguments_, options) {
  try {
    await execute(executable, arguments_, options);
    return 0;
  } catch (error) {
    if (error && typeof error === 'object' && typeof error.code === 'number') return error.code;
    throw error;
  }
}

try {
  const { stdout: packOutput } = await execute('npm', ['pack', '--json', '--pack-destination', temporary], {
    cwd: projectRoot,
    env: npmEnvironment,
    maxBuffer: 10 * 1024 * 1024,
  });
  const packed = JSON.parse(packOutput);
  const filename = packed[0]?.filename;
  if (!filename) throw new Error('npm pack did not return a tarball filename');

  await writeFile(join(temporary, 'package.json'), '{"private":true,"type":"module"}\n', 'utf8');
  await execute('npm', ['install', '--ignore-scripts', join(temporary, filename)], {
    cwd: temporary,
    env: npmEnvironment,
    maxBuffer: 10 * 1024 * 1024,
  });

  const packageJson = JSON.parse(await readFile(join(temporary, 'node_modules/@nomankhan247/agentic-seo-pro/package.json'), 'utf8'));
  const installedRoot = join(temporary, 'node_modules/@nomankhan247/agentic-seo-pro');
  await readFile(join(installedRoot, 'SECURITY.md'), 'utf8');
  const cliPath = join(installedRoot, packageJson.bin['agentic-seo-pro']);
  const { stdout } = await execute(process.execPath, [cliPath, 'rules', '--format', 'json'], {
    cwd: temporary,
    maxBuffer: 10 * 1024 * 1024,
  });
  const rules = JSON.parse(stdout);
  if (!Array.isArray(rules) || rules.length !== 16) throw new Error('Packed CLI did not return the 16-rule catalog');

  const fixture = join(temporary, 'fixture');
  await mkdir(fixture);
  await Promise.all([
    writeFile(join(fixture, 'index.html'), '<!doctype html><html lang="en"><head><title>Fixture</title></head><body><main><h1>Fixture</h1><p>Small packaged-audit fixture.</p></main></body></html>'),
    writeFile(join(fixture, 'robots.txt'), 'User-agent: *\nAllow: /\n'),
    writeFile(join(fixture, 'sitemap.xml'), '<urlset><url><loc>https://example.test/</loc></url></urlset>'),
    writeFile(join(fixture, 'llms.txt'), '# Fixture\n\n> Package smoke fixture.\n\n- [Guide](./guide.md)\n'),
    writeFile(join(fixture, 'guide.md'), '# Guide\n\n## Use\n\nPackaged library validation guide.'),
    writeFile(join(fixture, 'AGENTS.md'), '# Instructions\n\n## Commands\n\nRun tests before release.\n'),
    writeFile(join(fixture, 'openapi.json'), '{"openapi":"3.1.0","info":{"title":"Fixture","version":"1.0.0"},"paths":{}}'),
    writeFile(join(fixture, 'skill.md'), '# Fixture skill\n\n## Inputs\n\nA target.\n'),
    writeFile(join(fixture, 'agent-permissions.json'), '{"rateLimit":"10/minute"}'),
  ]);

  const auditRun = await execute(process.execPath, [cliPath, 'audit', fixture, '--profile', 'fast', '--format', 'json'], {
    cwd: temporary,
    maxBuffer: 10 * 1024 * 1024,
  });
  const auditReport = JSON.parse(auditRun.stdout);
  if (auditReport.schemaVersion !== '1.0.0' || auditReport.results?.length !== 16) {
    throw new Error('Packed CLI audit did not produce a complete versioned rule report');
  }

  const consumerPath = join(temporary, 'consumer.mjs');
  await writeFile(consumerPath, `
import { audit, formatJson } from '@nomankhan247/agentic-seo-pro';
const report = await audit(process.argv[2], { profile: 'fast' });
const roundTrip = JSON.parse(formatJson(report));
if (roundTrip.schemaVersion !== '1.0.0' || roundTrip.results.length !== 16) process.exit(9);
`, 'utf8');
  await execute(process.execPath, [consumerPath, fixture], { cwd: temporary, maxBuffer: 10 * 1024 * 1024 });

  const policyExit = await exitCode(process.execPath, [cliPath, 'audit', fixture, '--threshold', '100'], {
    cwd: temporary,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (policyExit !== 1) throw new Error(`Packed CLI policy failure returned ${policyExit}, expected 1`);
  const operationalExit = await exitCode(process.execPath, [cliPath, 'audit', join(temporary, 'missing')], {
    cwd: temporary,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (operationalExit !== 2) throw new Error(`Packed CLI operational failure returned ${operationalExit}, expected 2`);

  process.stdout.write(`Package smoke passed: ${filename}, CLI + library + exit codes, ${rules.length} rules\n`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
