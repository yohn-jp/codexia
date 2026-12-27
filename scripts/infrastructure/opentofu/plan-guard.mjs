#!/usr/bin/env node
// Plan admission for the Cloudflare IaC (docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc). It reads the JSON that
// OpenTofu itself produces (`tofu show -json <plan>`) and decides whether the plan stays inside the declared
// ownership boundary. It never calls Cloudflare and never changes State; reconciliation stays in OpenTofu.
//
//   tofu show -json plan.tfplan | node plan-guard.mjs [--allow-create ADDR,...] [--allow-update ADDR,...]
//                                                      [--allow-rotate ADDR,...] [--allow-delete ADDR,...] [--contract FILE]
//
// STOP (exit 3) when the plan would
//   - replace any resource (except a requested reissue of a contract-declared instance approved with --allow-rotate), or delete one
//     that is not a declared transition resource approved with --allow-delete
//     (a dedicated optional resource such as the public-protocol Bypass when its input goes true -> false);
//   - touch a resource outside the import contract (including a shared policy body);
//   - create a resource the caller did not attest as observed-absent (a lost State must never duplicate resources);
//   - update a resource the caller did not approve (import residue, drift), or, on an address the caller limited to
//     named attributes, change any other attribute (an explicit false observed as null has no effect and is ignored);
//   - change or leave unknown a Secret-bearing attribute (Service Token rotation) without the separate --allow-rotate.
//     --allow-update never authorises a rotation, and --allow-rotate is required even when the value is merely unknown.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultContract = path.resolve(here, '../../../deploy/opentofu/cloudflare/import-contract.json');

const baseAddress = address => address.replace(/\[[^\]]*\]$/u, '');
const csv = value =>
  new Set(
    (value ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean),
  );

export function guard(
  plan,
  {
    contract,
    allowCreate = new Set(),
    allowUpdate = new Set(),
    allowRotate = new Set(),
    allowDelete = new Set(),
    limitUpdates = {},
    removePublicIngressOnly = new Set(),
    removePathlessPublicIngressOnly = new Set(),
    // Uninstall: an approved address of the contract may be deleted; nothing else about the rules changes.
    removal = false,
  },
) {
  const violations = [];
  const summary = { create: 0, update: 0, delete: 0, replace: 0, noop: 0, read: 0 };
  const known = new Set(Object.keys(contract.resources));
  const note = (code, address, detail) => violations.push({ code, address, detail });
  if (plan.format_version === undefined || !Array.isArray(plan.resource_changes))
    note('invalid-plan', '-', 'input is not an OpenTofu JSON plan');
  for (const change of plan.resource_changes ?? []) {
    const { address, mode } = change;
    const actions = change.change?.actions ?? [];
    if (mode === 'data') {
      summary.read += 1;
      continue;
    }
    if (!known.has(baseAddress(address)))
      note('unmanaged-resource', address, 'not declared in the import contract; shared or foreign resources are never managed');
    if (actions.includes('delete')) {
      if (actions.includes('create')) {
        summary.replace += 1;
        // Only a replacement asked for by address, of an instance the contract declares reissuable, under its rotation grant.
        const reissue =
          change.action_reason === 'replace_by_request' &&
          contract.resources[baseAddress(address)]?.reissuable?.includes(address) &&
          allowRotate.has(address);
        if (!reissue) note('replacement', address, 'replacing a resource is never admitted by this guard');
      } else {
        summary.delete += 1;
        const entry = contract.resources[baseAddress(address)];
        if (!removal && !entry?.transitionDelete) note('deletion', address, 'only declared transition resources may be deleted');
        else if (!allowDelete.has(address))
          note(
            'unapproved-deletion',
            address,
            'deleting a dedicated optional resource needs an explicit approved transition (--allow-delete)',
          );
      }
      continue;
    }
    if (actions.length === 1 && actions[0] === 'no-op') {
      summary.noop += 1;
      continue;
    }
    if (actions.length === 1 && actions[0] === 'read') {
      summary.read += 1;
      continue;
    }
    if (actions.includes('create')) {
      summary.create += 1;
      if (!allowCreate.has(address))
        note(
          'unattested-create',
          address,
          'creation requires a prior observation that no such resource exists (State loss is not proof of absence)',
        );
    } else if (actions.includes('update')) {
      summary.update += 1;
      const secret = contract.resources[baseAddress(address)]?.secretNotRestored;
      const { before, after, after_unknown: unknown } = change.change;
      // A Secret-bearing attribute that changes, or that the plan cannot prove unchanged, is a rotation.
      const rotates =
        Boolean(secret) &&
        (before?.client_secret_version !== after?.client_secret_version ||
          secret.some(attribute => unknown?.[attribute] === true) ||
          unknown?.client_secret_version === true);
      if (rotates && !allowRotate.has(address))
        note(
          'secret-rotation',
          address,
          'the Service Token secret changes or is unknown after apply; rotation needs its own explicit independent approval (--allow-rotate)',
        );
      else if (!rotates && !allowUpdate.has(address))
        note(
          'unapproved-update',
          address,
          'an in-place update was not approved (import residue, drift or an intended change must be reviewed first)',
        );
      const limit = limitUpdates[address];
      if (limit) {
        const beyond = Object.keys({ ...before, ...after, ...unknown }).filter(
          name =>
            !limit.includes(name) &&
            (unknown?.[name] === true || JSON.stringify(before?.[name]) !== JSON.stringify(after?.[name])) &&
            !(before?.[name] === false && after?.[name] === null),
        );
        if (beyond.length) note('unapproved-attribute', address, `this transition may not change: ${beyond.sort().join(', ')}`);
      }
      // Closing public paths may only drop ingress rules that skip Access: every other rule and setting stays as it was, in order.
      if (removePathlessPublicIngressOnly.has(address)) {
        const rules = before?.config?.ingress;
        const kept = rules?.filter(rule => !(rule.hostname && !rule.path && !rule.origin_request?.access));
        const unresolved = value =>
          value === true || (value !== null && typeof value === 'object' && Object.values(value).some(unresolved));
        if (
          unresolved(unknown?.config) ||
          !kept ||
          rules.length - kept.length !== 3 ||
          JSON.stringify({ ...before.config, ingress: kept }) !== JSON.stringify(after?.config)
        )
          note('unapproved-ingress', address, 'this repair may only remove three pathless public rules');
      }
      if (removePublicIngressOnly.has(address)) {
        const kept = before?.config?.ingress?.filter(rule => !rule.path || rule.origin_request?.access);
        if (unknown?.config === true || !kept || JSON.stringify({ ...before.config, ingress: kept }) !== JSON.stringify(after?.config))
          note('unapproved-ingress', address, 'this transition may only remove public path rules');
      }
    } else {
      note('unknown-action', address, `unsupported actions: ${actions.join(',')}`);
    }
  }
  return { verdict: violations.length ? 'STOP' : 'PASS', summary, violations };
}

function parse(argv) {
  const options = {
    contract: defaultContract,
    allowCreate: new Set(),
    allowUpdate: new Set(),
    allowRotate: new Set(),
    allowDelete: new Set(),
  };
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--contract') options.contract = path.resolve(argv[i + 1]);
    else if (argv[i] === '--allow-create') options.allowCreate = csv(argv[i + 1]);
    else if (argv[i] === '--allow-update') options.allowUpdate = csv(argv[i + 1]);
    else if (argv[i] === '--allow-rotate') options.allowRotate = csv(argv[i + 1]);
    else if (argv[i] === '--allow-delete') options.allowDelete = csv(argv[i + 1]);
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
