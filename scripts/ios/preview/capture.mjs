// Drive a served preview by the labels SwiftUIWeb exposes and save only verified, settled screens.
import { createHash } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import defaultFlows from './flows.json' with { type: 'json' };

const viewport = { width: 402, height: 874 };
const timeout = 30_000;
const sha256 = data => createHash('sha256').update(data).digest('hex');

/** The page must be the build that was just compiled from the recorded sources. */
async function verifyServed(url, buildId) {
  const bytes = async path => Buffer.from(await (await fetch(new URL(path, url))).arrayBuffer());
  const digest = data => createHash('sha256').update(data).digest();
  const served = sha256(Buffer.concat([digest(await bytes('/simulator')), digest(await bytes('/licenses.txt'))]));
  if (served !== buildId) throw new Error(`The server serves build ${served}, expected ${buildId}.`);
}

const elements = page => page.evaluate(() => window.readElements(document.body).elements);

/** Wait until the expected labels are shown and two frames in a row are identical. */
async function settled(page, { expect = [], absent = [] }) {
  const deadline = Date.now() + timeout;
  let previous;
  let missing = expect;
  while (Date.now() < deadline) {
    const labels = (await elements(page)).map(element => element.label);
    missing = expect.filter(text => !labels.some(label => label.includes(text)));
    const stale = absent.filter(text => labels.some(label => label.includes(text)));
    const png = await page.screenshot({ animations: 'disabled' });
    const hash = sha256(png);
    if (!missing.length && !stale.length && hash === previous) return png;
    previous = missing.length || stale.length ? undefined : hash;
    // Two animation frames plus a short gap, so that an unfinished transition cannot look settled.
    await page.waitForTimeout(150);
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  }
  throw new Error(`The screen did not settle within ${timeout} ms. Missing: ${missing.join(', ') || 'none'}`);
}

async function tap(page, { label, role, nth }) {
  const matches = (await elements(page)).filter(element => element.enabled && element.label === label && (!role || element.role === role));
  // An ambiguous label fails unless the flow says which match it means.
  if (nth === undefined ? matches.length !== 1 : !matches[nth])
    throw new Error(`Expected one enabled element "${label}", found ${matches.length}.`);
  const { x, y, width, height } = matches[nth ?? 0].frame;
  await page.mouse.click(x + width / 2, y + height / 2);
  // Leave the control, so that no hover tooltip is captured.
  await page.mouse.move(1, viewport.height / 2);
}

async function drive(page, flow, directory, appearance) {
  const captures = [];
  for (const step of flow.steps) {
    if (step.tap) await tap(page, step.tap);
    if (step.type) await page.keyboard.type(step.type);
    const png = await settled(page, step);
    if (step.shot) {
      const name = `${step.shot}-${appearance}`;
      await writeFile(join(directory, `${name}.png`), png);
      captures.push({ name, file: `${name}.png`, flow: flow.name, query: flow.query, expect: step.expect, sha256: sha256(png) });
    }
  }
  return captures;
}

export async function capture({ url, record, directory, flows = defaultFlows }) {
  const partial = `${directory}.partial`;
  const failed = `${directory}.failed`;
  await verifyServed(url, record.buildId);
  await rm(partial, { recursive: true, force: true });
  await mkdir(partial, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.CODEXIA_CHROMIUM || undefined });
  const errors = [];
  const captures = [];
  let page;
  try {
    for (const appearance of ['light', 'dark']) {
      for (const flow of flows) {
        // A fresh context restarts the app, so each flow starts from the same fixture state.
        const context = await browser.newContext({ viewport, deviceScaleFactor: 2, colorScheme: appearance, locale: 'ja-JP' });
        page = await context.newPage();
        page.on('pageerror', error => errors.push(String(error)));
        page.on('console', message => message.type() === 'error' && errors.push(message.text()));
        await page.goto(`${url}?${new URLSearchParams({ device: 'window', ...flow.query })}`);
        // Only the device screen is captured: hide the viewer's toolbar.
        await page.addStyleTag({ content: '#controls { display: none }' });
        await page.locator('#status').waitFor({ state: 'detached', timeout: 90_000 });
        captures.push(...(await drive(page, flow, partial, appearance)));
        if (errors.length) throw new Error(`Browser errors:\n${errors.join('\n')}`);
        await context.close();
      }
    }
    const manifest = {
      ...record,
      flows: flows.map(flow => flow.name),
      browser: browser.version(),
      viewport,
      deviceScaleFactor: 2,
      captures,
    };
    await writeFile(join(partial, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  } catch (error) {
    // Diagnostics never share a directory with successful evidence.
    await rm(failed, { recursive: true, force: true });
    await rename(partial, failed);
    const diagnostics = { ...record, error: String(error), errors, captures, elements: await elements(page).catch(() => null) };
    await writeFile(join(failed, 'failure.json'), `${JSON.stringify(diagnostics, null, 2)}\n`);
    await page?.screenshot({ path: join(failed, 'failure.png') }).catch(() => {});
    console.error(`Diagnostics: ${failed}`);
    throw error;
  } finally {
    await browser.close();
  }
  await rename(partial, directory);
  console.log(directory);
  return { source: record.source, captures };
}
