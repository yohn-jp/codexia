import { execFileSync } from 'node:child_process';
import { open, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath || process.argv.length !== 4) {
  throw new Error('Usage: node scripts/performance/repowise-benchmark.mjs <core-report.json> <evidence.json>');
}

const sourcePath = 'packages/core/src/core-store.ts';
const methodSeries = [
  ['snapshot.current.warm', 'readTreeSnapshot'],
  ['snapshot.scene.current', 'readSceneSnapshot'],
  ['snapshot.pinned.warm', 'readTreeSnapshot'],
  ['snapshot.scene.pinned', 'readSceneSnapshot'],
  ['literal.search', 'searchSnapshot'],
  ['writing.statistics', 'writingStatsSnapshot'],
  ['mutation.snapshot.prepare', 'readSceneSnapshot'],
  ['proposal.create', 'propose'],
  ['proposal.approval', 'approve'],
  ['operation.apply.receipt', 'apply'],
  ['application.receipt.replay', 'apply'],
];

function finite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a finite non-negative number`);
  }
  return value;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function summarize(values) {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return {
    median: median(values),
    mean,
    min: Math.min(...values),
    max: Math.max(...values),
    stddev: Math.sqrt(variance),
  };
}

const report = JSON.parse(await readFile(resolve(inputPath), 'utf8'));
if (report.status !== 'complete' || report.profile !== 'core' || report.workload !== 'all') {
  throw new Error('Expected one complete Core all-workloads performance report');
}
const source = report.harness?.source;
if (!source || !/^[0-9a-f]{40}$/iu.test(source.commit ?? '')) {
  throw new Error('Core report has no full measured commit SHA');
}
const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (source.commit !== head) {
  throw new Error(`Measured commit ${source.commit} does not match checkout HEAD ${head}`);
}
if (source.clean !== true || source.status !== '') {
  throw new Error('Runtime evidence requires a clean source checkout');
}

const sourceText = await readFile(resolve(sourcePath), 'utf8');
const lines = sourceText.split(/\r?\n/u);
const classDeclarations = lines.flatMap((line, index) => (/^export\s+class\s+CoreStore\b/u.test(line) ? [index] : []));
if (classDeclarations.length !== 1) throw new Error('Could not verify one CoreStore source declaration');
const harnessText = await readFile(resolve('scripts/performance/core.mjs'), 'utf8');

function methodLine(method) {
  const escaped = method.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const declaration = new RegExp(`^\\s*async\\s+${escaped}\\s*\\(`, 'u');
  const matches = lines.flatMap((line, index) => (declaration.test(line) ? [index] : []));
  if (matches.length !== 1 || matches[0] <= classDeclarations[0]) {
    throw new Error(`Could not verify one CoreStore.${method} declaration in ${sourcePath}`);
  }
  return matches[0] + 1;
}

function verifyDirectHarnessCall(sampleName, method) {
  const sample = sampleName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const methodName = method.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const directCall = new RegExp(
    `sample\\(\\s*['\"]${sample}['\"]\\s*,\\s*\\(\\)\\s*=>\\s*(?:store|fixture\\.store)\\.${methodName}\\s*\\(`,
    'u',
  );
  if (!directCall.test(harnessText)) {
    throw new Error(`Could not verify that ${sampleName} directly times CoreStore.${method}`);
  }
}

const expectedRounds = report.conditions?.repeats;
if (!Number.isInteger(expectedRounds) || expectedRounds < 5) {
  throw new Error('Expected at least five repeated Core measurements per benchmark');
}

const benchmarks = [];
let includedSamples = 0;
for (const [sampleName, method] of methodSeries) {
  verifyDirectHarnessCall(sampleName, method);
  const samples = report.samples.filter(sample => sample.name === sampleName);
  if (samples.length !== expectedRounds) {
    throw new Error(`${sampleName} has ${samples.length} samples; expected ${expectedRounds}`);
  }
  if (samples.some(sample => sample.status !== 'complete')) {
    throw new Error(`${sampleName} contains an incomplete sample`);
  }
  const values = samples.map(sample => finite(sample.appWallMs, `${sampleName}.appWallMs`));
  benchmarks.push({
    name: `CoreStore.${method}: ${sampleName}`,
    path: sourcePath,
    function: `packages.core.src.core-store.CoreStore.${method}`,
    line: methodLine(method),
    exact: true,
    unit: 'ms',
    lower_is_better: true,
    ...summarize(values),
    rounds: values.length,
    iterations: 1,
  });
  includedSamples += values.length;
}

const document = {
  format: 'repowise-evidence-v1',
  kind: 'benchmark',
  commit_sha: source.commit,
  dirty: false,
  tool: { name: 'codexia-core-harness', version: String(report.schemaVersion) },
  benchmarks,
  skipped: { harness_samples_not_exported: report.samples.length - includedSamples },
};

const destination = resolve(outputPath);
const handle = await open(destination, 'wx', 0o600);
try {
  await handle.writeFile(`${JSON.stringify(document, null, 2)}\n`);
} finally {
  await handle.close();
}
console.log(`Wrote ${benchmarks.length} Repowise v1 benchmark series from ${includedSamples} of ${report.samples.length} Core samples.`);
