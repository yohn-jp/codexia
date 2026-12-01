#!/usr/bin/env node
// Plan admission for the Cloudflare IaC (docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc). It reads the JSON that
// OpenTofu itself produces (`tofu show -json <plan>`) and decides whether the plan stays inside the declared
// ownership boundary. It never calls Cloudflare and never changes State; reconciliation stays in OpenTofu.
//
//   tofu show -json plan.tfplan | node plan-guard.mjs [--allow-create ADDR,...] [--allow-update ADDR,...] [--contract FILE]
//
// STOP (exit 3) when the plan would
//   - delete or replace any resource, however it is spelled;
//   - touch a resource outside the import contract (including a shared policy body);
//   - create a resource the caller did not attest as observed-absent (a lost State must never duplicate resources);
//   - update a resource the caller did not approve (import residue, drift, Secret rotation).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultContract = path.resolve(here, '../../../deploy/opentofu/cloudflare/import-contract.json');

const baseAddress = (address) => address.replace(/\[[^\]]*\]$/u, '');
const csv = (value) => new Set((value ?? '').split(',').map((s) => s.trim()).filter(Boolean));

export function guard(plan, { contract, allowCreate = new Set(), allowUpdate = new Set() }) {
  const violations = [];
  const summary = { create: 0, update: 0, delete: 0, replace: 0, noop: 0, read: 0 };
  const known = new Set(Object.keys(contract.resources));
  const note = (code, address, detail) => violations.push({ code, address, detail });
  if (plan.format_version === undefined || !Array.isArray(plan.resource_changes)) note('invalid-plan', '-', 'input is not an OpenTofu JSON plan');
  for (const change of plan.resource_changes ?? []) {
    const { address, mode } = change;
    const actions = change.change?.actions ?? [];
    if (mode === 'data') { summary.read += 1; continue; }
    if (!known.has(baseAddress(address))) note('unmanaged-resource', address, 'not declared in the import contract; shared or foreign resources are never managed');
    const deletes = actions.includes('delete');
    if (deletes) {
      summary[actions.includes('create') ? 'replace' : 'delete'] += 1;
      note(actions.includes('create') ? 'replacement' : 'deletion', address, 'deleting or replacing a resource is not admitted by this guard');
      continue;
    }
    if (actions.length === 1 && actions[0] === 'no-op') { summary.noop += 1; continue; }
    if (actions.length === 1 && actions[0] === 'read') { summary.read += 1; continue; }
    if (actions.includes('create')) {
      summary.create += 1;
      if (!allowCreate.has(address)) note('unattested-create', address, 'creation requires a prior observation that no such resource exists (State loss is not proof of absence)');
    } else if (actions.includes('update')) {
      summary.update += 1;
      const secret = contract.resources[baseAddress(address)]?.secretNotRestored;
      const rotates = secret && change.change.before?.client_secret_version !== change.change.after?.client_secret_version;
      if (rotates && !allowUpdate.has(address)) note('secret-rotation', address, 'the Service Token secret version changes; rotation needs explicit independent approval');
      else if (!allowUpdate.has(address)) note('unapproved-update', address, 'an in-place update was not approved (import residue, drift or an intended change must be reviewed first)');
    } else {
      note('unknown-action', address, `unsupported actions: ${actions.join(',')}`);
    }
  }
  return { verdict: violations.length ? 'STOP' : 'PASS', summary, violations };
}

function parse(argv) {
  const options = { contract: defaultContract, allowCreate: new Set(), allowUpdate: new Set() };
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--contract') options.contract = path.resolve(argv[i + 1]);
    else if (argv[i] === '--allow-create') options.allowCreate = csv(argv[i + 1]);
    else if (argv[i] === '--allow-update') options.allowUpdate = csv(argv[i + 1]);
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parse(process.argv.slice(2));
    const plan = JSON.parse(readFileSync(0, 'utf8'));
    const result = guard(plan, { ...options, contract: JSON.parse(readFileSync(options.contract, 'utf8')) });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.verdict === 'PASS' ? 0 : 3;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
