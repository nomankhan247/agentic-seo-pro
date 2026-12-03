import colors from 'picocolors';

import type { AuditReport, Finding, FindingSeverity } from '../types.js';

export interface TerminalOptions {
  color?: boolean;
  verbose?: boolean;
}

export function formatJson(report: AuditReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function escapeMarkdown(value: string): string {
  return sanitizeTerminalText(value.replaceAll(/\r?\n/gu, ' '))
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll(/([\\[\]()`*_{}#+!])/gu, '\\$1')
    .replaceAll('|', '\\|');
}

function inlineCode(value: string): string {
  const escaped = sanitizeTerminalText(value.replaceAll(/\r?\n/gu, ' '))
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  const longest = Math.max(0, ...[...escaped.matchAll(/`+/gu)].map((match) => match[0].length));
  const fence = '`'.repeat(longest + 1);
  const padding = escaped.startsWith('`') || escaped.endsWith('`') ? ' ' : '';
  return `${fence}${padding}${escaped}${padding}${fence}`;
}

export function sanitizeTerminalText(value: string): string {
  let sanitized = '';
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    sanitized += codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)
      ? `\\u{${codePoint.toString(16).padStart(2, '0')}}`
      : character;
  }
  return sanitized;
}

function locationLabel(finding: Finding): string {
  const base = finding.location?.path ?? finding.location?.url;
  if (!base) return '';
  const line = finding.location?.line;
  return line === undefined ? base : `${base}:${line}`;
}

