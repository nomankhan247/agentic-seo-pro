#!/usr/bin/env node

import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { constants, realpathSync, statSync } from 'node:fs';
import { open, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import colors from 'picocolors';

import { compareBaseline } from './baseline.js';
import {
  allRules,
  audit,
  formatJson,
  formatMarkdown,
  formatSarif,
  formatTerminal,
} from './index.js';
import { applyScaffold, planScaffold } from './scaffold.js';
import { sanitizeTerminalText } from './reporters/index.js';
import { isAuditReport } from './report-schema.js';
import type { AuditConfigInput } from './config.js';
import type { AuditProfile, AuditReport, FindingSeverity } from './types.js';

type OutputFormat = 'terminal' | 'json' | 'markdown' | 'sarif';

export interface CliIo {
  stdout: (value: string) => void;
  stderr: (value: string) => void;
  supportsColor?: boolean;
}

const processIo: CliIo = {
  stdout: (value) => process.stdout.write(value),
  stderr: (value) => process.stderr.write(value),
  supportsColor: process.stdout.isTTY && colors.isColorSupported,
};

const MAX_BASELINE_BYTES = 16 * 1024 * 1024;

interface AuditCliOptions {
  format: OutputFormat;
  output?: string;
  profile?: AuditProfile;
  threshold?: number;
  failOn?: FindingSeverity;
  baseline?: string;
  maxRegression?: number;
  checks?: string;
  excludeChecks?: string;
  maxPages?: number;
  concurrency?: number;
  timeout?: number;
  allowPrivateHosts?: boolean;
  includeExternal?: boolean;
  verbose?: boolean;
  color?: boolean;
}

function boundedNumber(label: string, minimum: number, maximum: number) {
  return (value: string): number => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum) {
      throw new InvalidArgumentError(`${label} must be between ${minimum} and ${maximum}`);
    }
    return parsed;
  };
}

function boundedInteger(label: string, minimum: number, maximum: number) {
  const parse = boundedNumber(label, minimum, maximum);
  return (value: string): number => {
    const parsed = parse(value);
    if (!Number.isInteger(parsed)) throw new InvalidArgumentError(`${label} must be an integer`);
    return parsed;
  };
}

function csv(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const entries = [...new Set(value.split(',').map((item) => item.trim()).filter(Boolean))];
  return entries.length === 0 ? undefined : entries;
}

function cliConfig(options: AuditCliOptions): AuditConfigInput {
  const limits = {
    ...(options.maxPages === undefined ? {} : { maxPages: options.maxPages }),
    ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
    ...(options.timeout === undefined ? {} : { auditTimeoutMs: options.timeout }),
  };
  const network = {
    ...(options.allowPrivateHosts === undefined ? {} : { allowPrivateHosts: options.allowPrivateHosts }),
    ...(options.includeExternal === undefined ? {} : { includeExternal: options.includeExternal }),
  };
  const include = csv(options.checks);
  const exclude = csv(options.excludeChecks);
  const rules = {
    ...(include === undefined ? {} : { include }),
    ...(exclude === undefined ? {} : { exclude }),
  };
  return {
    ...(options.profile === undefined ? {} : { profile: options.profile }),
    ...(Object.keys(limits).length === 0 ? {} : { limits }),
    ...(Object.keys(network).length === 0 ? {} : { network }),
    ...(Object.keys(rules).length === 0 ? {} : { rules }),
  };
}

function renderReport(report: AuditReport, format: OutputFormat, options: AuditCliOptions, io: CliIo): string {
  if (format === 'json') return formatJson(report);
  if (format === 'markdown') return formatMarkdown(report);
  if (format === 'sarif') return formatSarif(report);
  return formatTerminal(report, {
    color: options.color === false || options.output !== undefined
      ? false
      : (io.supportsColor ?? false),
    verbose: options.verbose ?? false,
  });
}

function severityFails(report: AuditReport, failOn: FindingSeverity | undefined): boolean {
  if (failOn === undefined) return false;
  const ranks: Record<FindingSeverity, number> = { error: 0, warning: 1, notice: 2 };
  return report.findings.some((item) => ranks[item.severity] <= ranks[failOn]);
}

