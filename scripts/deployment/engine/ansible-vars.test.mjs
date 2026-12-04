import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrapAnsibleVariables } from './ansible-vars.mjs';

const image = 'ghcr.io/o/codexia-backend@sha256:' + 'a'.repeat(64);
const base = ({ requiredApprovals, bootstrapResume }) => ({
  admission: { stages: ['host', 'secrets', 'base'], installIntent: true, route: 'R4' }, image,
  host: { hostId: 'h', topology: {}, database: { state: 'absent' } },
  plan: { requiredApprovals, observation: { state: { D: 'absent' }, ...(bootstrapResume ? { bootstrapResume } : {}) } },
  candidateFrontend: { identity: { format: 'codexia-frontend-identity/v1' } }, edge: { origin: 'https://example.test' },
});
const vars = input => { try { return bootstrapAnsibleVariables(input); } catch (error) { return error; } };

test('the approved exact plan alone authorises database initialization, with the certified immutable Full image', () => {
  const result = vars(base({ requiredApprovals: ['database-initialization'] }));
  assert.ok(!(result instanceof Error), result.message);
  assert.equal(result.codexia_database_initialization_approved, true);
  assert.equal(result.codexia_auth_bootstrap_image, image);
  assert.equal(result.codexia_auth_continuation_approved, undefined);
});

test('without the approval nothing is authorised, and a bad image is refused', () => {
  const result = vars(base({ requiredApprovals: [] }));
  assert.ok(!(result instanceof Error), result.message);
  assert.equal(result.codexia_database_initialization_approved, false);
  assert.ok(vars({ ...base({ requiredApprovals: [] }), image: 'ghcr.io/o/b:latest' }) instanceof Error);
});
