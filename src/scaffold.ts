import { Buffer } from 'node:buffer';
import { constants } from 'node:fs';
import { access, mkdir, open, stat, writeFile } from 'node:fs/promises';
import { basename, resolve, sep } from 'node:path';

export type ScaffoldAction = 'create' | 'skip';

export interface ScaffoldFilePlan {
  relativePath: string;
  action: ScaffoldAction;
  content: string;
}

export interface ScaffoldPlan {
  root: string;
  projectName: string;
  files: ScaffoldFilePlan[];
}

export interface ApplyScaffoldOptions {
  dryRun?: boolean;
}

export interface ApplyScaffoldResult {
  dryRun: boolean;
  planned: string[];
  created: string[];
  skipped: string[];
}

interface ProjectMetadata {
  name: string;
  scripts: Record<string, string>;
}

const FILE_ORDER = [
  '.agentic-seo.json',
  'AGENTS.md',
  'agent-permissions.json',
  'llms.txt',
  'skill.md',
] as const;

const MAX_PACKAGE_BYTES = 2 * 1024 * 1024;

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function safeSkillName(projectName: string): string {
  const unscoped = projectName.includes('/') ? projectName.slice(projectName.lastIndexOf('/') + 1) : projectName;
  const normalized = unscoped
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return normalized || 'project-docs';
}

