import { z } from 'zod';
import { Buffer } from 'node:buffer';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

import type { AuditConfig, AuditLimits, AuditProfile } from './types.js';

const DEFAULT_IGNORE = [
  '**/node_modules/**',
  '**/.git/**',
  '**/.next/cache/**',
  '**/coverage/**',
  '**/dist/**',
];

interface ProfileDefaults {
  limits: AuditLimits;
}

export const CONFIG_PROFILES: Readonly<Record<AuditProfile, ProfileDefaults>> = Object.freeze({
  fast: {
    limits: {
      maxEntries: 5_000,
      maxPages: 25,
      maxDepth: 1,
      maxFiles: 500,
      maxFileBytes: 1_000_000,
      maxResponseBytes: 2_000_000,
      maxTotalResponseBytes: 32_000_000,
      requestTimeoutMs: 5_000,
      auditTimeoutMs: 30_000,
      concurrency: 8,
      perHostConcurrency: 4,
      retries: 1,
      maxRedirects: 4,
    },
  },
  standard: {
    limits: {
      maxEntries: 50_000,
      maxPages: 100,
      maxDepth: 2,
      maxFiles: 5_000,
      maxFileBytes: 2_000_000,
      maxResponseBytes: 3_000_000,
      maxTotalResponseBytes: 64_000_000,
      requestTimeoutMs: 8_000,
      auditTimeoutMs: 60_000,
      concurrency: 8,
      perHostConcurrency: 4,
      retries: 2,
      maxRedirects: 5,
    },
  },
  deep: {
    limits: {
      maxEntries: 200_000,
      maxPages: 500,
      maxDepth: 3,
      maxFiles: 20_000,
      maxFileBytes: 4_000_000,
      maxResponseBytes: 5_000_000,
      maxTotalResponseBytes: 128_000_000,
      requestTimeoutMs: 10_000,
      auditTimeoutMs: 120_000,
      concurrency: 12,
      perHostConcurrency: 4,
      retries: 2,
      maxRedirects: 8,
    },
  },
});

const boundedInteger = (name: string, maximum: number) => z
  .number({ error: `${name} must be a number` })
  .int(`${name} must be an integer`)
  .min(1, `${name} must be at least 1`)
  .max(maximum, `${name} must be at most ${maximum}`);

const nonNegativeInteger = (name: string, maximum: number) => z
  .number({ error: `${name} must be a number` })
  .int(`${name} must be an integer`)
  .min(0, `${name} cannot be negative`)
  .max(maximum, `${name} must be at most ${maximum}`);

const limitsSchema = z.object({
  maxEntries: boundedInteger('maxEntries', 250_000).optional(),
  maxPages: boundedInteger('maxPages', 10_000).optional(),
  maxDepth: nonNegativeInteger('maxDepth', 20).optional(),
  maxFiles: boundedInteger('maxFiles', 100_000).optional(),
  maxFileBytes: boundedInteger('maxFileBytes', 5_000_000).optional(),
  maxResponseBytes: boundedInteger('maxResponseBytes', 5_000_000).optional(),
  maxTotalResponseBytes: boundedInteger('maxTotalResponseBytes', 256_000_000).optional(),
  requestTimeoutMs: boundedInteger('requestTimeoutMs', 300_000).optional(),
  auditTimeoutMs: boundedInteger('auditTimeoutMs', 900_000).optional(),
  concurrency: boundedInteger('concurrency', 32).optional(),
  perHostConcurrency: boundedInteger('perHostConcurrency', 16).optional(),
  retries: nonNegativeInteger('retries', 5).optional(),
  maxRedirects: nonNegativeInteger('maxRedirects', 10).optional(),
}).strict();

const networkSchema = z.object({
  allowPrivateHosts: z.boolean().optional(),
  includeExternal: z.boolean().optional(),
  userAgent: z.string().trim().min(1).max(256).optional(),
}).strict();

const rulesSchema = z.object({
  include: z.array(z.string().trim().min(1)).max(256).optional(),
  exclude: z.array(z.string().trim().min(1)).max(256).optional(),
}).strict();

const configInputSchema = z.object({
  profile: z.enum(['fast', 'standard', 'deep']).optional(),
  limits: limitsSchema.optional(),
  network: networkSchema.optional(),
  ignore: z.array(z.string().trim().min(1).max(512)).max(256).optional(),
  rules: rulesSchema.optional(),
}).strict();

export type AuditConfigInput = z.input<typeof configInputSchema>;

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

