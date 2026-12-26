import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { withHostLock } from './lock.mjs';
import { destroyDeployment, ErroredStateRetained, readDeploymentResources } from './tofu.mjs';

// A stand-in `tofu` keeps its "State" in the working directory; its Plan deletes every recorded resource.
const fakeTofu = `#!${process.execPath}
const fs = require('node:fs');
const file = process.cwd() + '/fake-state.json';
const args = process.argv.slice(2);
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
if (args[0] === 'state') console.log(fs.readFileSync(file, 'utf8'));
if (args[0] === 'plan') fs.writeFileSync(args.find(a => a.startsWith('-out=')).slice(5), 'plan');
if (args[0] === 'show') console.log(JSON.stringify({ format_version: '1.2', resource_changes: read().resources.map(r => ({
  address: r.type + '.' + r.name, mode: 'managed', change: { actions: ['delete'], before: r.instances[0].attributes, after: null } })) }));
if (args[0] === 'apply') fs.writeFileSync(file, JSON.stringify({ resources: [] }));
`;

const address = 'cloudflare_dns_record.product';
const approvedTarget = { accountId: 'acc', zoneId: 'zone' };
const contract = { resources: { [address]: {} } };

function workspace() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codexia-removal-'));
  const directory = name => {
    const target = path.join(home, name);
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    return target;
  };
  const credentials = directory('.config/codexia-opentofu');
  for (const name of ['state.pgpass', 'state.passphrase']) fs.writeFileSync(path.join(credentials, name), 'secret\n', { mode: 0o600 });
  const moduleDirectory = directory('module');
  for (const name of ['versions.tf', '.terraform.lock.hcl']) fs.writeFileSync(path.join(moduleDirectory, name), '');
  const workingDirectory = directory('work');
  fs.writeFileSync(path.join(home, 'tofu'), fakeTofu, { mode: 0o700 });
  const resource = { mode: 'managed', type: 'cloudflare_dns_record', name: 'product', instances: [{ attributes: { id: 'dns' } }] };
  const state = path.join(workingDirectory, 'fake-state.json');
  fs.writeFileSync(state, JSON.stringify({ resources: [resource] }));
  return {
    home,
    moduleDirectory,
    workingDirectory,
    records: () => JSON.parse(fs.readFileSync(state, 'utf8')).resources.length,
    config: {
      serviceHome: home,
      socketDirectory: path.join(home, 'socket'),
      cliConfigFile: path.join(home, 'cli.tfrc'),
      tofuBinary: path.join(home, 'tofu'),
      workingDirectory,
      token: 'temporary-cloudflare-token',
    },
  };
}

const remove = (w, { existing = { [address]: 'dns' }, absent = [], approve = true } = {}) =>
  withHostLock(path.join(w.home, 'state'), lock =>
    destroyDeployment(lock, w.config, {
      moduleDirectory: w.moduleDirectory,
      contract,
      approvedTarget,
      observe: async () => ({ target: approvedTarget, existing, absent }),
      confirm: async () => approve,
    }),
  );

test('only the observed, approved resources are removed, and a rerun has nothing left', async () => {
  const w = workspace();
  try {
    assert.equal((await remove(w, { approve: false })).status, 'NOT_APPROVED');
    assert.equal(w.records(), 1);
    assert.equal((await remove(w)).status, 'REMOVED');
    assert.equal(w.records(), 0);
    assert.equal((await remove(w, { existing: {}, absent: [address] })).status, 'REMOVED');
  } finally {
    fs.rmSync(w.home, { recursive: true, force: true });
  }
});

test('a resource the observation does not identify as ours is never deleted', async () => {
  const w = workspace();
  try {
    await assert.rejects(remove(w, { existing: { [address]: 'other' } }), /not the observed resource/u);
    await assert.rejects(remove(w, { existing: {} }), /was not observed/u);
    // Called absent, yet the Plan would still delete it: unproven ownership.
    await assert.rejects(remove(w, { existing: {}, absent: [address] }), /unapproved-deletion/u);
    assert.equal(w.records(), 1);
  } finally {
    fs.rmSync(w.home, { recursive: true, force: true });
  }
});

test('reading never touches a retained State and stops on it', async () => {
  const w = workspace();
  const retained = path.join(w.workingDirectory, 'errored.tfstate');
  fs.writeFileSync(retained, 'retained', { mode: 0o600 });
  try {
    await assert.rejects(
      withHostLock(path.join(w.home, 'state'), lock => readDeploymentResources(lock, w.config, w)),
      ErroredStateRetained,
    );
    assert.equal(fs.readFileSync(retained, 'utf8'), 'retained');
  } finally {
    fs.rmSync(w.home, { recursive: true, force: true });
  }
});
