import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('./dev-mac.sh', import.meta.url));
const lockPath = 'ios/CodexiaApp/CodexiaApp.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved';

// Stand-ins for the Apple tools. Every call is one "tool|argument|..." line.
const fakeXcodebuild = String.raw`#!/usr/bin/env bash
(IFS='|'; echo "xcodebuild|$*" >>"$FAKE_CALLS")
if [[ $1 == -version ]]; then [[ -z ${'$'}{FAKE_VERSION_HANG:-} ]] || sleep 30; printf 'Xcode %s\nBuild version 27A1\n' "${'$'}{FAKE_XCODE:-27.0}"; exit; fi
args=("$@")
for ((i = 0; i < $#; i++)); do
  [[ ${'$'}{args[i]} == -derivedDataPath ]] && derived=${'$'}{args[i+1]}
  [[ ${'$'}{args[i]} == -resultBundlePath ]] && bundle=${'$'}{args[i+1]}
done
mkdir -p "$bundle"
if [[ ${'$'}{args[$#-1]} == build-for-testing ]]; then
  mkdir -p "$derived/Build/Products"
  echo '<plist version="1.0"><dict><key>UI</key><dict><key>TestBundlePath</key><string>x</string></dict></dict></plist>' \
    >"$derived/Build/Products/CodexiaAppUI_iphonesimulator27.0-arm64.xctestrun"
  [[ -z ${'$'}{FAKE_BOOTED_DURING_BUILD:-} ]] || : >"$CODEXIA_IOS_OUTPUT/booted-by-other"
  exit "${'$'}{FAKE_BUILD_EXIT:-0}"
fi
echo "screenshots=${'$'}{TEST_RUNNER_CODEXIA_SCREENSHOTS:-}" >>"$FAKE_CALLS"
for ((i = 0; i < $#; i++)); do
  [[ ${'$'}{args[i]} == -xctestrun ]] && echo "xctestrun=$(tr -d ' \t\n' <"${'$'}{args[i+1]}")" >>"$FAKE_CALLS"
done
if [[ -n ${'$'}{FAKE_HANG:-} ]]; then echo FAKE_TEST_RUNNING; sleep 30; fi
exit "${'$'}{FAKE_TEST_EXIT:-0}"
`;
const fakeXcrun = String.raw`#!/usr/bin/env bash
(IFS='|'; echo "xcrun|$*" >>"$FAKE_CALLS")
case "$*" in
  *--show-sdk-version) echo 27.0 ;;
  *--show-sdk-build-version) echo 24A1 ;;
  'simctl list devices available -j')
    printf '{"devices":{"com.apple.CoreSimulator.SimRuntime.%s":[{"udid":"DEVICE-1","name":"iPhone 17","state":"%s"}]}}' \
      "${'$'}{FAKE_RUNTIME:-iOS-27-0}" \
      "$([[ -e $CODEXIA_IOS_OUTPUT/booted-by-other ]] && echo Booted || echo "${'$'}{FAKE_STATE:-Shutdown}")" ;;
  'simctl shutdown'*) exit "${'$'}{FAKE_SHUTDOWN_EXIT:-0}" ;;
  'xcresulttool export attachments'*)
    mkdir -p "${'$'}{@: -1}"
    echo png >"${'$'}{@: -1}/raw"
    echo '[{"attachments":[{"suggestedHumanReadableName":"01-library_0_0123ABCD-0123-0123-0123-0123456789AB.png","exportedFileName":"raw"}]}]' >"${'$'}{@: -1}/manifest.json" ;;
  'xcresulttool get test-results summary'*) echo "{\"totalTestCount\":${'$'}{FAKE_TESTS:-1},\"skippedTests\":0}" ;;
esac
`;

