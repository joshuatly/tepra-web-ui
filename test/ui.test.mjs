// The web UI in a real browser, against the real server and the fake SR5900P.
// Not part of `npm test`, because it needs Playwright (which this project does not depend on):
//
//   npm install --no-save playwright && npx playwright install chromium
//   npm run test:ui

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakePrinter } from './fake-sr5900p.mjs';

let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.error('Playwright is not installed; see the comment at the top of test/ui.test.mjs');
  process.exit(1);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 20000 + Math.floor(Math.random() * 2000);
const PRINTER_PORT = PORT + 2000;
const URL_APP = `http://127.0.0.1:${PORT}/`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tepra-ui-'));
const silent = [];
const fake = await startFakePrinter({ port: PRINTER_PORT, quiet: true, printMs: 200, silent });
const server = spawn(process.execPath, ['server/index.js'], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'inherit'],
  env: {
    ...process.env, HOST: '127.0.0.1', PORT: String(PORT), DATA_DIR: dataDir, TEPRA_BLUETOOTH: '0',
    TEPRA_PRINTERS: `Fake=127.0.0.1:${PRINTER_PORT}`,
  },
});
await new Promise((resolve) => server.stdout.once('data', resolve));
const browser = await chromium.launch();

let passed = 0;
let failed = 0;
/** Runs in a browser profile of its own; `stored` is put into localStorage before the page loads */
async function test(name, { stored = {}, iconDelayMs = 0 }, fn) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.addInitScript((entries) => {
      for (const [k, v] of Object.entries(entries)) localStorage.setItem(`tepra-web.${k}`, JSON.stringify(v));
    }, stored);
    if (iconDelayMs) {
      await page.route('**/app/icons.json', async (route) => { await sleep(iconDelayMs); await route.continue(); });
    }
    await fn(page);
    passed++;
  } catch (err) {
    failed++;
    console.error(`FAIL ${name}\n  ${err.stack || err}`);
  } finally {
    await context.close();
  }
}

/** Opens the app and waits until it has restored what was stored */
async function open(page) {
  await page.goto(URL_APP);
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Ready'));
}
async function connect(page) {
  await page.click('#btn-connect');
  await page.waitForSelector('#btn-print:enabled');
}
/** Answers print requests without printing, and collects their query strings */
async function capturePrints(page, delayMs = 0) {
  const queries = [];
  await page.route('**/api/net/print?*', async (route) => {
    queries.push(new URL(route.request().url()).searchParams);
    await sleep(delayMs);
    await route.fulfill({ json: { ok: true } });
  });
  return queries;
}
const jobMeta = (page) => page.locator('#job-list .job-meta').allTextContents();

// ---- Tests --------------------------------------------------------------------

await test('connect, print and see it finish', {}, async (page) => {
  await open(page);
  await connect(page);
  const jobs = fake.state.jobs.length;
  await page.fill('#copies', '2');
  await page.click('#btn-print');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Label printed'), null, { timeout: 10000 });
  assert.equal(fake.state.jobs.length, jobs + 1);
  assert.equal(fake.state.jobs.at(-1).pages.length, 2);
  assert.ok(fake.state.jobs.at(-1).pages[0].rows.some((r) => r.some((b) => b)), 'the label is not blank');
});

await test('a restored batch item with an icon is drawn, not called unprintable', {
  stored: { batch: [{ name: '', copies: 1, design: { text: '[tabler:plug] USB' } }] },
}, async (page) => {
  await open(page);
  await page.waitForSelector('#job-list li');
  assert.match((await jobMeta(page))[0], /mm$/);
});

await test('a slow batch redraw does not overwrite a newer one', {
  iconDelayMs: 700,
  stored: {
    batch: [
      { name: '', copies: 1, design: { text: '[tabler:plug] a much longer label with an icon' } },
      { name: '', copies: 1, design: { text: 'B' } },
    ],
  },
}, async (page) => {
  await page.goto(URL_APP);
  // The first redraw waits for the icons; ask for others while it does
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Ready'));
  await page.click('#btn-job-add');
  await page.waitForFunction(() => document.querySelectorAll('#job-list li').length === 3);
  const before = await jobMeta(page);
  await page.evaluate(() => {
    document.querySelector('#tape').dispatchEvent(new Event('change')); // drops the drawn pages
    document.querySelector('#job-list li .job-buttons button:last-child').click(); // removes the first item
  });
  await sleep(300);
  assert.deepEqual(await jobMeta(page), before.slice(1));
});

await test('pressing Print twice while the icons load prints once', { iconDelayMs: 700 }, async (page) => {
  await open(page);
  await connect(page);
  const prints = await capturePrints(page, 600);
  await page.fill('#text', '[tabler:plug]');
  await page.evaluate(() => {
    document.querySelector('#btn-print').click();
    document.querySelector('#btn-print').click();
  });
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Label printed'));
  await sleep(700);
  assert.equal(prints.length, 1);
});

await test('Cancel while the label is still being prepared sends nothing', { iconDelayMs: 700 }, async (page) => {
  await open(page);
  await connect(page);
  const prints = await capturePrints(page);
  await page.fill('#text', '[tabler:plug]');
  await page.click('#btn-print');
  await page.click('#btn-cancel', { timeout: 500 });
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Print cancelled'));
  assert.equal(prints.length, 0);
  assert.equal(await page.isEnabled('#btn-print'), true);
});

await test('Copies keeps to 1-99 even when more is typed', {}, async (page) => {
  await open(page);
  await connect(page);
  const prints = await capturePrints(page);
  await page.fill('#copies', '1000');
  await page.click('#btn-print');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Label printed'));
  assert.equal(prints[0].get('pages'), '99');
  assert.equal(await page.inputValue('#copies'), '99', 'the box shows what is printed');
});

await browser.close();
server.kill();
await fake.close();
fs.rmSync(dataDir, { recursive: true, force: true });

console.log(failed ? `${failed} failed, ${passed} passed` : `All passed (${passed})`);
process.exit(failed ? 1 : 0);
