#!/usr/bin/env node
// Build each standalone Vite entry without POSIX-only inline environment assignments.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = fileURLToPath(new URL('../', import.meta.url));
const viteCli = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));

export async function buildViews({ viteConfig, prepared = false } = {}) {
  if (!prepared) {
    execFileSync(process.execPath, [fileURLToPath(new URL('./generate-http.mjs', import.meta.url))], { stdio: 'inherit' });
  }
  // CI author fixtures provide a separate absolute output root per browser test. Vite 8.4
  // serializes builds by project root, even when those fixtures cannot overwrite each other.
  // Bypass only for these explicitly isolated builds; normal release builds keep the lock.
  const isolatedRoot = process.env.CODEXIA_VITE_BUILD_OUTPUT_ROOT;
  if (isolatedRoot && !isAbsolute(isolatedRoot)) throw new Error('An isolated Vite build root must be absolute');
  const argumentsFor = () => [
    viteCli,
    'build',
    ...(viteConfig ? ['--config', viteConfig] : []),
    ...(isolatedRoot ? ['--bypass-lock'] : []),
    ...(process.env.CODEXIA_PERF_UNMINIFIED === '1' ? ['--minify', 'false'] : []),
  ];
  const buildOne = ui => {
    const result = spawnSync(process.execPath, argumentsFor(), {
      cwd: appRoot,
      env: { ...process.env, CODEXIA_UI: ui },
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Vite ${ui} build exited with status ${String(result.status)}`);
  };
  // The launcher writes to the build root and must finish before the nested
  // Desktop and OAuth outputs. The latter have disjoint output directories.
  if (isolatedRoot && process.env.CODEXIA_E2E_PARALLEL_VITE === '1') {
    buildOne('launcher');
    await Promise.all(
      ['desktop', 'oauth'].map(
        ui =>
          new Promise((resolve, reject) => {
            const child = spawn(process.execPath, argumentsFor(), {
              cwd: appRoot,
              env: { ...process.env, CODEXIA_UI: ui },
              stdio: 'inherit',
            });
            child.once('error', reject);
            child.once('close', (code, signal) => {
              if (signal || code !== 0) reject(new Error(`Vite ${ui} build failed (${signal ?? code})`));
              else resolve();
            });
          }),
      ),
    );
  } else {
    for (const ui of ['launcher', 'desktop', 'oauth']) buildOne(ui);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await buildViews({ prepared: process.argv.includes('--prepared') });
