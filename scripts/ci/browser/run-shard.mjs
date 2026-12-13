#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withBrowserFixture } from './fixture.mjs';
import { buildBrowserTestArguments, resolveBrowserShard, resolveBrowserTestCli } from './shards.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));

function parseArguments(args) {
  let profile;
  let suite;
  let prebuilt = false;
  let ciFixture = false;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === '--prebuilt') {
      if (prebuilt) throw new Error('--prebuilt may only be specified once');
      prebuilt = true;
      continue;
    }
    if (flag === '--ci-fixture') {
      if (ciFixture) throw new Error('--ci-fixture may only be specified once');
      ciFixture = true;
      continue;
    }
    if (flag !== '--profile' && flag !== '--suite') throw new Error(`Unknown browser shard argument: ${flag}`);
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
    if (flag === '--profile') {
      if (profile) throw new Error('--profile may only be specified once');
      profile = value;
    } else {
      if (suite) throw new Error('--suite may only be specified once');
      suite = value;
    }
    index += 1;
  }
  if (!profile || !suite)
    throw new Error(
      'Usage: node scripts/ci/browser/run-shard.mjs --profile <core|full> --suite <browser-shard> [--prebuilt] [--ci-fixture]',
    );
  return { profile, suite, prebuilt, ciFixture };
}

function run(command, args, env) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`${command} ${args.join(' ')} terminated by ${result.signal}`);
  return result.status ?? 1;
}

async function runShard(shard, prebuilt, fixtureSettings = {}) {
  const { profile } = shard;
  const reportDirectory = process.env.CODEXIA_CI_REPORT_DIR
    ? path.resolve(process.env.CODEXIA_CI_REPORT_DIR)
    : path.resolve(root, 'tests/e2e/test-results');
  const coverageFile = path.join(reportDirectory, 'browser-coverage.json');
  await mkdir(reportDirectory, { recursive: true });
  await rm(coverageFile, { force: true });

  const env = {
    ...process.env,
    ...fixtureSettings,
    CODEXIA_PROFILE: profile,
    CODEXIA_E2E_PROFILE: profile,
    CODEXIA_E2E_SHARD: shard.id,
    CODEXIA_E2E_PROJECT: shard.project,
    CODEXIA_E2E_TEST_FILE: shard.file,
    CODEXIA_E2E_COVERAGE_FILE: coverageFile,
  };
  if (!prebuilt) {
    const buildStatus = run('pnpm', ['build'], env);
    if (buildStatus !== 0) return buildStatus;
  }

  const testStatus = run(process.execPath, [resolveBrowserTestCli(), ...buildBrowserTestArguments(shard)], env);
  let report;
  try {
    report = JSON.parse(await readFile(coverageFile, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Browser coverage artifact missing or invalid at ${coverageFile}: ${message}\n`);
    return testStatus || 1;
  }
  if (report.profile !== profile || report.shard !== shard.id || report.project !== shard.project || report.file !== shard.file) {
    process.stderr.write(`Browser coverage artifact does not match ${profile}/${shard.id}/${shard.project}/${shard.file}\n`);
    return 1;
  }
  if (!Number.isInteger(report.expected) || report.expected < 1) {
    process.stderr.write('An empty browser shard cannot pass\n');
    return 1;
  }
  if (!Number.isInteger(report.executed) || report.executed < 1) {
    process.stderr.write('No browser case executed\n');
    return 1;
  }
  if (
    report.expected !== report.executed + report.skipped + report.notRun ||
    report.expected !== report.passed + report.skipped + report.failed ||
    !Array.isArray(report.tests) ||
    report.tests.length !== report.expected
  ) {
    process.stderr.write('Browser coverage counts do not account for every discovered test\n');
    return 1;
  }
  if (report.tests.some(test => test.file !== `tests/e2e/${shard.file}`)) {
    process.stderr.write(`Browser coverage includes tests outside the selected spec ${shard.file}\n`);
    return 1;
  }
  if (report.outcome !== 'PASS' || report.failed !== 0 || report.notRun !== 0) return testStatus || 1;
  return testStatus;
}

async function main() {
  const { profile, suite, prebuilt, ciFixture } = parseArguments(process.argv.slice(2));
  const shard = resolveBrowserShard(profile, suite);
  if (ciFixture) return withBrowserFixture(`browser-${profile}-${shard.id}`, 0, settings => runShard(shard, prebuilt, settings));
  return runShard(shard, prebuilt);
}

try {
  process.exitCode = await main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
