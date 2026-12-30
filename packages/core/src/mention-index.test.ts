import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMentionDictionary, findMentionCandidates, type MentionDictionaryEntry } from './mention-index.js';

function authorNode(id: string, name: string, aliases: string[] = []): MentionDictionaryEntry {
  return { id, name, aliases, status: 'canonical' };
}

test('mention candidates preserve same-name ambiguity, longest match, normalization and UTF-16 spans', () => {
  const sameName = authorNode('person-1', 'Alex Chen', ['A. Chen']);
  const otherPerson = authorNode('person-2', 'Alex Chen', ['Alexander Chen']);
  const shortPlace = authorNode('place-short', '東京');
  const longPlace = authorNode('place-long', '東京駅');
  const proposed = { ...authorNode('person-proposed', 'Ghost'), status: 'proposed' as const };
  const dictionary = buildMentionDictionary([sameName, otherPerson, shortPlace, longPlace, proposed]);

  const matches = findMentionCandidates(dictionary, 'Alex Chenは東京駅と東京を見た。Ghostもいた。');
  assert.equal(matches[0]?.status, 'ambiguous');
  assert.deepEqual(matches[0]?.nodeIds, ['person-1', 'person-2']);
  assert.deepEqual(
    matches.slice(1).map(match => match.surface),
    ['東京駅', '東京'],
  );
  assert.equal(
    matches.some(match => match.nodeIds.includes('person-proposed')),
    false,
  );

  const maryDictionary = buildMentionDictionary([authorNode('person-mary', 'Mary')]);
  const unicode = findMentionCandidates(maryDictionary, '😀 Ｍａｒｙさん')[0];
  assert.ok(unicode);
  assert.equal(unicode.fromUtf16, 3);
  assert.equal(unicode.toUtf16, 7);
  assert.equal(unicode.surface, 'Ｍａｒｙ');
});

test('Greek final sigma matches across dictionary and manuscript casing without shifting spans', () => {
  const dictionary = buildMentionDictionary([authorNode('one', 'ΟΣ')]);
  const matches = findMentionCandidates(dictionary, '😀 ΟΣ ος οσ');
  assert.deepEqual(
    matches.map(({ surface, fromUtf16, toUtf16 }) => [surface, fromUtf16, toUtf16]),
    [
      ['ΟΣ', 3, 5],
      ['ος', 6, 8],
      ['οσ', 9, 11],
    ],
  );
});

test('a compatibility character only matches a name covering its whole expansion', () => {
  const parts = [authorNode('first', '株式'), authorNode('last', '会社')];
  assert.deepEqual(findMentionCandidates(buildMentionDictionary(parts), '㍿'), []);
  const dictionary = buildMentionDictionary([...parts, authorNode('full', '株式会社')]);
  assert.deepEqual(findMentionCandidates(dictionary, '㍿'), [
    { fromUtf16: 0, toUtf16: 1, surface: '㍿', nodeIds: ['full'], status: 'candidate' },
  ]);
});
