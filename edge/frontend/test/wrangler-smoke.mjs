import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export async function startWrangler({ config, port, readyURL, cwd, timeout = 30000 }) {
  const child = spawn(
    'edge/frontend/node_modules/.bin/wrangler',
    ['dev', '--config', config, '--local', '--ip', '127.0.0.1', '--port', String(port)],
    { cwd, detached: true, stdio: 'inherit' },
  );
  let launchError;
  let stopped = false;
  child.on('error', error => {
    launchError = error;
  });
  const closed = new Promise(resolve => {
    child.once('close', () => {
      stopped = true;
      resolve();
    });
  });

  async function stop() {
    if (!stopped) {
      child.kill('SIGTERM');
      await Promise.race([closed, delay(2000, undefined, { ref: false })]);
    }
    if (child.pid !== undefined) {
      // Wrangler launches its CLI and workerd below the package shim.
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    await closed;
  }

  try {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (launchError) throw launchError;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Wrangler exited before readiness (${child.exitCode ?? child.signalCode}): ${config}`);
      }
      const response = await fetch(readyURL, { signal: AbortSignal.timeout(1000) }).catch(() => null);
      const ready = response?.ok;
      await response?.body?.cancel();
      if (ready) return { [Symbol.asyncDispose]: stop };
      await delay(250);
    }
    throw new Error(`Wrangler did not become ready at ${readyURL}: ${config}`);
  } catch (error) {
    await stop();
    throw error;
  }
}
