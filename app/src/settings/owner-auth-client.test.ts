import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyAuthFailure } from './owner-auth-client';

test('classifies Better Auth and WebAuthn failures by error code and ignores message text', () => {
  const cases = [
    ['SESSION_NOT_FRESH', 'reauth-required'],
    ['OWNER_SECURITY_REAUTH_REQUIRED', 'reauth-required'],
    ['OWNER_SECURITY_LAST_PASSKEY', 'last-passkey'],
    ['ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY', 'cancelled'],
    ['ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED', 'already-registered'],
    ['ERROR_INVALID_RP_ID', 'insecure-context'],
  ] as const;
  for (const [code, expected] of cases) assert.equal(classifyAuthFailure({ code, message: 'unrelated' }), expected);
  assert.equal(classifyAuthFailure({ message: 'Session is not fresh' }), 'unknown');
  assert.equal(classifyAuthFailure(new Error('last passkey')), 'unknown');
  assert.equal(classifyAuthFailure(undefined), 'unknown');
});
