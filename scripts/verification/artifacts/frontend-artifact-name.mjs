import assert from 'node:assert/strict';

const prefix = 'codexia-frontend-';
const separator = '-attempt-';
const sourcePattern = /^[a-f0-9]{40}$/u;

export function frontendArtifactName(sourceSha, attempt) {
  assert.match(sourceSha ?? '', sourcePattern, 'Frontend artifact source SHA is invalid');
  const number = Number(attempt);
  assert.ok(Number.isSafeInteger(number) && number > 0, 'Frontend artifact attempt is invalid');
  return `${prefix}${sourceSha}${separator}${number}`;
}

export function parseFrontendArtifactName(name) {
  if (typeof name !== 'string' || !name.startsWith(prefix)) return null;
  const [sourceSha, attemptText, extra] = name.slice(prefix.length).split(separator);
  if (extra !== undefined || !sourcePattern.test(sourceSha) || !/^[1-9][0-9]*$/u.test(attemptText ?? '')) return null;
  const attempt = Number(attemptText);
  return Number.isSafeInteger(attempt) ? { sourceSha, attempt } : null;
}
