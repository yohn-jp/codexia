#!/usr/bin/env node
/**
 * Synthetic first-deployment journey for terminal acceptance: the real guided session and engine on a fixture world,
 * driven through the real terminal presentation. `ansible-playbook` and the Cloudflare edge are fixture executables;
 * nothing here contacts Cloudflare, GitHub, a VM or any production system. Pairs with pty-journey.py.
 */
import fs from 'node:fs';
import path from 'node:path';
import { finalExit } from './bootstrap.mjs';
import { createDiagnostics } from './diagnostics.mjs';
import { outputsOf, r4Infrastructure, scenario } from './integration.fixture.mjs';
import { createLifecycle } from './lifecycle.mjs';
import { createTerminalPresentation } from './presentation.mjs';
import { EXIT, runLocalBootstrap } from './session.mjs';

if (process.env.CODEXIA_PTY_FIXTURE !== '1') {
  process.stderr.write('PTY fixture only: set CODEXIA_PTY_FIXTURE=1 to enable this synthetic adapter.\n');
  process.exitCode = 2;
} else {
  const s = scenario('r4');
  try {
    // The same termination wiring as the real entry (buildDeps): Ctrl+C requests a stop, an answer given while stopping is discarded.
    const lifecycle = createLifecycle();
    const terminal = createTerminalPresentation({
      input: process.stdin,
      output: process.stdout,
      signal: lifecycle.signal,
      onInterrupt: () => lifecycle.requestStop(),
    });
    const ui = {
      ...terminal,
      approve: async request => {
        const approved = await lifecycle.guard(() => terminal.approve(request));
        if (approved && request.id === 'owner-registered') {
          const registered = s.readWorld();
          if (registered.host.backend.state !== 'setup') throw new Error('Owner 登録前に通常Backendを起動してはならない');
          registered.host.database.authState = 'unprepared';
          fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(registered));
        }
        return approved;
      },
    };
    s.deps.ui = ui;
    s.deps.lifecycle = lifecycle;
    s.deps.progress = { sink: null };
    s.deps.multiStage = true;
    s.deps.timeZone = process.env.TZ;
    s.deps.summaryFacts = () => ({ origin: 'https://example.test', managementHostname: 'ssh.example.test' });
    s.deps.resumeCommand = () =>
      'sudo -u codexia -H /usr/bin/codexia-bootstrap run --release-tag v0.0.0-fixture --public-origin https://example.test --management-hostname ssh.example.test';
    s.deps.diagnostics = createDiagnostics({ command: 'run' });
    s.env.SETUP_IMAGE = (await s.deps.acquireRelease()).admission.certificate.image;
    r4Infrastructure(s, { outputs: outputsOf });
    let requested = false;
    s.deps.protocol = {
      enabled: () => s.readWorld().edge.publicProtocolEnabled === true,
      paths: () => ['/mcp'],
      request: () => {
        requested = true;
      },
    };
    const changeInfrastructure = s.deps.engine.changeInfrastructure;
    s.deps.engine.changeInfrastructure = async (lock, config, input) => {
      if (!requested) return changeInfrastructure(lock, config, input);
      if (!(await input.confirm({ digest: 'a'.repeat(64), summary: {}, plan: { resource_changes: [] } })))
        return { status: 'NOT_APPROVED' };
      const world = s.readWorld();
      world.edge.publicProtocolEnabled = true;
      fs.writeFileSync(path.join(s.dir, 'world.json'), JSON.stringify(world));
      return { status: 'APPLIED' };
    };
    if (process.env.JOURNEY_FAIL_CONNECTOR === '1')
      s.deps.ports.ansible.run = async () => {
        throw Object.assign(new Error('x'), {
          code: 'ANSIBLE_STAGE_FAILED',
          diagnostic: {
            label: 'stage connector',
            kind: 'failed',
            exitCode: 2,
            signal: null,
            task: 'Install the connector unit',
            message: 'Unit codexia-cloudflared.service failed to start',
            censored: false,
            changed: 'REPORTED',
            origin: null,
            assertion: null,
            failures: [],
            warnings: 1,
            timeoutMs: null,
            readOnly: false,
          },
        });
      };
    const status = await runLocalBootstrap({ command: 'run', deps: s.deps });
    if (status === EXIT.OK && process.env.JOURNEY_NORMAL === '1') {
      const world = s.readWorld();
      if (world.host.backend.state !== 'running' || world.edge.publicProtocolEnabled !== true)
        throw new Error('通常稼働と外部MCPの公開が同一runで完了していない');
    }
    process.stdout.write(`\n[journey] 終了値 ${status}\n`);
    process.exitCode = finalExit(lifecycle.stopping, status);
  } finally {
    s.cleanup();
  }
}