function pathIsInside(root: string, candidate: string): boolean {
  const difference = relative(root, candidate);
  return difference === ''
    || (!isAbsolute(difference) && difference !== '..' && !difference.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`));
}

function pathsAlias(left: string, right: string): boolean {
  const resolvedLeft = resolve(left);
  const resolvedRight = resolve(right);
  if (resolvedLeft === resolvedRight) return true;
  try {
    if (realpathSync(resolvedLeft) === realpathSync(resolvedRight)) return true;
    const leftStats = statSync(resolvedLeft);
    const rightStats = statSync(resolvedRight);
    return leftStats.ino !== 0 && leftStats.dev === rightStats.dev && leftStats.ino === rightStats.ino;
  } catch {
    return false;
  }
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

async function writeReport(path: string, content: string, report: AuditReport): Promise<void> {
  const destination = resolve(path);
  let parentBoundDestination = destination;
  try {
    parentBoundDestination = join(realpathSync(dirname(destination)), basename(destination));
  } catch {
    // The write below will surface a missing or unreadable parent with its native error.
  }
  const canonicalDestination = (() => {
    try {
      return realpathSync(destination);
    } catch {
      return parentBoundDestination;
    }
  })();
  const protectsAuditTarget = report.target.mode === 'local'
    && [destination, parentBoundDestination, canonicalDestination]
      .some((candidate) => pathIsInside(report.target.value, candidate));
  try {
    if (protectsAuditTarget) await writeFile(destination, content, { encoding: 'utf8', flag: 'wx' });
    else await writeAtomic(destination, content);
  } catch (error) {
    if (protectsAuditTarget && (error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`Refusing to overwrite an existing file inside the audited target: ${destination}`, { cause: error });
    }
    throw error;
  }
}

async function readBaseline(path: string): Promise<AuditReport> {
  let parsed: unknown;
  try {
    const baselinePath = resolve(path);
    const handle = await open(
      baselinePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let source = '';
    try {
      const details = await handle.stat();
      if (!details.isFile()) throw new Error('baseline must be a regular file');
      if (details.size > MAX_BASELINE_BYTES) {
        throw new Error(`baseline exceeds the ${MAX_BASELINE_BYTES}-byte limit`);
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      while (bytes <= MAX_BASELINE_BYTES) {
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_BASELINE_BYTES - bytes + 1));
        const read = await handle.read(chunk, 0, chunk.length, null);
        if (read.bytesRead === 0) break;
        chunks.push(chunk.subarray(0, read.bytesRead));
        bytes += read.bytesRead;
        if (bytes > MAX_BASELINE_BYTES) {
          throw new Error(`baseline exceeds the ${MAX_BASELINE_BYTES}-byte limit`);
        }
      }
      source = Buffer.concat(chunks, bytes).toString('utf8');
    } finally {
      await handle.close();
    }
    parsed = JSON.parse(source) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read baseline ${path}: ${detail}`, { cause: error });
  }
  if (!isAuditReport(parsed)) throw new Error(`Baseline ${path} is not an Agentic SEO Pro 1.0.0 report`);
  return parsed;
}

function jsonError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${JSON.stringify({ error: { code: 'AUDIT_FAILED', message } }, null, 2)}\n`;
}

function detectJsonFormat(argv: readonly string[]): boolean {
  let selected: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--format') {
      selected = argv[index + 1];
      index += 1;
    } else if (argument?.startsWith('--format=')) {
      selected = argument.slice('--format='.length);
    }
  }
  return selected === 'json';
}

function addFormatOption(command: Command, choices: readonly OutputFormat[]): Command {
  return command.addOption(new Option('--format <format>', 'output format')
    .choices([...choices])
    .default('terminal'));
}

function formatRules(format: OutputFormat): string {
  const rules = allRules.map((rule) => ({
    id: rule.meta.id,
    title: rule.meta.title,
    description: rule.meta.description,
    category: rule.meta.category,
    weight: rule.meta.weight,
    supports: rule.meta.supports,
    ...(rule.meta.standard === undefined ? {} : { standard: rule.meta.standard }),
  }));
  if (format === 'json') return `${JSON.stringify(rules, null, 2)}\n`;
  if (format === 'markdown') {
    return `# Agentic SEO Pro Rules\n\n| ID | Category | Weight | Targets |\n|---|---|---:|---|\n${rules.map((rule) => `| \`${rule.id}\` | ${rule.category} | ${rule.weight} | ${rule.supports.join(', ')} |`).join('\n')}\n`;
  }
  return `${rules.map((rule) => `${rule.id.padEnd(36)} ${String(rule.weight).padStart(2)}  ${rule.title}`).join('\n')}\n`;
}

