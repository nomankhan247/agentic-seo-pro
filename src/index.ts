import { resolve as resolvePath } from 'node:path';

import {
  ConfigError,
  loadConfigFromDirectory,
  mergeConfigInputs,
  resolveConfig,
  type AuditConfigInput,
} from './config.js';
import { runRules } from './engine/index.js';
import { buildHttpInventory } from './inventory/http.js';
import { buildLocalInventory } from './inventory/local.js';
import { allRules } from './rules/index.js';
import type { AuditConfig, AuditReport, AuditTarget, Rule } from './types.js';

export type AuditOptions = AuditConfigInput & {
  cwd?: string;
  signal?: AbortSignal;
};

function targetFrom(value: string | URL, cwd: string): AuditTarget {
  if (value instanceof URL) {
    if (value.protocol !== 'http:' && value.protocol !== 'https:') {
      throw new TypeError(`Unsupported audit target protocol: ${value.protocol}`);
    }
    return { mode: 'http', value: value.href };
  }

  const target = value.trim();
  if (!target) throw new TypeError('Audit target cannot be empty');
  if (/^https?:\/\//iu.test(target)) {
    const url = new URL(target);
    return { mode: 'http', value: url.href };
  }
  if (/^[a-z][a-z\d+.-]*:\/\//iu.test(target)) {
    throw new TypeError(`Unsupported audit target protocol: ${target.split(':', 1)[0] ?? 'unknown'}`);
  }
  return { mode: 'local', value: resolvePath(cwd, target) };
}

function selectRules(config: AuditConfig): Rule[] {
  const known = new Set(allRules.map((rule) => rule.meta.id));
  const requested = [...config.rules.include, ...config.rules.exclude];
  const unknown = [...new Set(requested.filter((id) => !known.has(id)))].sort();
  if (unknown.length > 0) {
    throw new ConfigError(`Unknown rule ID${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}`);
  }

  const included = config.rules.include.length === 0
    ? [...allRules]
    : allRules.filter((rule) => config.rules.include.includes(rule.meta.id));
  const excluded = new Set(config.rules.exclude);
  const selected = included.filter((rule) => !excluded.has(rule.meta.id));
  if (selected.length === 0) throw new ConfigError('No audit rules are selected');
  return selected;
}

function abortError(signal: AbortSignal, timeoutMs: number): Error {
  const timedOut = signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError';
  const error = new Error(timedOut
    ? `Audit deadline exceeded after ${timeoutMs}ms`
    : `Audit aborted${signal.reason instanceof Error ? `: ${signal.reason.message}` : ''}`);
  error.name = timedOut ? 'TimeoutError' : 'AbortError';
  return error;
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal, timeoutMs));

  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError(signal, timeoutMs));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function localTotalByteLimit(config: AuditConfig): number {
  const theoretical = config.limits.maxFileBytes * config.limits.maxFiles;
  return Math.min(theoretical, 256_000_000);
}

export async function audit(
  value: string | URL = '.',
  options: AuditOptions = {},
): Promise<AuditReport> {
  const started = performance.now();
  const { cwd = process.cwd(), signal: callerSignal, ...explicitConfig } = options;
  const target = targetFrom(value, cwd);
  const configDirectory = target.mode === 'local' ? target.value : resolvePath(cwd);
  const bootstrapDeadline = AbortSignal.timeout(30_000);
  const bootstrapSignal = callerSignal === undefined
    ? bootstrapDeadline
    : AbortSignal.any([callerSignal, bootstrapDeadline]);
  if (bootstrapSignal.aborted) throw abortError(bootstrapSignal, 30_000);
  const projectConfig = await loadConfigFromDirectory(configDirectory, bootstrapSignal);
  const config = resolveConfig(mergeConfigInputs(projectConfig, explicitConfig));
  const rules = selectRules(config);
  if (!rules.some((rule) => rule.meta.supports.includes(target.mode))) {
    throw new ConfigError(`No selected audit rules support ${target.mode} targets`);
  }
  const deadlineSignal = AbortSignal.timeout(config.limits.auditTimeoutMs);
  const signal = callerSignal === undefined
    ? deadlineSignal
    : AbortSignal.any([callerSignal, deadlineSignal]);

  if (signal.aborted) throw abortError(signal, config.limits.auditTimeoutMs);

  return withAbort((async () => {
    signal.throwIfAborted();
    const inventory = target.mode === 'http'
      ? await buildHttpInventory(target.value, config, { signal })
      : await buildLocalInventory(target.value, {
          ignore: config.ignore,
          signal,
          limits: {
            maxEntries: config.limits.maxEntries,
            maxFiles: config.limits.maxFiles,
            maxPages: config.limits.maxPages,
            maxFileBytes: config.limits.maxFileBytes,
            maxTotalBytes: localTotalByteLimit(config),
          },
        });
    signal.throwIfAborted();
    const report = await runRules(rules, { inventory, config, signal }, {
      concurrency: config.limits.concurrency,
      signal,
    });
    return {
      ...report,
      durationMs: Math.max(0, Math.round((performance.now() - started) * 100) / 100),
    };
  })(), signal, config.limits.auditTimeoutMs);
}

export {
  ConfigError,
  allRules,
  buildHttpInventory,
  buildLocalInventory,
  loadConfigFromDirectory,
  mergeConfigInputs,
  resolveConfig,
};
export { getGrade, runRules } from './engine/index.js';
export { getRule } from './rules/index.js';
export { formatJson, formatMarkdown, formatSarif, formatTerminal } from './reporters/index.js';
export type { AuditConfigInput } from './config.js';
export type * from './types.js';
