import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { runCli } from '../../src/cli.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const fixture = join(root, 'test/fixtures/local');

async function run(args: string[], supportsColor = false) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(args, {
    stdout: (value) => { stdout += value; },
    stderr: (value) => { stderr += value; },
    supportsColor,
  });
  return { code, stdout, stderr };
}

describe('runCli edge paths', () => {
  it('renders help, version, terminal rules, and Markdown rules', async () => {
    const help = await run(['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Fast, reliable audits/);

    const version = await run(['--version']);
    assert.equal(version.code, 0);
    assert.match(version.stdout, /0\.1\.0/);

    const terminal = await run(['rules']);
    assert.equal(terminal.code, 0);
    assert.match(terminal.stdout, /discovery\/robots/);

    const markdown = await run(['rules', '--format', 'markdown']);
    assert.equal(markdown.code, 0);
    assert.match(markdown.stdout, /# Agentic SEO Pro Rules/);
    assert.match(markdown.stdout, /\| `discovery\/robots` \|/);
  });

  it('renders every audit format and writes output without polluting stdout', async () => {
    const common = [
      'audit', fixture,
      '--checks', 'discovery/robots,discovery/robots,discovery/sitemap',
      '--exclude-checks', 'discovery/sitemap',
      '--profile', 'fast',
      '--max-pages', '2',
      '--concurrency', '2',
      '--timeout', '5000',
      '--allow-private-hosts',
      '--include-external',
    ];

    const terminal = await run([...common, '--no-color', '--verbose'], true);
    assert.equal(terminal.code, 0, terminal.stderr);
    assert.match(terminal.stdout, /Agentic SEO Pro/);
    assert.doesNotMatch(terminal.stdout, /\u001B\[/);

    const autoColor = await run(['audit', fixture, '--checks', 'discovery/robots']);
    assert.doesNotMatch(autoColor.stdout, /\u001B\[/);

    const colorCapable = await run(['audit', fixture, '--checks', 'discovery/robots'], true);
    assert.match(colorCapable.stdout, /\u001B\[/);

    const markdown = await run([...common, '--format', 'markdown']);
    assert.equal(markdown.code, 0, markdown.stderr);
    assert.match(markdown.stdout, /# Agentic SEO Pro Audit/);

    const sarif = await run([...common, '--format', 'sarif']);
    assert.equal(sarif.code, 0, sarif.stderr);
    assert.equal((JSON.parse(sarif.stdout) as { version: string }).version, '2.1.0');

    const directory = await mkdtemp(join(tmpdir(), 'agentic-seo-cli-output-'));
    const destination = join(directory, 'report.json');
    const written = await run([...common, '--format', 'json', '--output', destination]);
    assert.equal(written.code, 0, written.stderr);
    assert.equal(written.stdout, '');
    assert.equal((JSON.parse(await readFile(destination, 'utf8')) as { schemaVersion: string }).schemaVersion, '1.0.0');

    const terminalDestination = join(directory, 'report.txt');
    const terminalWritten = await run([...common, '--output', terminalDestination], true);
    assert.equal(terminalWritten.code, 0, terminalWritten.stderr);
    assert.equal(terminalWritten.stdout, '');
    assert.doesNotMatch(await readFile(terminalDestination, 'utf8'), /\u001B\[/);
  });

  it('applies fail-on and baseline regression policy', async () => {
    const initial = await run(['audit', fixture, '--format', 'json']);
    assert.equal(initial.code, 0, initial.stderr);
    const report = JSON.parse(initial.stdout) as { percentage: number } & Record<string, unknown>;

    const directory = await mkdtemp(join(tmpdir(), 'agentic-seo-cli-baseline-'));
    const samePath = join(directory, 'same.json');
    await writeFile(samePath, initial.stdout);
    const same = await run(['audit', fixture, '--format', 'json', '--baseline', samePath, '--max-regression', '0']);
    assert.equal(same.code, 0, same.stderr);

    const strictPath = join(directory, 'strict.json');
    await writeFile(strictPath, JSON.stringify({ ...report, percentage: 100 }));
    const regression = await run(['audit', fixture, '--format', 'json', '--baseline', strictPath, '--max-regression', '0']);
    assert.equal(regression.code, report.percentage < 100 ? 1 : 0);

    const severity = await run(['audit', fixture, '--format', 'json', '--fail-on', 'notice']);
    assert.equal(severity.code, 1);
  });

  it('returns structured and plain operational errors for bad baselines and targets', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agentic-seo-cli-errors-'));
    const malformed = join(directory, 'malformed.json');
    await writeFile(malformed, '{ nope');

    const structured = await run(['audit', fixture, '--format', 'json', '--baseline', malformed]);
    assert.equal(structured.code, 2);
    assert.equal((JSON.parse(structured.stderr) as { error: { code: string } }).error.code, 'AUDIT_FAILED');

    const wrongShape = join(directory, 'wrong.json');
    await writeFile(wrongShape, '{}');
    const invalid = await run(['audit', fixture, '--format', 'json', '--baseline', wrongShape]);
    assert.equal(invalid.code, 2);
    assert.match(invalid.stderr, /not an Agentic SEO Pro/);

    const initial = await run(['audit', fixture, '--format', 'json']);
    assert.equal(initial.code, 0, initial.stderr);
    const invalidNested = join(directory, 'invalid-nested.json');
    const nestedReport = JSON.parse(initial.stdout) as Record<string, unknown>;
    await writeFile(invalidNested, JSON.stringify({
      ...nestedReport,
      summary: { passed: 1, failed: 0, skipped: 0, errored: 0, total: 'one' },
    }));
    const nested = await run(['audit', fixture, '--format', 'json', '--baseline', invalidNested]);
    assert.equal(nested.code, 2);
    assert.match(nested.stderr, /not an Agentic SEO Pro/);

    const incompatibleTarget = join(directory, 'different-target.json');
    await writeFile(incompatibleTarget, JSON.stringify({
      ...nestedReport,
      target: { mode: 'local', value: join(directory, 'somewhere-else') },
    }));
    const incompatible = await run(['audit', fixture, '--format', 'json', '--baseline', incompatibleTarget]);
    assert.equal(incompatible.code, 2);
    assert.match(incompatible.stderr, /target/i);

    const plain = await run(['audit', join(directory, 'missing')]);
    assert.equal(plain.code, 2);
    assert.match(plain.stderr, /^Error:/);

    const hostile = await run(['audit', join(directory, 'evil\u001B]52;c;YXR0YWNr\u0007')]);
    assert.equal(hostile.code, 2);
    assert.doesNotMatch(hostile.stderr, /\u001B|\u0007/u);
    assert.match(hostile.stderr, /\\u\{1b\}.*\\u\{07\}/u);

    const hostileCommander = await run(['rules', '--format', 'bad\u001B[2J']);
    assert.equal(hostileCommander.code, 2);
    assert.doesNotMatch(hostileCommander.stderr, /\u001B/u);
    assert.match(hostileCommander.stderr, /\\u\{1b\}/u);

    const equalsJson = await run(['audit', join(directory, 'missing'), '--format=json']);
    assert.equal(equalsJson.code, 2);
    assert.equal((JSON.parse(equalsJson.stderr) as { error: { code: string } }).error.code, 'AUDIT_FAILED');

    const lastJson = await run([
      'audit', join(directory, 'missing-last-json'), '--format', 'terminal', '--format=json',
    ]);
    assert.equal(lastJson.code, 2);
    assert.equal((JSON.parse(lastJson.stderr) as { error: { code: string } }).error.code, 'AUDIT_FAILED');

    const lastTerminal = await run([
      'audit', join(directory, 'missing-last-terminal'), '--format=json', '--format', 'terminal',
    ]);
    assert.equal(lastTerminal.code, 2);
    assert.match(lastTerminal.stderr, /^Error:/);
  });

  it('validates bounded number and integer options through Commander', async () => {
    const tooHigh = await run(['audit', fixture, '--threshold', '101']);
    assert.equal(tooHigh.code, 2);
    assert.match(tooHigh.stderr, /between 0 and 100/);

    const fractional = await run(['audit', fixture, '--max-pages', '1.5']);
    assert.equal(fractional.code, 2);
    assert.match(fractional.stderr, /must be an integer/);

    const notNumber = await run(['audit', fixture, '--timeout', 'nope']);
    assert.equal(notNumber.code, 2);
    assert.match(notNumber.stderr, /must be between/);

    const incompatible = await run(['audit', fixture, '--checks', 'crawlability/http-status', '--format', 'json']);
    assert.equal(incompatible.code, 2);
    assert.match(incompatible.stderr, /no selected audit rules support local targets/i);
  });

  it('creates and then skips scaffold files in terminal and JSON modes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agentic-seo-cli-init-'));
    const first = await run(['init', directory]);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /^Created:/);

    const second = await run(['init', directory, '--format', 'json']);
    assert.equal(second.code, 0, second.stderr);
    const summary = JSON.parse(second.stdout) as { created: string[]; skipped: string[]; files: Array<{ action: string }> };
    assert.deepEqual(summary.created, []);
    assert.equal(summary.skipped.length, 5);
    assert.equal(summary.files.every((file) => file.action === 'skip'), true);
  });

  it('rejects unsupported subcommand formats and baseline/output aliasing', async () => {
    const rulesSarif = await run(['rules', '--format', 'sarif']);
    assert.equal(rulesSarif.code, 2);

    const directory = await mkdtemp(join(tmpdir(), 'agentic-seo-cli-alias-'));
    const reportPath = join(directory, 'baseline.json');
    const initial = await run(['audit', fixture, '--format', 'json']);
    assert.equal(initial.code, 0, initial.stderr);
    await writeFile(reportPath, initial.stdout);
    const original = await readFile(reportPath, 'utf8');

    const aliased = await run([
      'audit', fixture,
      '--baseline', reportPath,
      '--output', reportPath,
      '--format', 'json',
    ]);
    assert.equal(aliased.code, 2);
    assert.match(aliased.stderr, /different files/);
    assert.equal(await readFile(reportPath, 'utf8'), original);

    const symbolicAlias = join(directory, 'baseline-symbolic.json');
    await symlink(reportPath, symbolicAlias);
    const symbolic = await run(['audit', fixture, '--baseline', reportPath, '--output', symbolicAlias, '--format', 'json']);
    assert.equal(symbolic.code, 2);
    assert.match(symbolic.stderr, /different files/);
    assert.equal(await readFile(reportPath, 'utf8'), original);

    const linkedBaseline = await run(['audit', fixture, '--baseline', symbolicAlias, '--format', 'json']);
    assert.equal(linkedBaseline.code, 2);
    assert.match(linkedBaseline.stderr, /could not read baseline/i);

    const baselineDirectory = join(directory, 'baseline-directory');
    await mkdir(baselineDirectory);
    const nonRegularBaseline = await run(['audit', fixture, '--baseline', baselineDirectory, '--format', 'json']);
    assert.equal(nonRegularBaseline.code, 2);
    assert.match(nonRegularBaseline.stderr, /regular file/i);

    const oversizedBaseline = join(directory, 'oversized-baseline.json');
    await writeFile(oversizedBaseline, '');
    await truncate(oversizedBaseline, 16 * 1024 * 1024 + 1);
    const oversized = await run(['audit', fixture, '--baseline', oversizedBaseline, '--format', 'json']);
    assert.equal(oversized.code, 2);
    assert.match(oversized.stderr, /byte limit/i);

    const amplifiedBaseline = join(directory, 'amplified-baseline.json');
    const amplified = JSON.parse(original) as Record<string, unknown>;
    amplified.findings = Array.from({ length: 200_000 }, () => 0);
    await writeFile(amplifiedBaseline, JSON.stringify(amplified));
    const rejectedAmplification = await run(['audit', fixture, '--baseline', amplifiedBaseline, '--format', 'json']);
    assert.equal(rejectedAmplification.code, 2);
    assert.match(rejectedAmplification.stderr, /not an Agentic SEO Pro/i);

    const hardAlias = join(directory, 'baseline-hard.json');
    await link(reportPath, hardAlias);
    const hard = await run(['audit', fixture, '--baseline', reportPath, '--output', hardAlias, '--format', 'json']);
    assert.equal(hard.code, 2);
    assert.match(hard.stderr, /different files/);
    assert.equal(await readFile(reportPath, 'utf8'), original);

    const site = await mkdtemp(join(tmpdir(), 'agentic-seo-cli-target-output-'));
    const auditedFile = join(site, 'index.html');
    const originalPage = '<main><h1>Keep me</h1></main>';
    await writeFile(auditedFile, originalPage);
    const overwriteTarget = await run(['audit', site, '--format', 'json', '--output', auditedFile]);
    assert.equal(overwriteTarget.code, 2);
    assert.match(overwriteTarget.stderr, /refusing to overwrite/i);
    assert.equal(await readFile(auditedFile, 'utf8'), originalPage);

    const outside = join(directory, 'outside.html');
    await writeFile(outside, 'outside');
    const linkedOutput = join(site, 'linked-output.json');
    await symlink(outside, linkedOutput);
    const overwriteLink = await run(['audit', site, '--format', 'json', '--output', linkedOutput]);
    assert.equal(overwriteLink.code, 2);
    assert.match(overwriteLink.stderr, /refusing to overwrite/i);
    assert.equal(await readFile(outside, 'utf8'), 'outside');
  });
});