export function formatMarkdown(report: AuditReport): string {
  const lines = [
    '# Agentic SEO Pro Audit',
    '',
    `- **Target:** ${inlineCode(report.target.value)}`,
    `- **Profile:** ${report.profile}`,
    `- **Score:** **${report.grade} ${report.percentage}%** (${report.score}/${report.maxScore})`,
    `- **Status:** ${report.incomplete ? 'Incomplete because some evidence or checks were unavailable or truncated' : 'Complete'}`,
    `- **Duration:** ${Math.round(report.durationMs)} ms`,
    '',
    '## Category scores',
    '',
    '| Category | Score | Passed | Failed | Skipped | Errors |',
    '|---|---:|---:|---:|---:|---:|',
    ...report.categories.map((category) => `| ${category.category} | ${category.percentage}% (${category.score}/${category.maxScore}) | ${category.passed} | ${category.failed} | ${category.skipped} | ${category.errored} |`),
    '',
    '## Findings',
    '',
  ];

  if (report.findings.length === 0) {
    lines.push('No findings.');
  } else {
    for (const item of report.findings) {
      const location = locationLabel(item);
      lines.push(`### ${item.severity.toUpperCase()}: ${escapeMarkdown(item.message)}`);
      lines.push('');
      lines.push(`- **Rule:** ${inlineCode(item.ruleId ?? 'unknown')}`);
      lines.push(`- **Finding ID:** ${inlineCode(item.id)}`);
      lines.push(`- **Confidence:** ${item.confidence}`);
      if (location) lines.push(`- **Location:** ${inlineCode(location)}`);
      if (item.evidence) lines.push(`- **Evidence:** ${escapeMarkdown(item.evidence)}`);
      if (item.remediation) lines.push(`- **Fix:** ${escapeMarkdown(item.remediation)}`);
      lines.push('');
    }
  }

  lines.push('## Inventory', '');
  lines.push(`Read ${report.inventory.filesRead ?? 0} files and made ${report.inventory.requests ?? 0} requests (${report.inventory.bytesRead ?? 0} bytes).`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function sarifLevel(severity: FindingSeverity): 'error' | 'warning' | 'note' {
  if (severity === 'error') return 'error';
  if (severity === 'warning') return 'warning';
  return 'note';
}

function sarifLocations(item: Finding): unknown[] {
  let uri: string | undefined;
  if (item.location?.path !== undefined) {
    uri = item.location.path.split('/').map((segment) => encodeURIComponent(segment)).join('/');
  } else if (item.location?.url !== undefined) {
    try {
      uri = new URL(item.location.url).href;
    } catch {
      uri = undefined;
    }
  }
  if (!uri) return [];
  const line = item.location?.line;
  const column = item.location?.column;
  const region = line === undefined || !Number.isSafeInteger(line) || line <= 0
    ? undefined
    : {
        startLine: line,
        ...(column === undefined || !Number.isSafeInteger(column) || column <= 0
          ? {}
          : { startColumn: column }),
      };
  return [{
    physicalLocation: {
      artifactLocation: { uri },
      ...(region === undefined ? {} : { region }),
    },
  }];
}

export function formatSarif(report: AuditReport): string {
  const rules = report.results.map((result) => ({
    id: result.ruleId,
    name: result.title.replaceAll(/[^A-Za-z0-9]+/g, ''),
    shortDescription: { text: result.title },
    fullDescription: { text: result.description },
    help: { text: result.description },
    properties: {
      category: result.category,
      precision: 'high',
    },
  }));
  if (report.findings.some((item) => item.ruleId === 'inventory/acquisition')) {
    rules.push({
      id: 'inventory/acquisition',
      name: 'InventoryAcquisition',
      shortDescription: { text: 'Inventory acquisition' },
      fullDescription: { text: 'Reports bounded filesystem and HTTP acquisition failures or coverage limits.' },
      help: { text: 'Resolve acquisition errors or increase explicit audit limits before relying on the score.' },
      properties: {
        category: 'crawlability',
        precision: 'high',
      },
    });
  }

  const results = report.findings.map((item) => ({
    ruleId: item.ruleId ?? 'unknown',
    level: sarifLevel(item.severity),
    message: { text: item.message },
    locations: sarifLocations(item),
    partialFingerprints: {
      findingId: item.id,
    },
    properties: {
      confidence: item.confidence,
      ...(item.evidence === undefined ? {} : { evidence: item.evidence }),
      ...(item.remediation === undefined ? {} : { remediation: item.remediation }),
    },
  }));

  return `${JSON.stringify({
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'Agentic SEO Pro',
          semanticVersion: '0.1.0',
          informationUri: 'https://github.com/nomankhan247/agentic-seo-pro',
          rules,
        },
      },
      automationDetails: { id: `agentic-seo-pro/${report.profile}` },
      results,
      properties: {
        reportSchemaVersion: report.schemaVersion,
        score: report.score,
        maxScore: report.maxScore,
        percentage: report.percentage,
        incomplete: report.incomplete,
      },
    }],
  }, null, 2)}\n`;
}

function progressBar(percentage: number, width = 28): string {
  const filled = Math.round((Math.max(0, Math.min(100, percentage)) / 100) * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

export function formatTerminal(report: AuditReport, options: TerminalOptions = {}): string {
  const palette = colors.createColors(options.color ?? colors.isColorSupported);
  const gradeColor = report.percentage >= 90
    ? palette.green
    : report.percentage >= 75
      ? palette.cyan
      : report.percentage >= 60
        ? palette.yellow
        : palette.red;
  const lines = [
    '',
    palette.bold('Agentic SEO Pro'),
    palette.dim(sanitizeTerminalText(report.target.value)),
    '',
    `${gradeColor(progressBar(report.percentage))}  ${gradeColor(palette.bold(`${report.grade} ${report.percentage}%`))}  ${palette.dim(`${report.score}/${report.maxScore}`)}`,
    '',
  ];

  for (const category of report.categories) {
    const icon = category.percentage >= 75 ? palette.green('✓') : palette.yellow('△');
    lines.push(`${icon} ${category.category.padEnd(14)} ${String(category.percentage).padStart(3)}%  ${category.score}/${category.maxScore}`);
  }

  if (report.findings.length > 0) {
    lines.push('', palette.bold(`Findings (${report.findings.length})`));
    const visible = options.verbose ? report.findings : report.findings.filter((item) => item.severity !== 'notice');
    for (const item of visible) {
      const icon = item.severity === 'error' ? palette.red('✗') : item.severity === 'warning' ? palette.yellow('△') : palette.blue('i');
      lines.push(`${icon} ${palette.dim(`[${sanitizeTerminalText(item.ruleId ?? 'unknown')}]`)} ${sanitizeTerminalText(item.message)}`);
      if (options.verbose && item.remediation) lines.push(`  ${palette.dim(`Fix: ${sanitizeTerminalText(item.remediation)}`)}`);
    }
  }

  lines.push('');
  lines.push([
    palette.green(`${report.summary.passed} passed`),
    palette.yellow(`${report.summary.failed} failed`),
    palette.dim(`${report.summary.skipped} skipped`),
    report.summary.errored > 0 ? palette.red(`${report.summary.errored} errors`) : palette.dim('0 errors'),
  ].join(palette.dim(' · ')));
  lines.push(palette.dim(`${Math.round(report.durationMs)} ms · ${report.inventory.filesRead ?? 0} files · ${report.inventory.requests ?? 0} requests`));
  if (report.incomplete) {
    lines.push(palette.red('Audit incomplete: some evidence or checks were unavailable or truncated.'));
  }
  lines.push('');
  return lines.join('\n');
}