function safeDisplayName(value: string): string {
  const normalized = value
    .normalize('NFKC')
    .replace(/\p{C}+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return Array.from(normalized).slice(0, 120).join('') || 'Project';
}

function markdownInline(value: string): string {
  return value.replace(/([\\`*_[\]()<>])/gu, '\\$1');
}

async function readPackageSource(packagePath: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(
      packagePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const details = await handle.stat();
    if (!details.isFile()) throw new Error('package.json must be a regular file');
    if (details.size > MAX_PACKAGE_BYTES) {
      throw new Error(`package.json exceeds the ${MAX_PACKAGE_BYTES}-byte metadata limit`);
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    while (bytes <= MAX_PACKAGE_BYTES) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_PACKAGE_BYTES - bytes + 1));
      const read = await handle.read(chunk, 0, chunk.length, null);
      if (read.bytesRead === 0) break;
      chunks.push(chunk.subarray(0, read.bytesRead));
      bytes += read.bytesRead;
      if (bytes > MAX_PACKAGE_BYTES) {
        throw new Error(`package.json exceeds the ${MAX_PACKAGE_BYTES}-byte metadata limit`);
      }
    }
    return Buffer.concat(chunks, bytes).toString('utf8');
  } finally {
    await handle.close();
  }
}

async function readProjectMetadata(root: string): Promise<ProjectMetadata> {
  const packagePath = resolve(root, 'package.json');
  let parsed: unknown;
  try {
    const source = await readPackageSource(packagePath);
    if (source === null) return { name: safeDisplayName(basename(root)), scripts: {} };
    parsed = JSON.parse(source) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid package.json at ${packagePath}: ${detail}`, { cause: error });
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid package.json at ${packagePath}: expected a JSON object.`);
  }
  const record = parsed as Record<string, unknown>;
  const name = safeDisplayName(
    typeof record.name === 'string' && record.name.trim() ? record.name : basename(root),
  );
  const scripts: Record<string, string> = {};
  if (record.scripts && typeof record.scripts === 'object' && !Array.isArray(record.scripts)) {
    for (const [key, value] of Object.entries(record.scripts as Record<string, unknown>)) {
      if (typeof value === 'string') scripts[key] = value;
    }
  }
  return { name, scripts };
}

function developmentCommands(scripts: Record<string, string>): string {
  const preferred = ['build', 'test', 'lint', 'typecheck', 'bench', 'dev'];
  const lines = preferred
    .filter((name) => Object.hasOwn(scripts, name))
    .map((name) => `- \`npm run ${name}\` - Project ${name} command`);
  return lines.length > 0 ? lines.join('\n') : '- Review `package.json` or project documentation for available commands.';
}

function templates(metadata: ProjectMetadata): Record<(typeof FILE_ORDER)[number], string> {
  const name = metadata.name;
  const markdownName = markdownInline(name);
  const skillName = safeSkillName(name);

  return {
    '.agentic-seo.json': `${JSON.stringify({
      profile: 'standard',
      network: {
        allowPrivateHosts: false,
        includeExternal: false,
      },
      ignore: [
        '**/node_modules/**',
        '**/.git/**',
        '**/coverage/**',
      ],
    }, null, 2)}\n`,
    'AGENTS.md': `# ${markdownName} - Agent Instructions

## Project Overview

Describe the project's purpose, primary users, and important constraints here.

## Project Structure

- Document the source, test, build, and documentation directories.
- Identify the files an agent should read before making changes.

## Development Commands

${developmentCommands(metadata.scripts)}

## Working Rules

- Preserve existing behavior unless the task explicitly changes it.
- Add or update tests when behavior changes.
- Keep credentials and other private values out of the repository.
`,
    'agent-permissions.json': `${JSON.stringify({
      version: '1.0',
      description: `Read-only public documentation policy for ${name}`,
      interactions: {
        read: {
          allowed: true,
          paths: ['/'],
        },
        write: {
          allowed: false,
        },
      },
    }, null, 2)}\n`,
    'llms.txt': `# ${markdownName}

> Add a concise description of this project and when an agent should use its documentation.

## Start Here

- Add the most important setup or overview document.

## Reference

- Add stable links to API, configuration, and troubleshooting documentation.
`,
    'skill.md': `---
name: ${JSON.stringify(skillName)}
description: ${JSON.stringify(`Agent-readable project guidance for ${name}`)}
---

## What this project supports

- Describe the project's primary capabilities.
- Name the tasks an agent can safely complete.

## Required inputs

- List only inputs that are safe to document publicly.

## Constraints

- Document operational, compatibility, and rate limits.

## Key documentation

- Add links to the quick start, reference, and troubleshooting guides.
`,
  };
}

async function validateRoot(root: string): Promise<string> {
  const absolute = resolve(root);
  try {
    const details = await stat(absolute);
    if (!details.isDirectory()) throw new Error('not a directory');
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code)
      : '';
    if (code !== 'ENOENT') {
      throw new Error(`Scaffold target must be a directory: ${absolute}`, { cause: error });
    }
  }
  return absolute;
}

export async function planScaffold(root: string): Promise<ScaffoldPlan> {
  const absoluteRoot = await validateRoot(root);
  const metadata = await readProjectMetadata(absoluteRoot);
  const contentByFile = templates(metadata);
  const files: ScaffoldFilePlan[] = [];

  for (const relativePath of FILE_ORDER) {
    files.push({
      relativePath,
      action: await pathExists(resolve(absoluteRoot, relativePath)) ? 'skip' : 'create',
      content: contentByFile[relativePath],
    });
  }

  return { root: absoluteRoot, projectName: metadata.name, files };
}

function safeDestination(root: string, relativePath: string): string {
  const destination = resolve(root, relativePath);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!destination.startsWith(prefix) || relativePath.includes('/') || relativePath.includes('\\')) {
    throw new Error(`Unsafe scaffold path: ${relativePath}`);
  }
  return destination;
}

function errorCode(error: unknown): string | null {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code)
    : null;
}

export async function applyScaffold(
  plan: ScaffoldPlan,
  options: ApplyScaffoldOptions = {},
): Promise<ApplyScaffoldResult> {
  const dryRun = options.dryRun ?? false;
  const planned = plan.files
    .filter((file) => file.action === 'create')
    .map((file) => file.relativePath);
  const created: string[] = [];
  const skipped: string[] = [];

  if (dryRun) {
    skipped.push(...plan.files.filter((file) => file.action === 'skip').map((file) => file.relativePath));
    return { dryRun, planned, created, skipped };
  }

  const root = await validateRoot(plan.root);
  await mkdir(root, { recursive: true });

  for (const file of plan.files) {
    const destination = safeDestination(root, file.relativePath);
    if (file.action === 'skip') {
      skipped.push(file.relativePath);
      continue;
    }
    try {
      await writeFile(destination, file.content, { encoding: 'utf8', flag: 'wx', mode: 0o644 });
      created.push(file.relativePath);
    } catch (error) {
      if (errorCode(error) === 'EEXIST') {
        skipped.push(file.relativePath);
        continue;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not create ${file.relativePath}: ${detail}`, { cause: error });
    }
  }

  return { dryRun, planned, created, skipped };
}
