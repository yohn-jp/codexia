import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

function positiveEpoch(value, label) {
  assert.ok(Number.isSafeInteger(value) && value > 0, `${label} is missing a positive API epoch`);
  return value;
}

export function assertCandidateManifestEpoch(spec, update, frontend) {
  return validateManifestEpoch(spec, update, frontend, 'Candidate');
}

function validateManifestEpoch(spec, update, frontend, label) {
  const epoch = positiveEpoch(spec['x-codexia-api-epoch'], `${label} OpenAPI`);
  assert.equal(
    epoch,
    positiveEpoch(update.apiEpoch, `${label} backend compatibility manifest`),
    `${label} OpenAPI epoch differs from backend manifest`,
  );
  assert.equal(
    epoch,
    positiveEpoch(frontend.apiEpoch, `${label} frontend compatibility manifest`),
    `${label} OpenAPI epoch differs from frontend manifest`,
  );
  assert.equal(update.apiEpoch, frontend.apiEpoch, `${label} backend and frontend API epochs differ`);
  assert.ok(Number.isSafeInteger(update.persistenceFormat) && update.persistenceFormat > 0, `${label} persistence format is invalid`);
  return epoch;
}

// The reviewed anchor is immutable; an updated event SHA is admitted only
// if its full generated OpenAPI and compatibility manifests remain identical.
export const REVIEWED_EPOCH_FOUR_BASE_SHA = 'fa0d605efa697da560d1f1e234768134ef3df2fb';

export const REVIEWED_AUTH_TRANSITION_ERR = Object.freeze([
  ['5ac534f90bb8', 'api-security-component-api-key-name-changed', null, null, null],
  ['d4ac313fa22d', 'api-security-removed', 'POST', 'auth_consent_context_post', '/api/auth/oauth2/consent-context'],
  ['b8888d600ceb', 'api-security-removed', 'GET', 'auth_list_consents_get', '/api/auth/oauth2/get-consents'],
  ['5edc225a60bd', 'api-security-removed', 'GET', 'backup_console_config_get', '/api/console/backups/config'],
  ['777a7d416cc7', 'api-security-removed', 'POST', 'backup_console_config_activate_post', '/api/console/backups/config/activate'],
  ['0729b4686ecc', 'api-security-removed', 'POST', 'backup_console_config_disable_post', '/api/console/backups/config/disable'],
  ['42450c7fbfdc', 'api-security-removed', 'PUT', 'backup_console_config_draft_put', '/api/console/backups/config/draft'],
  ['c5b5c437364b', 'api-security-removed', 'POST', 'backup_console_config_probes_post', '/api/console/backups/config/probes'],
  ['462226c9d43b', 'api-security-removed', 'GET', 'backup_console_config_probe_get', '/api/console/backups/config/probes/{probeId}'],
  ['0bccb6b6f32a', 'api-security-removed', 'GET', 'backup_console_recovery_get', '/api/console/backups/recovery'],
  ['b49d47d0e2e8', 'api-security-removed', 'GET', 'backup_console_runs_get', '/api/console/backups/runs'],
  ['ba4cb05bcde8', 'api-security-removed', 'POST', 'backup_console_runs_post', '/api/console/backups/runs'],
  ['47df5bbd9d56', 'api-security-removed', 'GET', 'backup_console_run_get', '/api/console/backups/runs/{runId}'],
  ['2916a4995270', 'api-security-removed', 'GET', 'backup_console_status_get', '/api/console/backups/status'],
]);

export function approvedEpochTransition(baseSha, baseEpoch, candidateEpoch, { baseSpec, baseUpdate, baseFrontend, reviewedBase } = {}) {
  if (baseSha === 'ed11a58d1c92f749d67e2d0db2c3d251c0bc5c87' && baseEpoch === 3 && candidateEpoch === 4) return { from: 3, to: 4 };
  if (baseEpoch !== 4 || candidateEpoch !== 5) return undefined;
  if (baseSha === REVIEWED_EPOCH_FOUR_BASE_SHA) return { from: 4, to: 5 };
  if (
    baseSpec &&
    baseUpdate &&
    baseFrontend &&
    reviewedBase?.spec &&
    reviewedBase.update &&
    reviewedBase.frontend &&
    isDeepStrictEqual(baseSpec, reviewedBase.spec) &&
    isDeepStrictEqual(baseUpdate, reviewedBase.update) &&
    isDeepStrictEqual(baseFrontend, reviewedBase.frontend)
  )
    return { from: 4, to: 5 };
  return undefined;
}

