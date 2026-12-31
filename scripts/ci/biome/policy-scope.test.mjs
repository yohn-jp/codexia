import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The dedicated Biome task requires the pinned binary before running these
// fixtures. The independent root unit task does not install Biome.
const available = spawnSync('biome', ['--version'], { encoding: 'utf8' }).status === 0;
let fixtureRoot;
const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const pluginPath = path.join(scriptDirectory, 'plugins/no-render-ref-write.grit');
const checkPath = path.join(scriptDirectory, 'check.mjs');

function runCheck(base) {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixtureRoot, encoding: 'utf8' }).trim();
  const reportDirectory = path.join(fixtureRoot, 'reports', sha);
  const planPath = path.join(fixtureRoot, 'ci-plan.json');
  writeFileSync(planPath, JSON.stringify({ sha, base, tasks: ['biome-ci'] }));
  return spawnSync(process.execPath, ['scripts/ci/biome/check.mjs'], {
    cwd: fixtureRoot,
    encoding: 'utf8',
    env: { ...process.env, CODEXIA_CI_PLAN_PATH: planPath, CODEXIA_CI_REPORT_DIR: reportDirectory },
  });
}

function writeConfig(withPolicy) {
  const config = {
    $schema: 'https://biomejs.dev/schemas/2.6.8/schema.json',
    vcs: { enabled: true, clientKind: 'git' },
    files: { includes: ['src/**/*.tsx'] },
    linter: { enabled: true, rules: { preset: 'none' } },
  };
  if (withPolicy) {
    config.overrides = [
      {
        includes: ['src/**/*.tsx'],
        plugins: ['./no-render-ref-write.grit'],
        linter: { rules: { style: { noInlineStyles: 'error' } } },
      },
    ];
  }
  writeFileSync(path.join(fixtureRoot, 'biome.json'), `${JSON.stringify(config, null, 2)}\n`);
  execFileSync('biome', ['format', '--write', 'biome.json'], { cwd: fixtureRoot, stdio: 'ignore' });
}

test('policy-only changes run full configured rules while ordinary source checks stay changed-file scoped', { skip: !available }, t => {
  fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'biome-policy-scope-'));
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

  mkdirSync(path.join(fixtureRoot, 'src'), { recursive: true });
  mkdirSync(path.join(fixtureRoot, 'scripts/ci/biome'), { recursive: true });
  writeFileSync(path.join(fixtureRoot, '.gitignore'), 'ci-plan.json\nreports/\n');
  writeConfig(false);
  cpSync(pluginPath, path.join(fixtureRoot, 'no-render-ref-write.grit'));
  cpSync(checkPath, path.join(fixtureRoot, 'scripts/ci/biome/check.mjs'));
  writeFileSync(
    path.join(fixtureRoot, 'src/Component.tsx'),
    `export function Bad() {
  const ref = useRef(0);
  ref.current = 1;
  return <div style={{ color: 'red' }} />;
}
`,
  );
  execFileSync('git', ['init', '--quiet'], { cwd: fixtureRoot });
  execFileSync('git', ['-c', 'user.name=Biome Fixture', '-c', 'user.email=biome@example.invalid', 'add', '.'], { cwd: fixtureRoot });
  execFileSync('git', ['-c', 'user.name=Biome Fixture', '-c', 'user.email=biome@example.invalid', 'commit', '-m', 'baseline'], {
    cwd: fixtureRoot,
  });

  const baseline = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixtureRoot, encoding: 'utf8' }).trim();
  // A config-only edit leaves normal changed-file checking empty, but the wrapper runs full configured lint.
  writeConfig(true);
  execFileSync('git', ['-c', 'user.name=Biome Fixture', '-c', 'user.email=biome@example.invalid', 'add', 'biome.json'], {
    cwd: fixtureRoot,
  });
  execFileSync('git', ['-c', 'user.name=Biome Fixture', '-c', 'user.email=biome@example.invalid', 'commit', '-m', 'policy'], {
    cwd: fixtureRoot,
  });
  const policySha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixtureRoot, encoding: 'utf8' }).trim();
  const policyOnlyCheck = runCheck(baseline);
  assert.notEqual(policyOnlyCheck.status, 0, 'Policy-only full-scope check must reject existing configured findings');
  assert.match(policyOnlyCheck.stdout + policyOnlyCheck.stderr, /noInlineStyles/u);
  assert.match(policyOnlyCheck.stdout + policyOnlyCheck.stderr, /plugin/u);

  writeFileSync(
    path.join(fixtureRoot, 'src/Component.tsx'),
    `export function Bad() {
  const ref = useRef(0);
  ref.current = 2;
  return <div style={{ color: 'blue' }} />;
}
`,
  );
  execFileSync('git', ['-c', 'user.name=Biome Fixture', '-c', 'user.email=biome@example.invalid', 'add', 'src/Component.tsx'], {
    cwd: fixtureRoot,
  });
  execFileSync('git', ['-c', 'user.name=Biome Fixture', '-c', 'user.email=biome@example.invalid', 'commit', '-m', 'source'], {
    cwd: fixtureRoot,
  });
  const changedSourceCheck = runCheck(policySha);
  assert.notEqual(changedSourceCheck.status, 0, 'Changed-source check must reject configured style and GritQL findings');
  const report = path.join(
    fixtureRoot,
    'reports',
    execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: fixtureRoot,
      encoding: 'utf8',
    }).trim(),
    'biome-lint.sarif',
  );
  const sarif = JSON.parse(readFileSync(report, 'utf8'));
  const ruleIds = sarif.runs.flatMap(run => run.results ?? []).map(result => result.ruleId);
  assert.ok(ruleIds.includes('lint/style/noInlineStyles'), 'SARIF should contain the configured standard lint rule');
  assert.ok(ruleIds.includes('plugin'), 'SARIF should contain the GritQL plugin diagnostic');
});

