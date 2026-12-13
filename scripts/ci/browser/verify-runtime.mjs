#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { browserRuntimeRequirements, CHROMIUM_SQUASHFS } from './image-digests.mjs';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../../../', import.meta.url));
process.chdir(root);

// Derive browser requirements from the canonical CI task inventory.
const browserGroup = process.env.CODEXIA_CI_BROWSER_GROUP;
const { imageDigest: expectedImageDigest } = browserRuntimeRequirements(`browser-${browserGroup}`);
assert.equal(process.platform, 'linux', 'Browser verification requires the Linux Noble host');
assert.notEqual(process.getuid(), 0, 'Browser verification must not execute as root');
assert.equal(process.arch, 'x64', 'The pinned Playwright image digest is the Linux amd64 image');
const nodePin = (await readFile(resolve(root, '.node-version'), 'utf8')).trim();
assert.equal(process.versions.node, nodePin, `The browser runner must use pinned Node ${nodePin}`);
assert.equal(
  process.env.CODEXIA_PLAYWRIGHT_IMAGE_DIGEST,
  expectedImageDigest,
  'The browser job must declare the source image digest matching its canonical browser group',
);

assert.ok(process.env.RUNNER_TEMP, 'Browser requires the runner temporary directory');
const browserPath = resolve(process.env.RUNNER_TEMP, 'chromium-mounted');
assert.equal(process.env.PLAYWRIGHT_BROWSERS_PATH, browserPath, 'Browser must use the mounted bundle');
assert.equal(CHROMIUM_SQUASHFS.sourceImageDigest, expectedImageDigest, 'Bundle must match the canonical source OCI digest');
assert.equal(process.env.CODEXIA_CHROMIUM_SQUASHFS_SHA256, CHROMIUM_SQUASHFS.sha256, 'Browser must use the pinned SquashFS digest');
assert.equal(process.env.CODEXIA_CHROMIUM_SQUASHFS_REFERENCE, CHROMIUM_SQUASHFS.reference, 'Browser must use the pinned OCI artifact');
const { stdout: mountInfo } = await execFileAsync('findmnt', ['--mountpoint', browserPath, '-n', '-o', 'FSTYPE,OPTIONS'], {
  encoding: 'utf8',
});
const [filesystem, options] = mountInfo.trim().split(/\s+/u);
assert.equal(filesystem, 'squashfs');
for (const flag of ['ro', 'nodev', 'nosuid']) assert.ok(options.split(',').includes(flag), `Missing mount flag: ${flag}`);
assert.ok(chromium.executablePath().startsWith(`${browserPath}/`), 'Playwright browser path must resolve inside the bundle');

const operatingSystem = await readFile('/etc/os-release', 'utf8');
assert.match(operatingSystem, /^VERSION_CODENAME="?noble"?$/mu, 'The browser runner must use Ubuntu Noble');

const { stdout: pnpmVersionOutput } = await execFileAsync('pnpm', ['--version'], { encoding: 'utf8' });
const pnpmVersion = pnpmVersionOutput.trim();
const { packageManager } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
assert.equal(`pnpm@${pnpmVersion}`, packageManager, `The browser runner must use ${packageManager}`);

const playwrightPackage = JSON.parse(await readFile(resolve(root, 'node_modules/@playwright/test/package.json'), 'utf8'));
assert.equal(playwrightPackage.version, '1.65.1', 'The installed Playwright package must match the pinned browser image');

async function verifyBrowser(name, browserType) {
  const browser = await browserType.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><title>Codexia browser runtime</title><main>browser-ready</main>');
    const content = await page.locator('main').textContent();
    assert.equal(content, 'browser-ready', `${name} must render and read a real page`);
    return browser.version();
  } finally {
    await browser.close();
  }
}

const browsers = { chromium: await verifyBrowser('Chromium', chromium) };
process.stdout.write(
  `PLAYWRIGHT_RUNTIME PASS ${JSON.stringify({
    os: 'ubuntu-noble',
    imageDigest: expectedImageDigest,
    squashfsSha256: process.env.CODEXIA_CHROMIUM_SQUASHFS_SHA256,
    squashfsReference: process.env.CODEXIA_CHROMIUM_SQUASHFS_REFERENCE,
    group: browserGroup,
    node: process.version,
    pnpm: pnpmVersion,
    playwright: playwrightPackage.version,
    browsers,
  })}\n`,
);
