#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { createHandoffDeploymentOutputs, verifyLifecycleBackendPublication } from '../../deployment/handoff/verify-push.mjs';

/**
 * Derives the Backend deployment certificate from the existing certified generation and verification path: the selected
 * Backend publication run, its Verify provenance, the certificate artifact digest and the immutable OCI identities are all
 * verified by `verifyLifecycleBackendPublication` (the same verifier the handoff and first activation use). Nothing is
 * accepted as a manual input. The certificate is written exactly as the verifier re-serialised it.
 */
export async function resolveCertifiedCertificate({ publisherRunId, outputFile, mainSha, env = process.env, verify = verifyLifecycleBackendPublication, createOutputs = createHandoffDeploymentOutputs }) {
  const result = await verify(publisherRunId, { env });
  const outputs = createOutputs(result);
  assert.equal(outputs.verifiedMainSha, mainSha, 'The certified Backend does not describe this release main commit');
  fs.writeFileSync(outputFile, Buffer.from(outputs.fullCertificate, 'base64'), { mode: 0o600, flag: 'wx' });
  return { image: outputs.fullImage, verifiedMainSha: outputs.verifiedMainSha };
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file://').href) {
  const { values } = parseArgs({ options: { 'publisher-run-id': { type: 'string' }, out: { type: 'string' }, 'main-sha': { type: 'string' } }, strict: true });
  assert.match(values['publisher-run-id'] ?? '', /^[1-9][0-9]{0,15}$/u, '--publisher-run-id is required');
  const result = await resolveCertifiedCertificate({ publisherRunId: Number(values['publisher-run-id']), outputFile: values.out, mainSha: values['main-sha'] });
  console.log(`Resolved the certified Backend ${result.image}`);
}
