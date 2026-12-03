import { execFile } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const worker = fileURLToPath(new URL('./benchmark-worker.mjs', import.meta.url));

function percentile(sorted, ratio) {
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1);
  return sorted[Math.max(0, index)] ?? 0;
}

async function sample(pageCount) {
  const { stdout } = await execute(process.execPath, [worker, String(pageCount)], {
    maxBuffer: 1024 * 1024,
  });
  return JSON.parse(stdout);
}

async function benchmark(pageCount) {
  const samples = [];
  for (let run = 0; run < 5; run += 1) samples.push(await sample(pageCount));
  const runsMs = samples.map((result) => result.elapsedMs);
  const sorted = [...runsMs].sort((left, right) => left - right);
  return {
    pages: pageCount,
    runsMs,
    medianMs: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    peakRssMiB: Math.max(...samples.map((result) => result.rssMiB)),
  };
}

const results = [await benchmark(100), await benchmark(1_000)];
process.stdout.write(`${JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2)}\n`);

const large = results.find((result) => result.pages === 1_000);
if (large && (large.p95Ms > 2_000 || large.peakRssMiB > 256)) {
  process.stderr.write(`Benchmark gate failed: ${large.p95Ms}ms p95, ${large.peakRssMiB} MiB RSS\n`);
  process.exitCode = 1;
}