function describeConfigError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : 'configuration';
      return `${path}: ${issue.message}`;
    })
    .join('; ');
}

export function validateConfigInput(input: unknown): AuditConfigInput {
  const parsed = configInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new ConfigError(`Invalid configuration: ${describeConfigError(parsed.error)}`);
  }
  return parsed.data;
}

function mergeNested<T extends Record<string, unknown>>(
  base: T | undefined,
  override: T | undefined,
): T | undefined {
  if (base === undefined && override === undefined) return undefined;
  return { ...(base ?? {} as T), ...(override ?? {} as T) };
}

export function mergeConfigInputs(
  base: AuditConfigInput = {},
  override: AuditConfigInput = {},
): AuditConfigInput {
  const merged = {
    ...base,
    ...override,
    limits: mergeNested(base.limits, override.limits),
    network: mergeNested(base.network, override.network),
    rules: mergeNested(base.rules, override.rules),
  };

  return validateConfigInput(Object.fromEntries(
    Object.entries(merged).filter((entry) => entry[1] !== undefined),
  ));
}

interface JsonReadResult {
  exists: boolean;
  value?: unknown;
}

const MAX_CONFIG_BYTES = 2 * 1024 * 1024;

async function readJson(path: string, label: string, signal?: AbortSignal): Promise<JsonReadResult> {
  try {
    signal?.throwIfAborted();
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let source = '';
    try {
      const details = await handle.stat();
      if (!details.isFile()) throw new ConfigError(`${label} must be a regular file`);
      if (details.size > MAX_CONFIG_BYTES) {
        throw new ConfigError(`${label} exceeds the ${MAX_CONFIG_BYTES}-byte configuration limit`);
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      while (bytes <= MAX_CONFIG_BYTES) {
        signal?.throwIfAborted();
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_CONFIG_BYTES - bytes + 1));
        const read = await handle.read(chunk, 0, chunk.length, null);
        if (read.bytesRead === 0) break;
        chunks.push(chunk.subarray(0, read.bytesRead));
        bytes += read.bytesRead;
        if (bytes > MAX_CONFIG_BYTES) {
          throw new ConfigError(`${label} exceeds the ${MAX_CONFIG_BYTES}-byte configuration limit`);
        }
      }
      source = Buffer.concat(chunks, bytes).toString('utf8');
    } finally {
      await handle.close();
    }
    try {
      return { exists: true, value: JSON.parse(source) as unknown };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ConfigError(`Could not parse ${label} as JSON: ${message}`);
    }
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false };
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Could not read ${label}: ${message}`);
  }
}

export async function loadConfigFromDirectory(
  directory: string,
  signal?: AbortSignal,
): Promise<AuditConfigInput> {
  const dedicated = await readJson(join(directory, '.agentic-seo.json'), '.agentic-seo.json', signal);
  if (dedicated.exists) return validateConfigInput(dedicated.value);

  const packageFile = await readJson(join(directory, 'package.json'), 'package.json', signal);
  if (!packageFile.exists) return {};
  if (typeof packageFile.value !== 'object' || packageFile.value === null || Array.isArray(packageFile.value)) {
    throw new ConfigError('Invalid package.json: the root value must be an object');
  }
  const packageConfig = (packageFile.value as Record<string, unknown>).agenticSeo;
  return packageConfig === undefined ? {} : validateConfigInput(packageConfig);
}

export function resolveConfig(input: unknown = {}): AuditConfig {
  const data = validateConfigInput(input);

  const profile = data.profile ?? 'standard';
  const profileLimits = CONFIG_PROFILES[profile].limits;
  const limitOverrides = Object.fromEntries(
    Object.entries(data.limits ?? {}).filter((entry) => entry[1] !== undefined),
  ) as Partial<AuditLimits>;

  const limits = { ...profileLimits, ...limitOverrides };
  if (limits.concurrency * limits.maxResponseBytes > 64_000_000) {
    throw new ConfigError('Invalid configuration: concurrency × maxResponseBytes must not exceed 64000000 in-flight bytes');
  }

  return {
    profile,
    limits,
    network: {
      allowPrivateHosts: data.network?.allowPrivateHosts ?? false,
      includeExternal: data.network?.includeExternal ?? false,
      userAgent: data.network?.userAgent ?? 'agentic-seo-pro/0.1',
    },
    ignore: [...(data.ignore ?? DEFAULT_IGNORE)],
    rules: {
      include: [...(data.rules?.include ?? [])],
      exclude: [...(data.rules?.exclude ?? [])],
    },
  };
}
