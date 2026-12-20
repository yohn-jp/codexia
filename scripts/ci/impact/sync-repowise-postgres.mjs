#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parsePostgresImage } from '../../shared/postgres-image.mjs';

const workflowFile = new URL('../../../.github/workflows/repowise-runtime-evidence.yml', import.meta.url);
const quadletFile = new URL('../../../deploy/quadlet/codexia-db.container', import.meta.url);

// Native GitHub Actions services start before checkout. Materialize only their
// image value from the canonical Quadlet; preserve the existing service lifecycle.
export function synchronizeRepowisePostgres(workflow, quadlet) {
  const image = parsePostgresImage(quadlet);
  const field = /^( {8}image: )docker\.io\/library\/postgres(?::[0-9]+(?:\.[0-9]+)?-bookworm)?@sha256:[a-f0-9]{64}$/gmu;
  if ([...workflow.matchAll(field)].length !== 1) {
    throw new Error('Expected one native Repowise PostgreSQL service image');
  }
  return workflow.replace(field, (_match, prefix) => prefix + image);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const command = process.argv[2];
  if (!['--write', '--check'].includes(command) || process.argv.length !== 3) {
    throw new Error('Usage: node scripts/ci/impact/sync-repowise-postgres.mjs (--write|--check)');
  }
  const workflow = readFileSync(workflowFile, 'utf8');
  const canonical = synchronizeRepowisePostgres(workflow, readFileSync(quadletFile, 'utf8'));
  if (command === '--write') {
    if (canonical !== workflow) writeFileSync(workflowFile, canonical);
  } else if (canonical !== workflow) {
    throw new Error('Repowise native service image differs from the canonical Quadlet; run --write');
  }
}
