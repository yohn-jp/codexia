import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModule } from './index.js';

const { actions } = await createModule({} as never);

function parse(id: string, value: unknown): unknown {
  const found = actions.find(item => item.id === id);
  assert.ok(found, `missing action ${id}`);
  return found.inputSchema.parse(value);
}
function rejects(id: string, value: unknown, message: string): void {
  assert.throws(
    () => parse(id, value),
    (error: unknown) => {
      assert.ok(error instanceof TypeError, String(error));
      assert.equal(error.message, message);
      return true;
    },
    `${id} ${JSON.stringify(value).slice(0, 80)}`,
  );
}

const attribution = { speakerEntityId: null, confidence: 'high', text: 'line', sentenceIndex: 1 };
const attributionMessage = (index: number) => `attribution ${index} has invalid speaker, confidence, text, or sentenceIndex`;
const invalidAttributions: Array<Record<string, unknown>> = [
  { speakerEntityId: 1 },
  { speakerEntityId: 'x'.repeat(257) },
  { confidence: 'medium' },
  { text: 1 },
  { text: 'x'.repeat(5001) },
  { sentenceIndex: 0 },
  { sentenceIndex: 1.5 },
  { sentenceIndex: '1' },
];
const ATTRIBUTION_LIMIT = 'attributions must contain at most 100 utterances';
const fingerprint = {
  entityId: 'char-a',
  dialogueCount: 1,
  firstPersonDist: {},
  endingBigramDist: {},
  particleDist: {},
  exclamationRate: 0,
  questionRate: 0,
  avgDialogueLength: 1,
  dialogueLengthVariance: 0,
  politeRatio: 0,
  katakanaRate: 0,
};
const metrics = { typeTokenRatio: 0.5, morphemeCount: 10, commaFrequency: 0.1, adjectiveRatio: 0.1, verbRatio: 0.2 };
const profile = { entityId: 'char-a', dialogueCount: 1, mean: metrics, stdDev: metrics };

test('every diagnostics action rejects a non-object input', () => {
  for (const item of actions) for (const bad of [null, 'x', 1, []]) rejects(item.id, bad, 'input must be an object');
});

test('inspection scope, analysis, lint and scene inputs reject each invalid field', () => {
  for (const id of ['diagnostics.checkConsistency', 'diagnostics.checkContinuity']) {
    rejects(id, { scope: 1 }, 'scope must be a string when provided');
    parse(id, {});
    parse(id, { scope: 'scene' });
  }
  const textMessage = 'text must be a string of at most 500000 characters';
  rejects('diagnostics.analyze', { text: 1 }, textMessage);
  rejects('diagnostics.analyze', { text: 'x'.repeat(500_001) }, textMessage);
  rejects('diagnostics.analyze', { text: 'x', sceneId: 1 }, 'sceneId must be a string of at most 256 characters');
  rejects('diagnostics.analyze', { text: 'x', sceneId: 'x'.repeat(257) }, 'sceneId must be a string of at most 256 characters');
  rejects('diagnostics.analyze', { text: 'x', knownTerms: 'x' }, 'knownTerms must be a string array');
  rejects('diagnostics.analyze', { text: 'x', knownTerms: [1] }, 'knownTerms must be a string array');
  rejects('diagnostics.analyze', { text: 'x', knownTerms: ['x'.repeat(257)] }, 'knownTerms must be a string array');
  rejects('diagnostics.analyze', { text: 'x', intendedTone: 1 }, 'intendedTone must be a string');
  rejects('diagnostics.analyze', { text: 'x', intendedTone: 'x'.repeat(129) }, 'intendedTone must be a string');
  rejects('diagnostics.analyze', { text: 'x', goalConflictText: 1 }, 'goalConflictText must be a string');
  rejects('diagnostics.analyze', { text: 'x', goalConflictText: 'x'.repeat(10_001) }, 'goalConflictText must be a string');
  assert.deepEqual(parse('diagnostics.analyze', { text: 'x', knownTerms: ['a', 'a'] }), { text: 'x', knownTerms: ['a'] });
  rejects('diagnostics.lint', { text: 1 }, textMessage);
  rejects('diagnostics.lint', { text: 'x'.repeat(500_001) }, textMessage);

  const sceneMessage = 'sceneId must be a non-empty string of at most 256 characters';
  for (const id of ['diagnostics.scene', 'diagnostics.checkPlotSemantics', 'diagnostics.formatManuscript']) {
    for (const sceneId of [1, '', '  ', 'x'.repeat(257)]) rejects(id, { sceneId }, sceneMessage);
  }
  rejects('diagnostics.scene', { sceneId: 's', text: 1 }, 'text must be a string of at most 500000 characters when provided');
  rejects(
    'diagnostics.scene',
    { sceneId: 's', text: 'x'.repeat(500_001) },
    'text must be a string of at most 500000 characters when provided',
  );
  rejects('diagnostics.checkPlotSemantics', { sceneId: 's', text: 1 }, textMessage);
  rejects('diagnostics.checkPlotSemantics', { sceneId: 's', text: 'x'.repeat(500_001) }, textMessage);
  rejects('diagnostics.formatManuscript', { sceneId: 's', registerProposal: 'yes' }, 'registerProposal must be a boolean when provided');
  assert.deepEqual(parse('diagnostics.formatManuscript', { sceneId: 's' }), { sceneId: 's', registerProposal: true });
  assert.deepEqual(parse('diagnostics.formatManuscript', { sceneId: 's', registerProposal: false }), {
    sceneId: 's',
    registerProposal: false,
  });
});

