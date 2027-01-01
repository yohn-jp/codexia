#!/usr/bin/env node
'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const playwrightModule = process.env.PLAYWRIGHT_MODULE || 'playwright';
const { chromium } = require(playwrightModule);
const playwrightVersion = require(path.join(path.dirname(require.resolve(playwrightModule)), 'package.json')).version;

const previewUrl = new URL(process.env.TETHER_PREVIEW_URL || 'http://127.0.0.1:3047/');
if (!['127.0.0.1', 'localhost', '[::1]'].includes(previewUrl.hostname)) {
  throw new Error(`TETHER_PREVIEW_URL must use loopback: ${previewUrl.hostname}`);
}

function requiredRevision(name) {
  const value = process.env[name] || '';
  if (!/^[0-9a-f]{40}$/i.test(value)) {
    throw new Error(`${name} must be set to an exact 40-character Git SHA.`);
  }
  return value;
}

const sourceSha = requiredRevision('CODEXIA_SOURCE_SHA');
const tetherRevision = requiredRevision('TETHER_REVISION');
const swiftuiWebRevision = requiredRevision('SWIFTUIWEB_REVISION');
const outputDir = path.resolve(process.env.PREVIEW_CAPTURE_DIR || '/tmp/codexia-preview-captures');
const viewport = { width: 1440, height: 960 };
const appearance = process.env.PREVIEW_APPEARANCE || 'light';
const captures = [];
const interactions = [];
const errors = [];

async function main() {
  await fs.mkdir(outputDir, { recursive: true });

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'],
  });

  try {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1, colorScheme: appearance });
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('requestfailed', (request) => errors.push(`request failed: ${request.url()}`));

    await page.goto(previewUrl.toString(), { waitUntil: 'networkidle', timeout: 90_000 });
    const canvas = page.locator('#screen');
    await canvas.waitFor({ state: 'visible', timeout: 30_000 });
    const app = page.frames().find((frame) => frame.url().includes('app.html?screen'));
    if (!app) throw new Error('The local preview did not create its app screen frame.');

    const waitForText = async (expected) => {
      await app.waitForFunction(
        (text) => document.body.innerText.includes(text),
        expected,
        { timeout: 30_000 },
      );
    };

    const waitForStableCanvas = async () => {
      const deadline = Date.now() + 15_000;
      let previousHash;
      let consecutiveMatches = 0;

      while (Date.now() < deadline) {
        const png = await canvas.screenshot({ animations: 'disabled' });
        const hash = createHash('sha256').update(png).digest('hex');
        if (hash === previousHash) {
          consecutiveMatches += 1;
          if (consecutiveMatches >= 2) return png;
        } else {
          previousHash = hash;
          consecutiveMatches = 0;
        }
        await page.waitForTimeout(100);
      }

      throw new Error('The device canvas did not settle within 15 seconds.');
    };

    const capture = async (name, expectedText) => {
      await waitForText(expectedText);
      const png = await waitForStableCanvas();
      const file = `${name}.png`;
      await fs.writeFile(path.join(outputDir, file), png);
      captures.push({ file, expectedText, sha256: createHash('sha256').update(png).digest('hex') });
    };

    const tap = async (x, y, expectedText) => {
      interactions.push({ type: 'tap', x, y, expectedText });
      await canvas.click({ position: { x, y }, force: true, timeout: 10_000 });
      await waitForText(expectedText);
    };

    await capture('library', 'サインインして作品を表示');
    await tap(321, 28, 'サインインしていません');
    await capture('account', 'サインインしていません');
    await tap(321, 53, 'サインインして作品を表示');
    await tap(70, 28, '構成と原稿');
    await capture('project', '構成と原稿');
    await tap(180, 174, '10,000 文字のサンプル');
    await capture('outline', '10,000 文字のサンプル');
    await tap(180, 139, '未編集');
    await capture('writing', '未編集');
    await tap(330, 28, '履歴');
    await capture('reference-menu', '履歴');
    await tap(311, 56, '閉じる');
    await capture('reading', '閉じる');
    await tap(321, 53, '未編集');
    await canvas.click({ position: { x: 100, y: 180 }, force: true, timeout: 10_000 });
    await page.keyboard.type('PreviewProof');
    await waitForText('未保護');
    await capture('writing-unprotected', '未保護');
    await tap(35, 28, '原稿はまだ保護されていません');
    await capture('back-guard', '原稿はまだ保護されていません');

    if (errors.length) throw new Error(`Browser errors:\n${errors.join('\n')}`);

    const canvasMetadata = await page.locator('#screen').evaluate((element) => ({
      backingWidth: element.width,
      backingHeight: element.height,
      cssWidth: element.getBoundingClientRect().width,
      cssHeight: element.getBoundingClientRect().height,
    }));
    await fs.writeFile(path.join(outputDir, 'manifest.json'), `${JSON.stringify({
      sourceSha,
      tetherRevision,
      swiftuiWebRevision,
      previewUrl: previewUrl.toString(),
      fixture: process.env.CODEXIA_FIXTURE || 'Codexia Debug writing fixture',
      device: 'iPhone preview canvas',
      appearance,
      playwrightVersion,
      browser: await browser.version(),
      viewport,
      canvas: canvasMetadata,
      interactions,
      captures,
      pageErrors: errors,
    }, null, 2)}\n`);
  } catch (error) {
    await fs.writeFile(path.join(outputDir, 'failure.json'), `${JSON.stringify({
      sourceSha,
      tetherRevision,
      swiftuiWebRevision,
      previewUrl: previewUrl.toString(),
      interactions,
      captures,
      pageErrors: errors,
      error: String(error),
      stack: error.stack,
    }, null, 2)}\n`);
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
