// Existing destructive acceptance runs only on the proven disposable lifecycle host, never on an installed Bootstrap.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { account, run } from '../host/common.mjs';
import { groupExclusive, readIdentity, rootRun } from '../local/operator.mjs';
import { removeVm } from '../local/operator-uninstall.mjs';

const proof = '/run/codexia-lifecycle-disposable';
const info = fs.lstatSync(proof);
const expected = { uid: Number(process.argv[2]), gid: Number(process.argv[3]) };
assert.ok(
  info.isFile() &&
    info.uid === 0 &&
    (info.mode & 0o777) === 0o600 &&
    process.argv.length === 5 &&
    fs.readFileSync(proof, 'utf8') === process.argv[4] &&
    !fs.existsSync('/usr/lib/codexia-bootstrap'),
);
const service = await account('codexia');
assert.deepEqual({ uid: service.uid, gid: service.gid }, expected);
const external = '/home/codexia/codexia-external-backup';
const other = '/var/tmp/codexia-uninstall-unrelated';
fs.writeFileSync(other, 'keep', { flag: 'wx' });
fs.mkdirSync(external);
await run('/usr/bin/mount', ['-t', 'tmpfs', 'tmpfs', external]);
try {
  fs.writeFileSync(`${external}/backup.age`, 'external');
  await assert.rejects(removeVm(service, expected, { rootRun, readIdentity, groupExclusive }));
  assert.equal(fs.readFileSync(`${external}/backup.age`, 'utf8'), 'external');
  assert.equal((await account('codexia')).uid, expected.uid);
  assert.ok(fs.existsSync('/home/codexia/.config') && fs.existsSync('/etc/codexia'));
} finally {
  await run('/usr/bin/umount', [external]);
}
await removeVm(service, expected, { rootRun, readIdentity, groupExclusive });
await removeVm(null, expected, { rootRun, readIdentity, groupExclusive });
assert.equal(await account('codexia'), null);
assert.ok(!fs.existsSync('/home/codexia') && !fs.existsSync('/var/lib/codexia-origin') && !fs.existsSync('/etc/codexia'));
assert.equal(fs.readFileSync(other, 'utf8'), 'keep');
fs.unlinkSync(other);
process.stdout.write('uninstall acceptance passed\n');