async function fixture(t) {
  // Every path handed to the tools contains a space.
  const root = await mkdtemp(path.join(os.tmpdir(), 'codexia dev mac '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = path.join(root, 'scripts/ios/dev-mac.sh');
  const calls = path.join(root, 'artifacts/calls.log');
  const bin = path.join(root, 'bin');
  for (const directory of [bin, 'scripts/ios', 'ios/CodexiaTransport', path.dirname(lockPath), 'artifacts'])
    await mkdir(path.resolve(root, directory), { recursive: true });
  await cp(source, script);
  await cp(path.join(path.dirname(source), 'xctestrun-captures.py'), path.join(root, 'scripts/ios/xctestrun-captures.py'));
  await writeFile(path.join(root, lockPath), '{}\n');
  await writeFile(
    path.join(root, 'ios/CodexiaTransport/generate.sh'),
    'echo generate >>"$FAKE_CALLS"; d="$(dirname "$0")/Sources/CodexiaAPI/Generated"; mkdir -p "$d"; : >"$d/Client.swift"\n',
  );
  for (const [name, content] of [
    ['xcodebuild', fakeXcodebuild],
    ['xcrun', fakeXcrun],
  ]) {
    await writeFile(path.join(bin, name), content);
    await chmod(path.join(bin, name), 0o755);
  }
  // Stands in for the installer of the pinned Python environment.
  await mkdir(path.join(root, 'scripts/shared'));
  await writeFile(
    path.join(root, 'scripts/shared/python-env.sh'),
    `echo "python-env|$4" >>"$FAKE_CALLS"
mkdir -p "$3/bin" "$3/lib"
echo '__version__ = "6.0.3"' >"$3/lib/yaml.py"
for name in python python3; do
  printf '#!/bin/sh\\nPYTHONPATH="%s" exec "%s" "$@"\\n' "$3/lib" "$(command -v python3)" >"$3/bin/$name"
  chmod +x "$3/bin/$name"
done
`,
  );
  await writeFile(path.join(root, '.gitignore'), 'artifacts/\n');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@invalid', ...args], { cwd: root });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'fixture');

  let runs = 0;
  async function run(args, env = {}, onOutput) {
    await rm(calls, { force: true });
    const out = path.join(root, `artifacts/run ${++runs}`);
    const child = spawn('bash', [script, ...args], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: root,
        FAKE_CALLS: calls,
        CODEXIA_IOS_OUTPUT: out,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
      killSignal: 'SIGKILL',
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', chunk => {
        output += chunk;
        onOutput?.(output, child);
      });
    const code = await new Promise(resolve => child.on('close', resolve));
    const read = file => readFile(file, 'utf8').catch(() => '');
    const log = await read(calls);
    return {
      code,
      output,
      out,
      log,
      calls: log.split('\n').map(line => line.split('|')),
      status: await read(path.join(out, 'status.txt')),
      environment: await read(path.join(out, 'environment.txt')),
    };
  }
  return { root, run };
}

const xcodebuild = (result, action) => result.calls.find(call => call[0] === 'xcodebuild' && call.at(-1) === action);
const simctl = result => result.calls.filter(call => call[1] === 'simctl' && call[2] !== 'list');
const selection = result => xcodebuild(result, 'test-without-building').filter(argument => argument.startsWith('-only-testing'));

test('smoke builds before booting, tests the same products and stops the device it started', async t => {
  const { root, run } = await fixture(t);
  const first = await run(['smoke']);
  assert.equal(first.code, 0, first.output);
  const build = xcodebuild(first, 'build-for-testing');
  assert.equal(build[build.indexOf('-project') + 1], path.join(root, 'ios/CodexiaApp/CodexiaApp.xcodeproj'));
  assert.equal(build[build.indexOf('-scheme') + 1], 'CodexiaAppUI');
  assert.equal(build[build.indexOf('-destination') + 1], 'generic/platform=iOS Simulator');
  const derived = build[build.indexOf('-derivedDataPath') + 1];
  assert.equal(derived, path.join(root, 'artifacts/ios/derived-data/xcode-27A1-sdk-27.0-24A1'));
  assert.deepEqual(selection(first), ['-only-testing:CodexiaAppUITests/AuthoringFlowUITests/testAppSmoke']);
  assert.ok(first.log.indexOf('build-for-testing') < first.log.indexOf('xcrun|simctl|boot|'));
  assert.deepEqual(
    simctl(first).map(call => call[2]),
    ['boot', 'bootstatus', 'shutdown'],
  );
  assert.match(first.status, /^result=success$/mu);
  assert.match(first.environment, /^sha=[0-9a-f]{40}$/mu);
  assert.match(first.environment, /^derived_data_reused=no$/mu);
  assert.deepEqual(await readdir(path.join(first.out, 'screenshots')), ['01-library.png']);
  // A passing run retains no automatic capture.
  assert.match(first.log, /SystemAttachmentLifetime<\/key><string>deleteOnSuccess</u);

  const second = await run(['smoke']);
  assert.match(second.environment, /^derived_data_reused=yes$/mu);
});

test('each command selects its own tests and leaves a running device alone', async t => {
  const { run } = await fixture(t);
  const build = await run(['build']);
  assert.equal(build.code, 0, build.output);
  assert.equal(xcodebuild(build, 'test-without-building'), undefined);
  assert.deepEqual(simctl(build), []);
  await assert.rejects(readdir(path.join(build.out, 'tests.xcresult')));

  const screenshot = await run(['screenshot'], { FAKE_STATE: 'Booted' });
  assert.equal(screenshot.code, 0, screenshot.output);
  assert.deepEqual(selection(screenshot), ['-only-testing:CodexiaAppUITests/AuthoringFlowUITests/testAppScreenshots']);
  assert.match(screenshot.log, /^screenshots=1$/mu);
  assert.doesNotMatch(screenshot.log, /AttachmentLifetime/u);
  assert.match(screenshot.log, /PreferredScreenCaptureFormat<\/key><string>screenshots</u);
  assert.deepEqual(
    simctl(screenshot).map(call => call[2]),
    ['bootstatus'],
  );

  const taken = await run(['smoke'], { FAKE_BOOTED_DURING_BUILD: '1' });
  assert.equal(taken.code, 0, taken.output);
  assert.deepEqual(
    simctl(taken).map(call => call[2]),
    ['bootstatus'],
  );

  const ui = await run(['ui']);
  assert.equal(ui.code, 0, ui.output);
  assert.deepEqual(selection(ui), []);

  const single = await run(['ui', 'testAppSmoke']);
  assert.equal(single.code, 0, single.output);
  assert.deepEqual(selection(single), ['-only-testing:CodexiaAppUITests/AuthoringFlowUITests/testAppSmoke']);
  for (const args of [
    ['ui', 'Other/testAppSmoke'],
    ['ui', ''],
    ['smoke', 'testAppSmoke'],
  ])
    assert.equal((await run(args)).code, 2);
});

test('failures keep their exit status and collect what is available', async t => {
  const { run } = await fixture(t);
  const failed = await run(['smoke'], { FAKE_TEST_EXIT: '65' });
  assert.equal(failed.code, 65, failed.output);
  assert.match(failed.status, /^result=failed\nstage=test\nexit=65$/mu);
  assert.deepEqual(await readdir(path.join(failed.out, 'screenshots')), ['01-library.png']);
  assert.equal(simctl(failed).at(-1)[2], 'shutdown');

  const build = await run(['smoke'], { FAKE_BUILD_EXIT: '70' });
  assert.equal(build.code, 70, build.output);
  assert.deepEqual(simctl(build), []);

  const stuck = await run(['build'], { FAKE_VERSION_HANG: '1', CODEXIA_IOS_QUERY_TIMEOUT: '1' });
  assert.equal(stuck.code, 124, stuck.output);

  const unstopped = await run(['smoke'], { FAKE_SHUTDOWN_EXIT: '1' });
  assert.equal(unstopped.code, 1, unstopped.output);
  assert.match(unstopped.status, /^result=failed\nstage=shutdown\nexit=1\nshutdown=failed DEVICE-1$/mu);

  const both = await run(['smoke'], { FAKE_TEST_EXIT: '65', FAKE_SHUTDOWN_EXIT: '1' });
  assert.equal(both.code, 65, both.output);
  assert.match(both.status, /^result=failed\nstage=test\nexit=65\nshutdown=failed DEVICE-1$/mu);

  const empty = await run(['smoke'], { FAKE_TESTS: '0' });
  assert.equal(empty.code, 1);
  assert.match(empty.output, /no test was executed/u);

  for (const env of [{ FAKE_XCODE: '26.0' }, { FAKE_RUNTIME: 'iOS-26-0' }]) {
    const rejected = await run(['build'], env);
    assert.equal(rejected.code, 1, rejected.output);
    assert.equal(xcodebuild(rejected, 'build-for-testing'), undefined);
  }
  assert.equal((await run([])).code, 2);
  assert.equal((await run(['deploy'])).code, 2);
});

test('a timeout or an interrupt stops the test, marks the run and stops the device', async t => {
  const { run } = await fixture(t);
  const slow = await run(['smoke'], { FAKE_HANG: '1', CODEXIA_IOS_TEST_TIMEOUT: '1' });
  assert.equal(slow.code, 124, slow.output);
  assert.match(slow.status, /^result=failed$/mu);
  assert.equal(simctl(slow).at(-1)[2], 'shutdown');

  let sent = false;
  const stopped = await run(['smoke'], { FAKE_HANG: '1' }, (output, child) => {
    if (!sent && output.includes('FAKE_TEST_RUNNING')) sent = child.kill('SIGTERM');
  });
  assert.equal(stopped.code, 143, stopped.output);
  assert.match(stopped.status, /^result=interrupted \(partial results\)$/mu);
  assert.equal(simctl(stopped).at(-1)[2], 'shutdown');
});

test('uses only the pinned PyYAML and generates nothing when the caller already has', async t => {
  const { root, run } = await fixture(t);
  const first = await run(['build']);
  assert.equal(first.code, 0, first.output);
  assert.match(first.log, /^python-env\|PyYAML==6\.0\.3\ngenerate$/mu);
  assert.doesNotMatch((await run(['build'])).log, /python-env/u);
  await writeFile(path.join(root, 'artifacts/ios/derived-data/pyyaml-6.0.3/lib/yaml.py'), '__version__ = "5.4"\n');
  assert.match((await run(['build'])).log, /python-env/u);

  const prepared = await run(['build'], { CODEXIA_IOS_API_GENERATED: '1' });
  assert.equal(prepared.code, 0, prepared.output);
  assert.doesNotMatch(prepared.log, /python-env|^generate$/mu);
});
