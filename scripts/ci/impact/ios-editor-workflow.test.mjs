import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url));
const { parse } = require('yaml');
const workflow = parse(readFileSync(new URL('../../../.github/workflows/ios-editor.yml', import.meta.url), 'utf8'));
const { editor, 'native-ipa': ipa } = workflow.jobs;

// The expressions used by this workflow (==, !=, &&, ||, !, fromJSON, cancelled) evaluate the same way in JavaScript.
function evaluate(expression, inputs, matrix = {}) {
  const source = expression.replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  const github = { event_name: 'workflow_dispatch' };
  return new Function('inputs', 'matrix', 'github', 'fromJSON', 'cancelled', `return (${source});`)(
    inputs,
    matrix,
    github,
    JSON.parse,
    () => false,
  );
}

function selection(mode) {
  const inputs = { mode, only_testing: '' };
  const selected = (steps, matrix) =>
    steps.filter(step => !step.if || evaluate(step.if, inputs, matrix)).map(step => step.name ?? step.uses);
  const lanes = {};
  for (const lane of evaluate(editor.strategy.matrix.lane, inputs)) lanes[lane] = selected(editor.steps, { lane });
  if (evaluate(ipa.if, inputs)) lanes.ipa = selected(ipa.steps);
  const app = editor.steps.find(step => step.name === 'Run app verification');
  return { lanes, command: lanes.app ? evaluate(app.env.COMMAND, inputs) : null };
}

const COMMON = [
  'Reject inputs that the mode does not use',
  'actions/checkout@v7.0.1',
  'Verify exact source and native toolchain',
  '$/.github/actions/generate-swift-api',
];
const APP = [...COMMON, 'Run app verification', 'Retain lane Simulator results'];
const EDITOR = [
  ...COMMON,
  'Select Simulator',
  'Build test products before Simulator boot',
  'Boot Simulator and verify readiness',
  'Run Simulator tests without rebuilding',
  'Retain lane Simulator results',
];
const STATE_MODEL = [...COMMON, 'Test state model'];
const IPA = [
  'actions/checkout@v7.0.1',
  'Verify exact source and ARM64 iOS toolchain',
  'Validate public build configuration',
  '$/.github/actions/generate-swift-api',
  'Archive native app for iPhone',
  'Certify native unsigned IPA and archive contents',
  'Retain unsigned native archive evidence',
];
const MODES = {
  'build-only': { lanes: { app: APP }, command: 'build' },
  'app-smoke': { lanes: { app: APP }, command: 'smoke' },
  'app-ui': { lanes: { app: APP }, command: 'ui' },
  screenshots: { lanes: { app: APP }, command: 'screenshot' },
  'editor-only': { lanes: { 'editor-simulator': EDITOR }, command: null },
  full: { lanes: { 'state-model': STATE_MODEL, 'editor-simulator': EDITOR, app: APP, ipa: IPA }, command: 'ui' },
};

test('Native iOS runs only by manual dispatch with build-only as the default mode', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  const { inputs } = workflow.on.workflow_dispatch;
  assert.deepEqual(Object.keys(inputs), ['mode', 'only_testing', 'api_origin', 'oauth_client_id']);
  assert.equal(inputs.mode.type, 'choice');
  assert.equal(inputs.mode.default, 'build-only');
  assert.deepEqual(inputs.mode.options, Object.keys(MODES));
  assert.ok(Object.values(inputs).every(input => !input.required));
});

test('each mode selects exactly its jobs and steps', () => {
  for (const [mode, expected] of Object.entries(MODES)) assert.deepEqual(selection(mode), expected, mode);
});

test('the app lane does not generate the API a second time', () => {
  const app = editor.steps.find(step => step.name === 'Run app verification');
  assert.equal(app.env.CODEXIA_IOS_API_GENERATED, 1);
});

test('inputs that the selected mode does not use are rejected', () => {
  const guard = editor.steps[0];
  const status = (MODE, ONLY_TESTING = '', PUBLIC_CONFIGURATION = '') =>
    spawnSync('bash', ['-e', '-c', guard.run], { env: { PATH: process.env.PATH, MODE, ONLY_TESTING, PUBLIC_CONFIGURATION } }).status;
  for (const mode of Object.keys(MODES)) {
    assert.equal(status(mode), 0, mode);
    assert.equal(status(mode, 'testAppSmoke'), mode === 'app-ui' ? 0 : 1, mode);
    assert.equal(status(mode, '', 'https://example.invalid'), mode === 'full' ? 0 : 1, mode);
  }
});
