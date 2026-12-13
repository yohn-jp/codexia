import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { cleanupRigs, index, rig, waitFor } from './cf-rig.fixture.mjs';

afterEach(cleanupRigs);

describe('termination through the real main signal path', () => {
  it('stops cf preparation: the npm child is killed and nothing is left behind', async () => {
    const r = rig({ holds: ['ci'] });
    try {
      const done = r.start();
      await waitFor(r.ctlFile('ci-started'), 8000, () => r.lines.join('|'));
      process.emit('SIGTERM');
      r.assertShutdown(await done);
      assert.equal(
        r.events().some(event => /^login|^create|^logout/.test(event)),
        false,
        'cf never ran',
      );
    } finally {
      r.cleanup();
    }
  });

  it('ends an approval wait without starting the approved operation', async () => {
    let seen;
    const pending = new Promise(resolve => {
      seen = resolve;
    });
    const r = rig({
      holds: [],
      approver: request => {
        seen(request.id);
        return new Promise(() => {});
      },
    });
    try {
      r.release('login');
      const done = r.start();
      assert.equal(await pending, 'cf-token:observation');
      process.emit('SIGTERM');
      r.assertShutdown(await done);
      assert.equal(
        r.events().some(event => event.startsWith('create-start')),
        false,
        'token creation was never started',
      );
    } finally {
      r.cleanup();
    }
  });

  it('kills the Device Flow child before logout and credential removal, so no credential is recreated', async () => {
    const r = rig({});
    try {
      const done = r.start();
      await waitFor(r.ctlFile('login-started'));
      process.emit('SIGTERM');
      r.assertShutdown(await done);
      const events = r.events();
      assert.ok(index(events, /^login-start/) >= 0);
      assert.equal(index(events, /^login-done/), -1);
      assert.ok(events.includes('logout alive=0'), `logout ran only after the login child exited: ${events.join(' | ')}`);
    } finally {
      r.cleanup();
    }
  });

  it('lets an in-flight token creation finish, then revokes that token before logout', async () => {
    const r = rig({ holds: ['create'] });
    try {
      r.release('login');
      const done = r.start();
      await waitFor(r.ctlFile('create-started'));
      process.emit('SIGTERM');
      r.release('create');
      r.assertShutdown(await done);
      const events = r.events();
      const created = index(events, /^create-done/);
      const deleted = index(events, /^delete /);
      const logout = index(events, /^logout/);
      assert.ok(created >= 0 && deleted > created && logout > deleted, `create → delete → logout: ${events.join(' | ')}`);
      assert.match(events[deleted], new RegExp(events[created].split(' ')[1]), 'the token created during shutdown is the one revoked');
    } finally {
      r.cleanup();
    }
  });

  it('aborts a pending verify, revokes the just-created token and then logs out', async () => {
    const r = rig({ holds: ['verify'] });
    try {
      r.release('login');
      const done = r.start();
      await waitFor(r.ctlFile('verify-started'));
      process.emit('SIGTERM');
      r.assertShutdown(await done);
      const events = r.events();
      assert.ok(index(events, /^create-done/) >= 0 && index(events, /^delete /) > index(events, /^create-done/));
      assert.ok(index(events, /^logout/) > index(events, /^delete /));
    } finally {
      r.cleanup();
    }
  });

  it('does not revoke, log out or clean up under a running deployment, and starts nothing after it', async () => {
    const r = rig({ command: 'run' });
    try {
      r.release('login');
      const done = r.start();
      await waitFor(r.ctlFile('deploy-started'));
      process.emit('SIGTERM');
      // Everything the deployment needs (tokens, credentials, lock) must still be in place while it runs.
      fs.appendFileSync(r.ctlFile('events.log'), 'MARK before-release\n');
      assert.equal(fs.existsSync(r.ctlFile('authed')), true);
      r.release('deploy');
      r.assertShutdown(await done);
      const events = r.events();
      const mark = index(events, /^MARK/);
      assert.ok(mark >= 0 && index(events, /^deployment-finished/) > mark);
      const firstCleanup = Math.min(
        ...['delete ', 'logout'].map(prefix => index(events, new RegExp(`^${prefix}`))).filter(position => position >= 0),
      );
      assert.ok(
        firstCleanup > index(events, /^deployment-finished/),
        `cleanup began only after the deployment finished: ${events.join(' | ')}`,
      );
      assert.equal(
        events.some(event => /^create-start .*-infrastructure$/.test(event)),
        false,
        'Cloudflare convergence never started after the stop request',
      );
      assert.match(r.lines.join('\n'), /中断/);
    } finally {
      r.cleanup();
    }
  });
});
