import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displayText } from '@codexia/contracts/manuscript';
import { createSearchDocument, searchDocuments, searchTerms } from './search-ranking.js';

test('lexical search ranks exact names and full text, applies scope and result bounds', () => {
  const documents = [
    createSearchDocument('manuscript/vol-1/ch-1/harbor.md', 'a'.repeat(64), 'The moonlit harbor was quiet.'),
    createSearchDocument('manuscript/vol-1/ch-2/market.md', 'b'.repeat(64), 'A market near the harbor.'),
    createSearchDocument('bible/locations/harbor.yaml', 'c'.repeat(64), 'name: Harbor\ndescription: Moonlit waters'),
  ];
  const hits = searchDocuments(documents, 'moonlit harbor', 'fulltext', 1);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.path, 'manuscript/vol-1/ch-1/harbor.md');
  assert.match(hits[0]?.snippet ?? '', /moonlit harbor/u);
  assert.deepEqual(
    searchDocuments(documents, 'har', 'prefix', 10, 'manuscript/vol-1/ch-2').map(({ path }) => path),
    ['manuscript/vol-1/ch-2/market.md'],
  );
  assert.equal(
    searchDocuments(documents, 'harbor', 'exact', 10).some(({ path }) => path === 'bible/locations/harbor.yaml'),
    true,
  );
});

test('lexical search materializes snippets only for the highest ranked documents', () => {
  const reads: string[] = [];
  const documents = ['z', 'a', 'harbor'].map(name => {
    const path = `manuscript/${name}.md`;
    const content = `Ships in the harbor: ${name}.`;
    return {
      ...createSearchDocument(path, name, content),
      get display() {
        reads.push(path);
        return displayText(content);
      },
    };
  });
  const hits = searchDocuments(documents, 'harbor', 'fulltext', 2);
  assert.deepEqual(
    hits.map(({ path, snippet }) => [path, snippet]),
    [
      ['manuscript/harbor.md', 'Ships in the harbor: harbor.'],
      ['manuscript/a.md', 'Ships in the harbor: a.'],
    ],
  );
  assert.deepEqual(reads, ['manuscript/harbor.md', 'manuscript/a.md']);
});

test('lexical search snippets never split a surrogate pair at either edge', () => {
  for (const edge of ['𠮷', '😀', '駅']) {
    const content = `${edge}${'あ'.repeat(69)}検索${'い'.repeat(177)}${edge}`;
    const [hit] = searchDocuments([createSearchDocument('manuscript/a.md', 'a', content)], '検索', 'fulltext', 10);
    assert.equal(hit?.snippet, content);
  }
});

test('Japanese lexical search finds an unspaced prefix and uses explicit word hints', () => {
  const station = createSearchDocument('manuscript/a.md', 'station-revision', '青い駅前で待つ');
  const harbor = createSearchDocument('manuscript/b.md', 'harbor-revision', '青い港を散歩する');
  const documents = [station, harbor];

  assert.deepEqual(
    searchDocuments(documents, '駅前', 'prefix', 10).map(hit => hit.path),
    [station.path],
  );
  assert.deepEqual(searchDocuments(documents, '待ち合わせ', 'fulltext', 10), []);
  assert.deepEqual(
    searchDocuments(documents, '待ち合わせ', 'fulltext', 10, undefined, ['待つ']).map(hit => hit.path),
    [station.path],
  );
});

test('fulltext search matches separated words in Japanese runs containing supplementary ideographs', () => {
  const documents = ['𠮷田は京都の駅前だ', '吉田は京都の駅前だ', '京都 駅前', '𠮷田は京都にいる'].map((content, index) =>
    createSearchDocument(`manuscript/${index}.md`, 'revision', content),
  );
  assert.deepEqual(
    searchDocuments(documents, '京都 駅前', 'fulltext', 10).map(hit => hit.path),
    ['manuscript/2.md', 'manuscript/0.md', 'manuscript/1.md'],
  );
});

test('Japanese prefix search keeps a match while the query is extended', () => {
  const paths = (content: string, query: string) =>
    searchDocuments([createSearchDocument('manuscript/a.md', 'a', content)], query, 'prefix', 10).map(hit => hit.path);
  const found = ['manuscript/a.md'];

  for (const content of ['東京都市計画', '序章。東京都市計画', 'これは東京都市計画', '第2章の東京都市計画']) {
    for (const query of ['東', '東京', '東京都', '東京都市計画']) assert.deepEqual(paths(content, query), found, `${content} ${query}`);
  }
  assert.deepEqual(paths('本書のAPI設計', 'ａｐｉ設計'), found);
  assert.deepEqual(paths('彼は𠮷田', '𠮷'), found);
  assert.deepEqual(paths('序章。東京都市計画', '京都府'), []);
  assert.deepEqual(paths('The harbor', 'arbor'), []);
});

test('exact and prefix terminology lookups return only available scoped targets', () => {
  const terms = [
    { id: 'term-blue', canonical: 'Blue Lantern', aliases: ['Lantern'], targetPath: 'bible/items/lantern.yaml' },
    { id: 'term-old', canonical: 'Blue Lining', aliases: [], targetPath: 'bible/items/missing.yaml' },
  ];
  const revisions = new Map([['bible/items/lantern.yaml', 'e'.repeat(64)]]);
  assert.deepEqual(
    searchTerms(terms, revisions, 'lantern', 'exact').map(({ termId }) => termId),
    ['term-blue'],
  );
  assert.deepEqual(
    searchTerms(terms, revisions, 'blue', 'prefix').map(({ title }) => title),
    ['Blue Lantern'],
  );
});

test('lexical snippets retain original text after Unicode normalization', () => {
  for (const body of [
    `${'㍿'.repeat(100)}検索対象`,
    `${'㍿'.repeat(100)}検索対象${'e\u0301'.repeat(300)}`,
    `${'e\u0301'.repeat(100)}検索対象`,
  ]) {
    const document = createSearchDocument('manuscript/scene.md', 'a', body);
    const hit = searchDocuments([document], '検索対象', 'fulltext', 1)[0];
    assert.ok(hit);
    assert.match(hit.snippet, /検索対象/u);
  }
});

test('search matches the display text across ruby notation and returns the manuscript range', () => {
  const content = '朝、|吉野《よしの》家の前で待つ。';
  const documents = [createSearchDocument('manuscript/ruby.md', 'a'.repeat(64), content)];
  const [hit] = searchDocuments(documents, '吉野家', 'fulltext', 10);
  assert.equal(hit?.snippet, '朝、吉野家の前で待つ。');
  assert.equal(content.slice(hit?.range?.start, hit?.range?.end), '|吉野《よしの》家');
  assert.equal(hit?.quote, '|吉野《よしの》家');
  assert.deepEqual(searchDocuments(documents, 'よしの', 'fulltext', 10), []);
});

test('search ranges cover every source character that NFKC joins', () => {
  for (const [body, query, expected] of [
    ['朝のか\u3099くせい。', 'がくせい', 'か\u3099くせい'],
    ['朝の学か\u3099。', '学が', '学か\u3099'],
    ['朝のｶﾞｯｺｳ。', 'ガッコウ', 'ｶﾞｯｺｳ'],
  ] as const) {
    const [hit] = searchDocuments([createSearchDocument('manuscript/scene.md', 'a', body)], query, 'fulltext', 1);
    assert.equal(body.slice(hit?.range?.start, hit?.range?.end), expected);
  }
});
