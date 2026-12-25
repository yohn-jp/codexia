#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { createHandoffDeploymentOutputs, verifyLifecycleBackendPublication } from '../../deployment/handoff/verify-push.mjs';

/**
 * Derives the Backend deployment certificate of the selected Backend source (resolve-sources.mjs) from the existing certified generation and verification path: the selected
 * Backend publication run, its Verify provenance, the certificate Release asset digest and the immutable OCI identities are all
 * verified by `verifyLifecycleBackendPublication` (the same verifier the handoff and first activation use). Nothing is
 * accepted as a manual input. The certificate is written exactly as the verifier re-serialised it.
 */
export async function resolveCertifiedCertificate({
  publisherRunId,
  outputFile,
  backendSource,
  env = process.env,
  verify = verifyLifecycleBackendPublication,
  createOutputs = createHandoffDeploymentOutputs,
}) {
  const result = await verify(publisherRunId, { env });
  const outputs = createOutputs(result);
  assert.equal(outputs.verifiedMainSha, backendSource, 'The certified Backend does not describe the selected Backend source commit');
  fs.writeFileSync(outputFile, Buffer.from(outputs.fullCertificate, 'base64'), { mode: 0o600, flag: 'wx' });
  return { image: outputs.fullImage, verifiedMainSha: outputs.verifiedMainSha };
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file://').href) {
  const { values } = parseArgs({
    options: { 'publisher-run-id': { type: 'string' }, out: { type: 'string' }, 'backend-source': { type: 'string' } },
    strict: true,
  });
  assert.match(values['publisher-run-id'] ?? '', /^[1-9][0-9]{0,15}$/u, '--publisher-run-id is required');
  const result = await resolveCertifiedCertificate({
    publisherRunId: Number(values['publisher-run-id']),
    outputFile: values.out,
    backendSource: values['backend-source'],
  });
  console.log(`Resolved the certified Backend ${result.image}`);
}
