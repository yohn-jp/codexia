import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { stageAuthSettings } from './auth-settings.mjs';

const project = '00000000-0000-4000-8000-000000000001';
const active = [
  'CODEXIA_PUBLIC_ORIGIN=https://codexia.example.com',
  'CODEXIA_OAUTH_INTROSPECTION_CLIENT_ID=introspection',
  'CODEXIA_OAUTH_OWNER_SUBJECT=owner',
  'CODEXIA_OAUTH_OWNER_CLIENT_IDS=ios',
  '',
].join('\n');

test('認証設定は承認後に指定項目だけをステージし、plan・未承認・不正な指定では書き込まない', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codexia-auth-settings-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const stateDirectory = path.join(home, 'state');
  fs.mkdirSync(stateDirectory, { mode: 0o700 });
  fs.mkdirSync(path.join(home, '.config/codexia-auth'), { recursive: true });
  const staged = path.join(home, '.config/codexia-auth/runtime.env');
  fs.writeFileSync(staged, active, { mode: 0o600 });
  const inputFile = path.join(home, 'auth.json');
  const run = (input, { apply = true, approved = true } = {}) => {
    fs.writeFileSync(inputFile, JSON.stringify(input));
    return stageAuthSettings({ inputFile, serviceHome: home, stateDirectory, apply, approve: async () => approved, notice: () => {} });
  };
  const input = { mcpProjectAssignments: { 'mcp-client': [project] }, oidcAllowedOrigins: ['https://idp.example.com'] };

  assert.equal(await run(input, { apply: false }), 'pending');
  assert.equal(await run(input, { approved: false }), 'declined');
  await assert.rejects(run({ mcpProjectAssignments: { ios: [project] } }), /分ける/u);
  assert.equal(fs.readFileSync(staged, 'utf8'), active);

  assert.equal(await run(input), 'staged');
  assert.equal(
    fs.readFileSync(staged, 'utf8'),
    `${active}CODEXIA_OIDC_ALLOWED_ORIGINS=https://idp.example.com\nCODEXIA_OAUTH_MCP_CLIENT_IDS=mcp-client\nCODEXIA_OAUTH_MCP_PROJECT_ASSIGNMENTS={"mcp-client":["${project}"]}\n`,
  );
  assert.equal(await run(input), 'unchanged');
  // 書かない項目は保ち、空の指定は解除する。
  assert.equal(await run({ mcpProjectAssignments: {} }), 'staged');
  assert.equal(fs.readFileSync(staged, 'utf8'), `${active}CODEXIA_OIDC_ALLOWED_ORIGINS=https://idp.example.com\n`);
});