test('the committed policy processes source inputs but not generated or vendored code', { skip: !available }, () => {
  const counted = (inputs, flags = []) => {
    const result = spawnSync('biome', ['ci', ...inputs, ...flags, '--colors=off', '--reporter=json'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const { changed, unchanged } = JSON.parse(result.stdout).summary;
    return changed + unchanged;
  };
  const sources = ['app/index.html', 'scripts/build/root.mjs', 'scripts/deployment/local/bootstrap.mjs'];
  assert.equal(counted(sources), sources.length);
  assert.equal(
    counted(
      ['app/src/generated/browser-modules.ts', '.agents/skills/impeccable/scripts/live-browser-dom.js'],
      ['--no-errors-on-unmatched'],
    ),
    0,
  );
});

test('the committed policy rejects assignments in return statements and accepts the statement form', { skip: !available }, t => {
  const negative =
    'export const bad = () => {\n  let value = 0;\n  const set = (next: number) => (value = next);\n  return { set, value };\n};\n';
  const positive =
    'export const good = () => {\n  let value = 0;\n  const set = (next: number) => {\n    value = next;\n  };\n  return { set, value };\n};\n';
  const fixtures = ['app/src', 'tests/e2e', 'scripts/build'].map(directory => path.resolve(directory, '__biome-return-assign-fixture.ts'));
  t.after(() => {
    for (const fixture of fixtures) rmSync(fixture, { force: true });
  });
  const lint = () =>
    spawnSync('biome', ['lint', ...fixtures, '--diagnostic-level=error', '--colors=off', '--reporter=sarif'], {
      encoding: 'utf8',
    });

  for (const fixture of fixtures) writeFileSync(fixture, negative);
  const rejected = lint();
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
  const violations = JSON.parse(rejected.stdout).runs.flatMap(run =>
    run.results
      .filter(result => result.ruleId === 'lint/suspicious/noReturnAssign')
      .flatMap(result => result.locations.map(location => location.physicalLocation.artifactLocation.uri)),
  );
  assert.deepEqual(violations.sort(), fixtures.toSorted());

  for (const fixture of fixtures) writeFileSync(fixture, positive);
  const accepted = lint();
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
});

test('the committed policy processes all tracked product JS and TS sources and rejects boundary bypasses', { skip: !available }, t => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  const sources = tracked.filter(
    file =>
      /^(?:app\/src|packages|modules)\//u.test(file) &&
      /\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/u.test(file) &&
      file !== 'app/src/generated/browser-modules.ts',
  );
  assert.ok(sources.length > 0);
  const result = spawnSync(
    'biome',
    ['lint', ...sources, '--only=style/noRestrictedImports', '--no-errors-on-unmatched', '--colors=off', '--reporter=json'],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const { changed, unchanged } = JSON.parse(result.stdout).summary;
  assert.equal(changed + unchanged, sources.length, 'Every tracked product source must be processed by Biome');

  // Exercise the effective configuration, not an approximation of Biome's glob or override semantics.
  const probes = [
    ['app/src/drive-sync', 'probe.ts', "import 'pg';"],
    ['app/src/help', 'probe.ts', "import 'pg';"],
    ['app/src/persistence/library', 'probe.ts', "import 'pg';"],
    ['app/src/drive-sync', 'probe.ts', "import '../../shells/desktop/DesktopPage';"],
    ['app/src', 'probe.ts', "import '../settings/owner-reauthentication';"],
    ['packages', 'lib/probe.mjs', "import 'pg';"],
    ['packages/api/src', 'probe.mjs', "import '../../../core/src/index.js';"],
  ];
  const fixtures = probes.map(([directory, name, source]) => {
    const root = mkdtempSync(path.resolve(directory, '__biome-boundary-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${source}\n`);
    return file;
  });
  const lint = () =>
    spawnSync('biome', ['lint', ...fixtures, '--diagnostic-level=error', '--colors=off', '--reporter=sarif'], {
      encoding: 'utf8',
    });
  const rejected = lint();
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
  const violations = JSON.parse(rejected.stdout).runs.flatMap(run =>
    run.results
      .filter(result => result.ruleId === 'lint/style/noRestrictedImports')
      .flatMap(result => result.locations.map(location => location.physicalLocation.artifactLocation.uri)),
  );
  assert.deepEqual(violations.sort(), fixtures.toSorted());
  for (const fixture of fixtures) writeFileSync(fixture, 'export const value = 1;\n');
  const accepted = lint();
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
});
