import assert from 'node:assert/strict';
import test from 'node:test';
import { helpArticles } from './articles.js';

test('the user guide has its nine articles and links only ones that exist', () => {
  const slugs = helpArticles.map(article => article.slug);
  assert.equal(new Set(slugs).size, 9);
  for (const article of helpArticles) for (const related of article.related) assert.ok(slugs.includes(related), related);
});