export async function runCli(argv: readonly string[], io: CliIo = processIo): Promise<number> {
  let exitCode = 0;
  let commanderStderr = '';
  const program = new Command();
  program
    .name('agentic-seo-pro')
    .description('Fast, reliable audits for AI-agent and search readiness')
    .version('0.1.0')
    .showSuggestionAfterError()
    .exitOverride()
    .configureOutput({
      writeOut: io.stdout,
      writeErr: (value) => { commanderStderr += value; },
    });

  const auditCommand = addFormatOption(program.command('audit')
    .description('audit a local directory or HTTP(S) site')
    .argument('[target]', 'directory or URL to audit', '.')
    .addOption(new Option('--profile <profile>', 'audit profile').choices(['fast', 'standard', 'deep']))
    .option('--output <path>', 'write the report to a file')
    .option('--threshold <percent>', 'minimum score percentage', boundedNumber('threshold', 0, 100))
    .addOption(new Option('--fail-on <severity>', 'fail when this severity or higher is found').choices(['error', 'warning', 'notice']))
    .option('--baseline <path>', 'compare against a previous JSON report')
    .option('--max-regression <points>', 'maximum allowed score regression', boundedNumber('max-regression', 0, 100), 0)
    .option('--checks <ids>', 'comma-separated rule IDs to include')
    .option('--exclude-checks <ids>', 'comma-separated rule IDs to exclude')
    .option('--max-pages <count>', 'maximum pages to inventory', boundedInteger('max-pages', 1, 10_000))
    .option('--concurrency <count>', 'maximum concurrent work', boundedInteger('concurrency', 1, 32))
    .option('--timeout <milliseconds>', 'overall audit deadline', boundedInteger('timeout', 1, 900_000))
    .option('--allow-private-hosts', 'allow loopback/private HTTP targets (trusted environments only)')
    .option('--include-external', 'follow cross-origin links within the crawl budget')
    .option('--verbose', 'show notice findings and remediation')
    .option('--no-color', 'disable ANSI colors'), ['terminal', 'json', 'markdown', 'sarif']);

  auditCommand.action(async (target: string, rawOptions: AuditCliOptions) => {
    if (
      rawOptions.baseline !== undefined
      && rawOptions.output !== undefined
      && pathsAlias(rawOptions.baseline, rawOptions.output)
    ) {
      throw new Error('--baseline and --output must use different files');
    }
    const report = await audit(target, cliConfig(rawOptions));
    const baseline = rawOptions.baseline ? await readBaseline(rawOptions.baseline) : undefined;
    const output = renderReport(report, rawOptions.format, rawOptions, io);
    let policyFailed = false;
    if (!report.incomplete) {
      policyFailed = rawOptions.threshold !== undefined && report.percentage < rawOptions.threshold;
      policyFailed ||= severityFails(report, rawOptions.failOn);
    }
    if (baseline) {
      const comparison = compareBaseline(report, baseline, {
        ...(rawOptions.threshold === undefined ? {} : { threshold: rawOptions.threshold }),
        ...(rawOptions.maxRegression === undefined ? {} : { maxRegression: rawOptions.maxRegression }),
      });
      policyFailed ||= !comparison.decision.passed;
    }
    if (rawOptions.output) await writeReport(rawOptions.output, output, report);
    else io.stdout(output);

    if (report.incomplete) exitCode = 2;
    else if (policyFailed) exitCode = 1;
  });

  addFormatOption(program.command('rules')
    .description('list the built-in rule catalog'), ['terminal', 'json', 'markdown'])
    .action((options: { format: OutputFormat }) => {
      io.stdout(formatRules(options.format));
    });

  addFormatOption(program.command('init')
    .description('scaffold missing agent-readiness files without overwriting existing files')
    .argument('[directory]', 'target directory', '.')
    .option('--dry-run', 'preview files without writing them'), ['terminal', 'json'])
    .action(async (directory: string, options: { format: OutputFormat; dryRun?: boolean }) => {
      const plan = await planScaffold(directory);
      const result = await applyScaffold(plan, { dryRun: options.dryRun ?? false });
      const summary = {
        root: plan.root,
        projectName: plan.projectName,
        dryRun: result.dryRun,
        files: plan.files.map((file) => ({ path: file.relativePath, action: file.action })),
        created: result.created,
        skipped: result.skipped,
      };
      if (options.format === 'json') io.stdout(`${JSON.stringify(summary, null, 2)}\n`);
      else io.stdout(`${result.dryRun ? 'Would create' : 'Created'}: ${result.planned.join(', ') || 'nothing'}\nSkipped: ${result.skipped.join(', ') || 'nothing'}\n`);
    });

  try {
    await program.parseAsync([...argv], { from: 'user' });
    return exitCode;
  } catch (error) {
    if (error instanceof CommanderError && error.exitCode === 0) return 0;
    if (detectJsonFormat(argv)) io.stderr(jsonError(error));
    else if (error instanceof CommanderError && commanderStderr) io.stderr(sanitizeTerminalText(commanderStderr));
    else io.stderr(`Error: ${sanitizeTerminalText(error instanceof Error ? error.message : String(error))}\n`);
    return 2;
  }
}

function runningDirectly(): boolean {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (runningDirectly()) {
  process.exitCode = await runCli(process.argv.slice(2));
}
