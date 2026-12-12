import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The TypeSpec service declaration is the only owner of the API epoch.
export const apiEpochSource = 'packages/http-contract/src/main.tsp';
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function parseApiEpoch(text) {
  const epoch = Number(/@extension\("x-codexia-api-epoch",\s*(\d+)\)/u.exec(text)?.[1]);
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error(`${apiEpochSource} is missing a positive API epoch`);
  return epoch;
}

export const readApiEpoch = (root = repositoryRoot) => parseApiEpoch(readFileSync(path.join(root, apiEpochSource), 'utf8'));

// Backend compatibility is the API epoch plus the persistence format that remains in deploy/update-compatibility.json.
export function backendCompatibility(manifestText, epoch) {
  return { apiEpoch: epoch, ...JSON.parse(manifestText) };
}

export const readBackendCompatibility = (root = repositoryRoot) =>
  backendCompatibility(readFileSync(path.join(root, 'deploy/update-compatibility.json'), 'utf8'), readApiEpoch(root));
