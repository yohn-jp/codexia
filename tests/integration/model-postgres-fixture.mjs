import assert from 'node:assert/strict';
import { seedProjectFiles } from '../helpers/seed-project-files.mjs';

/** Seed model acceptance fixtures as canonical PostgreSQL records; never turn this test into a Git import. */
export async function seedModelFixture(store, projectId, files) {
  // Model fixtures author their hierarchy metadata as JSON.
  await seedProjectFiles(store.persistence, projectId, files, JSON.parse);
  const reader = await store.reader(projectId);
  for (const [path, content] of Object.entries(files).filter(([path]) => path.endsWith('.md'))) {
    assert.equal((await reader.read(path))?.content, content, `seeded canonical manuscript must match ${path}`);
  }
  return reader;
}
