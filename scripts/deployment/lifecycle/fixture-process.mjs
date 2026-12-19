import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';

export class FixtureCommandError extends Error {
  constructor(description, result) {
    super(`${description}: ${result.signal ?? result.code ?? 'process could not start'}`, { cause: result.error });
    this.name = 'FixtureCommandError';
    this.exitCode = result.code ?? 1;
    this.result = result;
  }
}

export function must(result, description) {
  if (result.code !== 0 || result.signal || result.error) throw new FixtureCommandError(description, result);
  return result;
}

// The children run only on the disposable lifecycle host; no shell interprets argv.
export function createFixtureProcess(environment) {
  function start(file, args = [], options = {}) {
    const { cwd, env, input, stdoutFile, stderrFile, timeoutMs, allowFailure = false } = options;
    const descriptors = new Map();
    function output(path) {
      if (!path) return 'pipe';
      if (!descriptors.has(path)) descriptors.set(path, openSync(path, options.append ? 'a' : 'w', 0o600));
      return descriptors.get(path);
    }
    let child;
    try {
      child = spawn(file, args, {
        cwd,
        env: { ...environment, ...env },
        detached: true,
        stdio: [input === undefined ? 'ignore' : 'pipe', output(stdoutFile), stderrFile ? output(stderrFile) : 'pipe'],
      });
    } finally {
      for (const descriptor of descriptors.values()) closeSync(descriptor);
    }
    let done = false;
    let failure;
    let timeout;
    let grace;
    const stdout = [];
    const stderr = [];
    function kill(signal = 'SIGTERM') {
      if (done || !child.pid) return false;
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
        return false;
      }
    }
    function terminate(signal = 'SIGTERM') {
      const sent = kill(signal);
      if (sent && signal !== 'SIGKILL' && !grace) {
        grace = setTimeout(() => kill('SIGKILL'), 1000);
        grace.unref();
      }
      return sent;
    }
    function collect(stream, chunks) {
      let bytes = 0;
      stream?.on('data', chunk => {
        if (failure) return;
        bytes += chunk.length;
        if (bytes > 16 * 1024 * 1024) {
          failure = new Error('Fixture command output exceeded 16 MiB; redirect it to a private log');
          kill('SIGKILL');
        } else chunks.push(chunk);
      });
    }
    collect(child.stdout, stdout);
    collect(child.stderr, stderr);
    if (input !== undefined) {
      child.stdin.on('error', error => {
        if (error.code !== 'EPIPE') failure ??= error;
      });
      child.stdin.end(input);
    }
    if (timeoutMs) {
      timeout = setTimeout(() => {
        failure ??= new Error(`Fixture command timed out after ${timeoutMs} ms`);
        terminate();
      }, timeoutMs);
      timeout.unref();
    }
    const settled = new Promise(resolve => {
      child.on('error', error => {
        failure ??= error;
      });
      child.on('close', (code, signal) => {
        done = true;
        clearTimeout(timeout);
        clearTimeout(grace);
        resolve({
          code,
          signal,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
          error: failure,
        });
      });
    });
    return {
      pid: child.pid,
      kill: terminate,
      async wait() {
        const result = await settled;
        // TEMPORARY diagnostic: name the failing fixture command and its stderr.
        if (!allowFailure && file === 'sudo' && (result.code !== 0 || result.signal))
          process.stderr.write(`DIAG ${file} ${JSON.stringify(args).slice(0, 400)}\n${result.stderr.slice(-1200)}\n`);
        return allowFailure ? result : must(result, file);
      },
    };
  }
  return { start, run: (file, args, options) => start(file, args, options).wait() };
}