test('lint fix paths must be a Markdown scene manuscript with stable revision and operation identifiers', () => {
  const id = 'diagnostics.proposeLintFix';
  rejects(id, { path: 1 }, 'path must be a manuscript path');
  for (const path of ['manuscript/scene.txt', 'bible/characters/a.md', 'documents/not-a-uuid.md']) {
    rejects(id, { path }, 'path must point to a Markdown scene manuscript');
  }
  assert.throws(() => parse(id, { path: '../manuscript/a.md' }), { name: 'ContractError' });
  const path = 'manuscript/vol/ch/sc.md';
  rejects(id, { path, baseRevision: 1 }, 'baseRevision must be a revision string');
  rejects(id, { path, baseRevision: 'x'.repeat(257) }, 'baseRevision must be a revision string');
  for (const operationId of [1, '', 'has space', 'x'.repeat(129)])
    rejects(id, { path, operationId }, 'operationId must be a stable operation identifier');
  assert.deepEqual(parse(id, { path, baseRevision: 'r', operationId: 'op_1' }), { path, baseRevision: 'r', operationId: 'op_1' });
  parse(id, { path: 'documents/11111111-1111-4111-8111-111111111111.md' });
});

test('declared voice inputs reject malformed attributions and speaker definitions', () => {
  const id = 'diagnostics.voiceConsistency';
  const ok = { attributions: [attribution], speakerDefinitions: { a: {} } };
  parse(id, ok);
  rejects(id, { ...ok, attributions: 'x' }, ATTRIBUTION_LIMIT);
  rejects(id, { ...ok, attributions: Array.from({ length: 101 }, () => attribution) }, ATTRIBUTION_LIMIT);
  rejects(id, { ...ok, attributions: [1] }, 'attribution 1 must be an object');
  for (const override of invalidAttributions)
    rejects(id, { ...ok, attributions: [attribution, { ...attribution, ...override }] }, attributionMessage(2));
  const definitions = 'speakerDefinitions must map entity IDs to canonical voice definition objects';
  for (const speakerDefinitions of [undefined, null, 'x', []]) rejects(id, { attributions: [], speakerDefinitions }, definitions);
  rejects(
    id,
    { attributions: [], speakerDefinitions: Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`c${i}`, {}])) },
    'speakerDefinitions must contain at most 500 entries',
  );
  rejects(id, { attributions: [], speakerDefinitions: { '': {} } }, 'speakerDefinitions contain an invalid entity ID');
  rejects(id, { attributions: [], speakerDefinitions: { ['x'.repeat(257)]: {} } }, 'speakerDefinitions contain an invalid entity ID');
  rejects(id, { attributions: [], speakerDefinitions: { a: 1 } }, 'speakerDefinitions.a must be an object');
  rejects(id, { ...ok, sceneMetadata: 1 }, 'sceneMetadata must be an object');
  assert.deepEqual(parse(id, { ...ok, sceneMetadata: { tone: 'x' } }), { ...ok, sceneMetadata: { tone: 'x' } });
});

test('voice profile corpora are bounded by identity, shape, count and size', () => {
  const id = 'diagnostics.voiceProfiles';
  const shape = 'dialoguesByCharacter must map IDs to bounded string arrays';
  rejects(id, {}, 'dialoguesByCharacter must be an object');
  rejects(id, { dialoguesByCharacter: { '': ['a'] } }, shape);
  rejects(id, { dialoguesByCharacter: { ['x'.repeat(257)]: ['a'] } }, shape);
  rejects(id, { dialoguesByCharacter: { a: 'x' } }, shape);
  rejects(id, { dialoguesByCharacter: { a: [1] } }, shape);
  rejects(id, { dialoguesByCharacter: { a: ['x'.repeat(5001)] } }, shape);
  rejects(id, { dialoguesByCharacter: { a: Array.from({ length: 501 }, () => 'x') } }, 'dialogue corpus exceeds 500 utterances');
  rejects(
    id,
    { dialoguesByCharacter: { a: Array.from({ length: 5 }, () => 'x'.repeat(4001)) } },
    'dialogue corpus exceeds 20000 characters',
  );
  parse(id, { dialoguesByCharacter: { a: Array.from({ length: 500 }, () => 'x') } });
});

