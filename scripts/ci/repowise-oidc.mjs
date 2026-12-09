import { readFileSync } from 'node:fs';

// This is an exact-context check, not JWT signature verification. The receiver owns signature verification.
const parts = readFileSync(0, 'utf8').split('.');
if (parts.length !== 3) throw new Error('Malformed GitHub OIDC token');
const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
const expected = {
  iss: 'https://token.actions.githubusercontent.com',
  aud: 'repowise',
  repository: process.env.GITHUB_REPOSITORY,
  repository_id: process.env.GITHUB_REPOSITORY_ID,
  repository_owner_id: process.env.GITHUB_REPOSITORY_OWNER_ID,
  event_name: process.env.GITHUB_EVENT_NAME,
  ref: process.env.GITHUB_REF,
  run_id: process.env.GITHUB_RUN_ID,
  run_attempt: process.env.GITHUB_RUN_ATTEMPT,
  sha: process.env.GITHUB_SHA,
};
for (const [key, value] of Object.entries(expected)) {
  if (!value || String(claims[key]) !== value) throw new Error(`GitHub OIDC ${key} claim mismatch`);
}
