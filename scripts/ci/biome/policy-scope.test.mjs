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
  writeFileSync(path.join(fixtureRoot, 'biome.json'), JSON.stringify(config, null, 2) + '\n');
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

test('configured HTML source is selected by the pinned CLI while full support and formatting stay disabled', { skip: !available }, () => {
  const result = spawnSync('biome', ['ci', 'app/index.html', '--verbose', '--colors=off', '--reporter=summary'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Files processed:[\s\S]*app\/index\.html/u);
});

test('the source inventory admits build and HTML inputs while excluding generated and dependency trees', () => {
  const config = JSON.parse(readFileSync(new URL('../../../biome.json', import.meta.url), 'utf8'));
  const includes = config.files.includes;
  for (const source of ['**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}', 'app/*.html', 'modules/*/tests/*.html']) {
    assert.ok(includes.includes(source), `${source} must remain in the configured source inventory`);
  }
  for (const excluded of [
    '!**/dist',
    '!app/**/build',
    '!packages/**/build',
    '!modules/**/build',
    '!edge/frontend/**/build',
    '!**/generated',
    '!**/node_modules',
  ]) {
    assert.ok(includes.includes(excluded), `${excluded} must remain excluded from the source inventory`);
  }
  assert.ok(includes.includes('!.agents/skills/**'), 'Vendored skill scripts must remain outside Biome');
  assert.ok(!includes.includes('**/*'), 'The inventory must not expand to every repository file');
});

test('configured build and deployment scripts are selected by the pinned CLI', { skip: !available }, () => {
  for (const source of ['scripts/build', 'scripts/deployment/local']) {
    const fixture = path.resolve(source, '__biome-scope-fixture.mjs');
    writeFileSync(fixture, 'export const scopeFixture = true;\n');
    try {
      const result = spawnSync('biome', ['ci', fixture, '--verbose', '--colors=off'], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Files processed:/u);
      assert.ok(result.stdout.includes(source + '/__biome-scope-fixture.mjs'), result.stdout);
    } finally {
      rmSync(fixture, { force: true });
    }
  }
});

test('the committed policy rejects assignments in return statements and accepts the statement form', { skip: !available }, () => {
  const negative =
    'export const bad = () => {\n  let value = 0;\n  const set = (next: number) => (value = next);\n  return { set, value };\n};\n';
  const positive =
    'export const good = () => {\n  let value = 0;\n  const set = (next: number) => {\n    value = next;\n  };\n  return { set, value };\n};\n';
  // The root rule applies to application, test and build inputs alike; probe one path of each in the configured inventory.
  for (const directory of ['app/src', 'tests/e2e', 'scripts/build']) {
    const fixture = path.resolve(directory, '__biome-return-assign-fixture.ts');
    const lint = () => spawnSync('biome', ['lint', fixture, '--diagnostic-level=error', '--colors=off'], { encoding: 'utf8' });
    try {
      writeFileSync(fixture, negative);
      const rejected = lint();
      assert.notEqual(rejected.status, 0, `${directory}: noReturnAssign must reject the negative fixture`);
      assert.match(rejected.stdout + rejected.stderr, /noReturnAssign/u);
      writeFileSync(fixture, positive);
      const accepted = lint();
      assert.equal(accepted.status, 0, `${directory}: the statement form must pass\n${accepted.stdout}${accepted.stderr}`);
    } finally {
      rmSync(fixture, { force: true });
    }
  }
});
