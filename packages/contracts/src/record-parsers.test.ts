import assert from 'node:assert/strict';
import test from 'node:test';
import {
  convertPublishingEpisodesYaml,
  convertPublishingShareGrantJsonl,
  parseNlpFeatureSettings,
  parsePublishingEpisodesRecord,
  parsePublishingEpisodeUpdate,
  parsePublishingShareGrantIndex,
  protectedResourceMetadataUrl,
} from './index.js';

const hash = 'a'.repeat(64);
const episode = { id: 'e1', number: 1, title: 'T', scope: 'chapter', scopeId: 'ch-1' };
const grant = {
  version: 1,
  grantVersion: 1,
  revocationVersion: 0,
  id: 'g1',
  tokenHash: hash,
  scope: { kind: 'scene', id: 'sc-1' },
  label: 'L',
  createdAt: '2026-01-01',
  expiresAt: '2026-02-01',
};

test('NLP feature settings accept only an object with an object externalEnabled', () => {
  assert.deepEqual(parseNlpFeatureSettings({ a: 1 }), { a: 1, externalEnabled: {} });
  assert.throws(() => parseNlpFeatureSettings(null as never), /NLP feature settings must be an object/);
  assert.throws(() => parseNlpFeatureSettings([] as never), /NLP feature settings must be an object/);
  assert.throws(() => parseNlpFeatureSettings({ externalEnabled: 'x' }), /externalEnabled must be an object/);
  assert.throws(() => parseNlpFeatureSettings({ externalEnabled: [] }), /externalEnabled must be an object/);
});

test('OAuth resource identifiers are rejected for each distinct reason', () => {
  const cases: Array<[string, RegExp]> = [
    ['/relative', /must be an absolute HTTPS URL/],
    ['https://', /must be an absolute HTTPS URL/],
    ['https://a b.example', /must be an absolute HTTPS URL/],
    ['https://[bad', /must be an absolute HTTPS URL/],
    ['https://user@api.example/x', /must not contain credentials/],
    ['https://api.example/x?a=1', /must not contain a query/],
    ['https://api.example/x#f', /must not contain a fragment/],
  ];
  for (const [value, message] of cases) assert.throws(() => protectedResourceMetadataUrl(value), message, value);
  assert.throws(() => protectedResourceMetadataUrl('http://api.example/x'), /absolute HTTPS URL/);
});

test('publication episodes reject each malformed shape with its own message', () => {
  assert.deepEqual(parsePublishingEpisodeUpdate({ ...episode, publishedAt: null, sceneIds: null }, 0).id, 'e1');
  const bad: Array<[unknown, RegExp]> = [
    [{ ...episode, id: ' ' }, /Invalid publication episode at index 3/],
    [{ ...episode, number: 0 }, /Invalid publication episode at index 3/],
    [{ ...episode, number: 1.5 }, /Invalid publication episode at index 3/],
    [{ ...episode, scope: 'book' }, /Invalid publication episode at index 3/],
    [{ ...episode, scopeId: '' }, /Invalid publication episode at index 3/],
    [{ ...episode, sceneIds: [1] }, /Invalid publication episode at index 3/],
    [{ ...episode, publishedAt: 5 }, /Invalid publication episode at index 3/],
    [[], /Invalid publication episode at index 3/],
    [{ ...episode, title: Number.NaN }, /contains non-JSON data/],
    [{ ...episode, extra: undefined }, /contains non-JSON data/],
  ];
  for (const [value, message] of bad) assert.throws(() => parsePublishingEpisodeUpdate(value, 3), message);

  assert.deepEqual(parsePublishingEpisodesRecord({ version: 1, document: { episodes: [episode] } }).document.episodes.length, 1);
  assert.throws(() => parsePublishingEpisodesRecord({ version: 2, document: { episodes: [] } }), /Invalid publishing episodes record/);
  assert.throws(
    () => parsePublishingEpisodesRecord({ version: 1, document: { episodes: 'x' } } as never),
    /Invalid publishing episodes record/,
  );
  assert.throws(
    () => parsePublishingEpisodesRecord({ version: 1, document: { episodes: [{ ...episode, publishedAt: null }] } }),
    /Invalid publication episode at index 0/,
  );

  assert.equal(
    convertPublishingEpisodesYaml('episodes:\n  - id: e1\n    number: 1\n    title: T\n    scope: volume\n    scopeId: v\n').document
      .episodes.length,
    1,
  );
  assert.equal(convertPublishingEpisodesYaml('{}').document.episodes.length, 0);
  assert.throws(() => convertPublishingEpisodesYaml('a: [unclosed'), /Invalid publication episode YAML/);
  assert.throws(() => convertPublishingEpisodesYaml('x: .nan'), /contains non-JSON data/);
  assert.throws(() => convertPublishingEpisodesYaml('episodes: 1'), /must contain an episodes array/);
  assert.throws(() => convertPublishingEpisodesYaml('- 1'), /must contain an episodes array/);
});

