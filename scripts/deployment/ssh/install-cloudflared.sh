#!/usr/bin/env bash
set -euo pipefail
umask 077
readonly root="$(cd -- "${BASH_SOURCE[0]%/*}/../../.." && pwd)"
readonly runner_temp="${RUNNER_TEMP:?Missing GitHub Actions runner temporary directory}"
readonly target="$runner_temp/cloudflared"
[[ -d $runner_temp && ! -L $runner_temp ]]
[[ ! -e $target && ! -L $target ]]
node --input-type=module - "$root" "$runner_temp" <<'NODE'
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.argv[2];
const runner = process.argv[3];
const { aquaToolIdentity, prepareAquaTools } = await import(pathToFileURL(join(root, 'scripts/shared/aqua.mjs')).href);
const { cloudflared } = await prepareAquaTools({ names: ['cloudflared'], rootDirectory: join(runner, 'codexia-aqua') });
if (createHash('sha256').update(await readFile(cloudflared)).digest('hex') !== aquaToolIdentity('cloudflared').archiveSha256) {
  throw new Error('Pinned cloudflared checksum mismatch');
}
const stage = await mkdtemp(join(runner, '.cloudflared-'));
try {
  const executable = join(stage, 'cloudflared');
  await copyFile(cloudflared, executable);
  await chmod(executable, 0o700);
  await rename(executable, join(runner, 'cloudflared'));
} finally {
  await rm(stage, { recursive: true, force: true });
}
NODE
"$target" version
