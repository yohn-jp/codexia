import assert from 'node:assert/strict';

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

// The approved initial-install correction is bound to the reviewed base.
// Every later same-epoch comparison still requires zero breaking issues.
export function approvedEpochTransition(baseSha, baseEpoch, candidateEpoch) {
  if (baseSha === 'ed11a58d1c92f749d67e2d0db2c3d251c0bc5c87' && baseEpoch === 3 && candidateEpoch === 4) return { from: 3, to: 4 };
  // The subsequent main update changes only jose and its lockfile, not the approved API contract.
  if (baseSha === 'fa0d605efa697da560d1f1e234768134ef3df2fb' && baseEpoch === 4 && candidateEpoch === 5) return { from: 4, to: 5 };
  // The following main update changes only dependency policy, Renovate and CI certification wiring, not the API contract.
  if (baseSha === '56855a1716ad0ce149cdcd86c47053918173dca4' && baseEpoch === 4 && candidateEpoch === 5) return { from: 4, to: 5 };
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
}) {
  const baseEpoch = validateManifestEpoch(baseSpec, baseUpdate, baseFrontend, 'Approved base');
  const candidateEpoch = validateManifestEpoch(candidateSpec, candidateUpdate, candidateFrontend, 'Candidate');

  if (candidateEpoch !== baseEpoch) {
    assert.ok(
      approvedEpochTransition(baseSha, baseEpoch, candidateEpoch),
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
    // PR #1151 admits a new cookie name and corrects the consent/backup
    // operations that already require that cookie at runtime.
    const reviewed = new Set([
      '5ac534f90bb8',
      'd4ac313fa22d',
      'b8888d600ceb',
      '5edc225a60bd',
      '777a7d416cc7',
      '0729b4686ecc',
      '42450c7fbfdc',
      'c5b5c437364b',
      '462226c9d43b',
      '0bccb6b6f32a',
      'b49d47d0e2e8',
      'ba4cb05bcde8',
      '47df5bbd9d56',
      '2916a4995270',
    ]);
    const outside = errors.filter(issue => !reviewed.has(issue.fingerprint));
    assert.equal(outside.length, 0, `oasdiff reported breaking changes outside auth transition: ${JSON.stringify(outside)}`);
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