test('share grants reject each malformed descriptor and keep canonical fields', () => {
  const index = parsePublishingShareGrantIndex({
    version: 1,
    grants: [{ ...grant, tokenHash: hash.toUpperCase(), extraNote: 'ok', ownerId: 'x' }],
  });
  assert.equal(index.grants[0]?.tokenHash, hash);
  assert.equal(index.grants[0]?.extraNote, 'ok');
  assert.equal('ownerId' in (index.grants[0] ?? {}), false);
  assert.throws(() => parsePublishingShareGrantIndex({ version: 2, grants: [] }), /Invalid publishing share grant index/);
  assert.throws(() => parsePublishingShareGrantIndex({ version: 1, grants: {} } as never), /Invalid publishing share grant index/);
  const descriptor: Array<Record<string, unknown>> = [
    { ...grant, id: '' },
    { ...grant, tokenHash: 'short' },
    { ...grant, label: 1 },
    { ...grant, scope: { kind: 'book', id: 'x' } },
    { ...grant, scope: 'vol-1' },
    { ...grant, createdAt: 1 },
    { ...grant, expiresAt: null },
  ];
  for (const value of descriptor) {
    assert.throws(
      () => parsePublishingShareGrantIndex({ version: 1, grants: [value] } as never),
      /Invalid share grant descriptor at index 0/,
    );
  }
  const versions: Array<Record<string, unknown>> = [
    { ...grant, version: 2 },
    { ...grant, grantVersion: 0 },
    { ...grant, revocationVersion: -1 },
    { ...grant, revokedAt: 1 },
    { ...grant, lastUsedAt: 1 },
  ];
  for (const value of versions) {
    assert.throws(
      () => parsePublishingShareGrantIndex({ version: 1, grants: [value] } as never),
      /Invalid share grant version or timestamps at index 0/,
    );
  }
  assert.throws(() => parsePublishingShareGrantIndex({ version: 1, grants: [grant, grant] } as never), /Duplicate share grant ID/);
});

test('legacy share grant JSONL converts once, defaulting versions and scopes, and rejects unrepresentable lines', () => {
  const legacy = (scope: unknown, id = 'g') => JSON.stringify({ id, tokenHash: hash, scope, label: 'L', createdAt: 'c', expiresAt: 'e' });
  const result = convertPublishingShareGrantJsonl(
    [legacy('vol-1', 'a'), '', legacy('ch-1', 'b'), legacy('sc-1', 'c'), legacy('', 'd')].join('\r\n'),
  );
  assert.deepEqual(
    result.grants.map(item => item.scope),
    [
      { kind: 'volume', id: 'vol-1' },
      { kind: 'chapter', id: 'ch-1' },
      { kind: 'scene', id: 'sc-1' },
      { kind: 'project', id: '*' },
    ],
  );
  assert.deepEqual([result.grants[0]?.grantVersion, result.grants[0]?.revocationVersion], [1, 0]);
  assert.throws(() => convertPublishingShareGrantJsonl(legacy('other')), /Invalid share grant descriptor at line 1/);
  assert.throws(() => convertPublishingShareGrantJsonl(`${legacy('vol-1')}\n{broken`), /Invalid share grant JSONL at line 2/);
  assert.throws(() => convertPublishingShareGrantJsonl('{"id":"g","grantVersion":1e999}'), /Invalid share grant JSONL at line 1/);
  assert.throws(() => convertPublishingShareGrantJsonl(`${legacy('vol-1', 'x')}\n${legacy('vol-2', 'x')}`), /Duplicate share grant ID/);
});
