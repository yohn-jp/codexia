import assert from 'node:assert/strict';
import { BROWSER_SHARDS, VERIFICATION_GROUPS } from '../impact/contract.mjs';

// Runtime image identities shared by task input proofs and live browser preflight.
// Workflow download/mount and preflight consume these values from the exact checkout.
export const PLAYWRIGHT_IMAGE_DIGESTS = Object.freeze({
  chromium: 'sha256:d11b4fa1128d937fcda9dd0106d138b65c3e72cbad07d4801547aa66fc1c4725',
});

export const CHROMIUM_SQUASHFS = Object.freeze({
  // Independently pinned from the GHCR artifact's generation run; do not derive from the consumer pin.
  sourceImageDigest: 'sha256:d11b4fa1128d937fcda9dd0106d138b65c3e72cbad07d4801547aa66fc1c4725',
  reference: 'ghcr.io/yohn-jp/codexia/chromium-squashfs@sha256:96805bbd96fedc1e60df0db2b9e08b02fafd3e828e633832ea93e11862a66219',
  sha256: '794ab85bfcd72b1154fa8d07f7a904ff37e2bb6f7c536ce13e7f43c761202d5f',
});

const projectByShard = new Map(BROWSER_SHARDS.map(shard => [shard.id, shard.project]));

export function browserRuntimeRequirements(group) {
  const groupTasks = VERIFICATION_GROUPS[group];
  assert.ok(group.startsWith('browser-') && Array.isArray(groupTasks) && groupTasks.length > 0, 'Unknown CI browser group');
  const taskPrefix = `browser-${group.split('-')[1]}-`;
  const projects = new Set(
    groupTasks.map(task => {
      assert.ok(task.startsWith(taskPrefix), 'Browser group contains a foreign profile task');
      const project = projectByShard.get(task.slice(taskPrefix.length));
      assert.ok(project === 'chromium', `Unknown browser project: ${task}`);
      return project;
    }),
  );
  assert.ok(projects.has('chromium'), 'Every browser group must validate Chromium');
  return { projects, imageDigest: PLAYWRIGHT_IMAGE_DIGESTS.chromium };
}
