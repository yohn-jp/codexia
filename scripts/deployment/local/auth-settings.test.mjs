import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { stageOidcOrigins } from './auth-settings.mjs';

const active = [
  'CODEXIA_PUBLIC_ORIGIN=https://codexia.example.com',
  'CODEXIA_OAUTH_INTROSPECTION_CLIENT_ID=introspection',
  'CODEXIA_OAUTH_OWNER_SUBJECT=owner',
  'CODEXIA_OAUTH_OWNER_CLIENT_IDS=ios',
  '',
].join('\n');

test('許可originは承認後にだけステージし、R6前・plan・未承認・不正な指定では書き込まない', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codexia-auth-settings-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const stateDirectory = path.join(home, 'state');
  fs.mkdirSync(stateDirectory, { mode: 0o700 });
  fs.mkdirSync(path.join(home, '.config/codexia-auth'), { recursive: true });
  const staged = path.join(home, '.config/codexia-auth/runtime.env');
  fs.writeFileSync(staged, active, { mode: 0o600 });
  let shown = [];
  const run = (value, { apply = true, approved = true } = {}) => {
    const approve = async ({ details }) => {
      shown = details;
      return approved;
    };
    return stageOidcOrigins({ value, serviceHome: home, stateDirectory, apply, approve, notice: () => {} });
  };
  const origin = 'https://idp.example.com';

  // Owner が確定していても、R6 の配備記録がなければ変更しない。
  await assert.rejects(run(origin), /R6/u);
  fs.writeFileSync(path.join(stateDirectory, 'deployed-release.json'), '{}');

  assert.equal(await run(origin, { apply: false }), 'pending');
  assert.equal(await run(origin, { approved: false }), 'declined');
  // API が起動を拒否する非正規形は、ステージ前に拒否する。
  for (const value of [`${origin}/path`, 'https://IdP.example.com', `${origin}:443`, `${origin}:99999`, `${origin}:08443`, 'https://[::1]'])
    await assert.rejects(run(value), /HTTPS origin/u, value);
  assert.equal(fs.readFileSync(staged, 'utf8'), active);

  assert.equal(await run(origin), 'staged');
  assert.equal(fs.readFileSync(staged, 'utf8'), `${active}CODEXIA_OIDC_ALLOWED_ORIGINS=${origin}\n`);
  assert.equal(await run(origin), 'unchanged');
  assert.equal(await run(''), 'staged');
  assert.deepEqual(shown, [`解除: 許可origin ${origin}`]);
  assert.equal(fs.readFileSync(staged, 'utf8'), active);
});
