import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiRequestUrl } from './api-request-url.js';

test('author API requests stay on the current origin', () => {
  assert.equal(apiRequestUrl('/api/session'), '/api/session');
  assert.throws(() => apiRequestUrl('/oauth/consent'), /same-origin Codexia API/u);
  assert.throws(() => apiRequestUrl('//api.example.test/api/session'), /same-origin Codexia API/u);
  assert.throws(() => apiRequestUrl('/api\\\\session'), /same-origin Codexia API/u);
});
