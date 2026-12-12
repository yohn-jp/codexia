import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The TypeSpec service declaration is the only owner of the API epoch.
export const apiEpochSource = 'packages/http-contract/src/main.tsp';
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function parseApiEpoch(text) {
  const declarations = [...text.matchAll(/@extension\("x-codexia-api-epoch",\s*(\d+)\)/gu)];
  if (declarations.length !== 1) throw new Error(`${apiEpochSource} must declare exactly one positive API epoch`);
  const epoch = Number(declarations[0][1]);
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error(`${apiEpochSource} is missing a positive API epoch`);
  return epoch;
}

export const readApiEpoch = (root = repositoryRoot) => parseApiEpoch(readFileSync(path.join(root, apiEpochSource), 'utf8'));

// Backend compatibility is the API epoch plus the persistence format that remains in deploy/update-compatibility.json.
export function backendCompatibility(manifestText, epoch) {
  const manifest = JSON.parse(manifestText);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
    throw new Error('Backend compatibility manifest must be an object');
  if (Object.hasOwn(manifest, 'apiEpoch'))
    throw new Error('Backend compatibility manifest must not redefine the TypeSpec API epoch');
  if (!Number.isSafeInteger(manifest.persistenceFormat) || manifest.persistenceFormat < 1)
    throw new Error('Backend compatibility manifest requires a positive persistence format');
  return { ...manifest, apiEpoch: epoch };
}

export const readBackendCompatibility = (root = repositoryRoot) =>
  backendCompatibility(readFileSync(path.join(root, 'deploy/update-compatibility.json'), 'utf8'), readApiEpoch(root));