export function assertComparisonManifestEpoch({
  baseSpec,
  candidateSpec,
  baseUpdate,
  baseFrontend,
  candidateUpdate,
  candidateFrontend,
  baseSha,
  reviewedBase,
}) {
  const baseEpoch = validateManifestEpoch(baseSpec, baseUpdate, baseFrontend, 'Approved base');
  const candidateEpoch = validateManifestEpoch(candidateSpec, candidateUpdate, candidateFrontend, 'Candidate');

  if (candidateEpoch !== baseEpoch) {
    assert.ok(
      approvedEpochTransition(baseSha, baseEpoch, candidateEpoch, { baseSpec, baseUpdate, baseFrontend, reviewedBase }),
      'API epoch changed without an approved OpenAPI compatibility policy',
    );
  }
  return candidateEpoch;
}

export function assertBreakingComparison({ stdout, status, transition }) {
  let issues;
  try {
    issues = JSON.parse(stdout);
  } catch (error) {
    throw new Error('oasdiff JSON comparison output is invalid', { cause: error });
  }
  assert.ok(Array.isArray(issues), 'oasdiff JSON comparison output must be an array');
  const errors = issues.filter(issue => issue?.level === 3 || issue?.level === 'ERR');

  if (transition?.from === 4 && transition.to === 5) {
    // Source: exact reviewed oasdiff --flatten-allof ERR evidence from PR #1152.
    // Compare the full multiset, not merely an allowlist of fingerprints.
    const signature = issue => [issue.fingerprint, issue.id, issue.operation ?? null, issue.operationId ?? null, issue.path ?? null];
    const actual = errors.map(signature).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const expected = [...REVIEWED_AUTH_TRANSITION_ERR].sort((a, b) => a[0].localeCompare(b[0]));
    assert.deepEqual(actual, expected, 'oasdiff ERR issues differ from the complete reviewed auth transition');
    assert.equal(status, errors.length ? 1 : 0, 'oasdiff exit does not match reported ERR issues');
    return;
  }
  if (transition) {
    assert.deepEqual(transition, { from: 3, to: 4 });
    const outside = errors.filter(issue => {
      const path = issue?.path ?? '';
      const id = issue?.id ?? '';
      // These exact response fingerprints describe the reviewed archive and MCP 400 corrections.
      if (
        issue.operation === 'GET' &&
        path === '/api/v1/persistence/projects/{projectId}/archive' &&
        id === 'response-property-any-of-added'
      ) {
        return !['138e377c02e8', '9abf9facdfc1', 'fb05c818ecf3'].includes(issue.fingerprint);
      }
      if (issue.operation === 'POST' && id === 'response-required-property-removed') {
        const expected =
          path === '/mcp'
            ? ['f77122ab7504', 'c35b8b731e8f']
            : path === '/api/projects/{projectId}/modules/mcp/streamable'
              ? ['d8e15d2f1c0d', '4b5a75f1fb48']
              : [];
        return !expected.includes(issue.fingerprint);
      }
      // Limit approval to persistence wire constraints and MCP POST responses.
      if (/^\/api\/v1\/persistence(?:\/|$)/u.test(path)) {
        return !/^(?:request-(?:body|property|parameter|header|additional-properties)|new-required-request-property|response-property-pattern|response-property-format|response-property-max|response-property-min)/u.test(
          id,
        );
      }
      return !(
        issue.operation === 'POST' &&
        (path === '/mcp' || path === '/api/projects/{projectId}/modules/mcp/streamable') &&
        /^response-(?:body|property|schema|header)/u.test(id)
      );
    });
    assert.equal(outside.length, 0, `oasdiff reported breaking changes outside approved epoch transition: ${JSON.stringify(outside)}`);
    assert.equal(status, errors.length ? 1 : 0, 'oasdiff exit does not match reported ERR issues');
    return;
  }
  assert.equal(errors.length, 0, `oasdiff reported breaking changes: ${JSON.stringify(errors)}`);
  assert.equal(status, 0, 'oasdiff failed despite reporting no ERR issues');
}