test('voice deviation inputs reject malformed attributions and fingerprints', () => {
  const id = 'diagnostics.voiceDeviations';
  const ok = { attributions: [attribution], fingerprints: [fingerprint] };
  parse(id, ok);
  rejects(id, { ...ok, attributions: 'x' }, ATTRIBUTION_LIMIT);
  rejects(id, { ...ok, attributions: Array.from({ length: 101 }, () => attribution) }, ATTRIBUTION_LIMIT);
  rejects(id, { ...ok, fingerprints: 'x' }, 'fingerprints must be an array of at most 500 profiles');
  rejects(
    id,
    { ...ok, fingerprints: Array.from({ length: 501 }, () => fingerprint) },
    'fingerprints must be an array of at most 500 profiles',
  );
  rejects(id, { ...ok, attributions: [1] }, 'attribution 1 must be an object');
  for (const override of invalidAttributions)
    rejects(id, { ...ok, attributions: [{ ...attribution, ...override }] }, attributionMessage(1));
  rejects(
    id,
    { ...ok, attributions: Array.from({ length: 5 }, () => ({ ...attribution, text: 'x'.repeat(4001) })) },
    'attributions exceed 20000 characters',
  );
  rejects(id, { ...ok, fingerprints: [1] }, 'fingerprint 1 must be an object');
  const invalid = 'fingerprint 1 has invalid values';
  const bad: Array<Record<string, unknown>> = [
    { entityId: 1 },
    { entityId: 'x'.repeat(257) },
    { dialogueCount: -1 },
    { dialogueCount: 1.5 },
    { exclamationRate: -1 },
    { questionRate: 'x' },
    { avgDialogueLength: Number.NaN },
    { dialogueLengthVariance: Number.POSITIVE_INFINITY },
    { politeRatio: -0.1 },
    { katakanaRate: undefined },
  ];
  for (const override of bad) rejects(id, { ...ok, fingerprints: [{ ...fingerprint, ...override }] }, invalid);
  const weights = 'must contain finite non-negative weights';
  for (const field of ['firstPersonDist', 'endingBigramDist', 'particleDist']) {
    rejects(id, { ...ok, fingerprints: [{ ...fingerprint, [field]: 1 }] }, `fingerprint 1.${field} must be an object`);
    rejects(id, { ...ok, fingerprints: [{ ...fingerprint, [field]: { a: -1 } }] }, `fingerprint 1.${field} ${weights}`);
    rejects(id, { ...ok, fingerprints: [{ ...fingerprint, [field]: { a: 'x' } }] }, `fingerprint 1.${field} ${weights}`);
    rejects(id, { ...ok, fingerprints: [{ ...fingerprint, [field]: { a: Number.NaN } }] }, `fingerprint 1.${field} ${weights}`);
  }
  rejects(
    id,
    {
      ...ok,
      fingerprints: [{ ...fingerprint, firstPersonDist: Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`k${i}`, 1])) }],
    },
    `fingerprint 1.firstPersonDist ${weights}`,
  );
});

test('stylometric deviation inputs reject malformed attributions and profiles', () => {
  const id = 'diagnostics.stylometricDeviations';
  const ok = { attributions: [attribution], profiles: [profile] };
  parse(id, ok);
  rejects(id, { ...ok, attributions: 'x' }, ATTRIBUTION_LIMIT);
  rejects(id, { ...ok, attributions: Array.from({ length: 101 }, () => attribution) }, ATTRIBUTION_LIMIT);
  rejects(id, { ...ok, profiles: 'x' }, 'profiles must be an array of at most 500 records');
  rejects(id, { ...ok, profiles: Array.from({ length: 501 }, () => profile) }, 'profiles must be an array of at most 500 records');
  rejects(id, { ...ok, attributions: [1] }, 'attribution 1 must be an object');
  for (const override of invalidAttributions)
    rejects(id, { ...ok, attributions: [{ ...attribution, ...override }] }, attributionMessage(1));
  rejects(
    id,
    { ...ok, attributions: Array.from({ length: 5 }, () => ({ ...attribution, text: 'x'.repeat(4001) })) },
    'attributions exceed 20000 characters',
  );
  rejects(id, { ...ok, profiles: [1] }, 'profile 1 must be an object');
  const identity = 'profile 1 has invalid identity or dialogueCount';
  for (const override of [
    { entityId: 1 },
    { entityId: '' },
    { entityId: 'x'.repeat(257) },
    { dialogueCount: -1 },
    { dialogueCount: 1.5 },
  ]) {
    rejects(id, { ...ok, profiles: [{ ...profile, ...override }] }, identity);
  }
  for (const side of ['mean', 'stdDev']) {
    rejects(id, { ...ok, profiles: [{ ...profile, [side]: 1 }] }, `profile 1.${side} must be an object`);
    for (const key of Object.keys(metrics)) {
      for (const bad of [-1, 'x', Number.NaN, undefined]) {
        rejects(
          id,
          { ...ok, profiles: [{ ...profile, [side]: { ...metrics, [key]: bad } }] },
          `profile 1.${side}.${key} must be a finite non-negative number`,
        );
      }
    }
  }
});
