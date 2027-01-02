import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiRequestUrl } from './api-request-url.js';

test('author API requests stay on the current origin', () => {
  assert.equal(apiRequestUrl('/api/session'), '/api/session');
  assert.equal(apiRequestUrl('/api/consent'), '/api/consent');
  assert.throws(() => apiRequestUrl('/oauth/consent'), { name: 'Error' });
  assert.throws(() => apiRequestUrl('//api.example.test/api/session'), { name: 'Error' });
  assert.throws(() => apiRequestUrl('/api\\\\session'), { name: 'Error' });
});
