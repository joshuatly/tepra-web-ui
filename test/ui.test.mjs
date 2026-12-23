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
const storedJson = (page, key) => page.evaluate((k) => JSON.parse(localStorage.getItem(`tepra-web.${k}`)), key);

/** A PNG of random pixels: it does not compress, so the file is as big as a phone photo */
async function noisePng(page, width, height) {
  const base64 = await page.evaluate(([w, h]) => {
    const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(w, h);
    for (let i = 0; i < img.data.length; i++) img.data[i] = i % 4 === 3 ? 255 : Math.random() * 256;
    ctx.putImageData(img, 0, 0);
    return canvas.toDataURL('image/png').split(',')[1];
  }, [width, height]);
  return Buffer.from(base64, 'base64');
}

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

await test('Cancel still reaches the printer after Disconnect', {}, async (page) => {
  await open(page);
  await connect(page);
  const jobs = fake.state.jobs.length;
  await page.click('#btn-print');
  await page.waitForFunction(() => document.querySelector('#progress-text').textContent.includes('Opening data connection'));
  await page.click('#btn-disconnect');
  await page.click('#btn-cancel');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Print cancelled'));
  assert.equal(fake.state.jobs.length, jobs);
  assert.equal(fake.state.locked, false);
});

/** The 'C' (cut) bytes of the last job: [leading blank, between labels, end, ?]; 1 = full, 2 = half */
const lastCut = () => [...fake.state.jobs.at(-1).data.subarray(20, 24)];
async function printAndWait(page, button) {
  const jobs = fake.state.jobs.length;
  await page.click(button);
  await page.waitForFunction(() => document.querySelector('#btn-print').disabled);
  await page.waitForSelector('#btn-print:enabled', { timeout: 10000 });
  assert.equal(fake.state.jobs.length, jobs + 1);
}
const TWO_LABELS = [{ name: '', copies: 1, design: { text: 'A' } }, { name: '', copies: 1, design: { text: 'B' } }];

await test('labels are half-cut from each other by default, in a batch and between copies', {
  // a draft stored when there was one setting for both, off by default
  stored: { draft: { design: { text: 'A' }, print: { 'half-cut': '0', 'tape-cut': '0', copies: '2' } }, batch: TWO_LABELS },
}, async (page) => {
  await open(page);
  await connect(page);
  await page.waitForSelector('#job-list li');
  await printAndWait(page, '#btn-job-print');
  assert.equal(fake.state.jobs.at(-1).pages.length, 2);
  assert.deepEqual(lastCut(), [2, 2, 1, 1]);
  await printAndWait(page, '#btn-print');
  assert.equal(fake.state.jobs.at(-1).pages.length, 2);
  assert.deepEqual(lastCut(), [2, 2, 1, 1]);
});

await test('turning the half cut off for copies is kept, and leaves batches alone', {}, async (page) => {
  await open(page);
  await page.selectOption('#copies-half-cut', '0');
  await sleep(600);
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Ready'));
  assert.equal(await page.inputValue('#copies-half-cut'), '0');
  assert.equal(await page.inputValue('#job-half-cut'), '1');
  await connect(page);
  await printAndWait(page, '#btn-print');
  assert.deepEqual(lastCut(), [2, 1, 1, 1]);
});

await test('turning the half cut off for batches is kept, also in batch files', {}, async (page) => {
  await open(page);
  await page.selectOption('#job-half-cut', '0');
  await sleep(600);
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Ready'));
  assert.equal(await page.inputValue('#job-half-cut'), '0');

  const file = (print) => ({
    name: 'batch.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ format: 'tepra-web/job@1', items: TWO_LABELS, print })),
  });
  const openFile = async (print, n) => {
    await page.setInputFiles('#job-file', file(print));
    await page.waitForFunction((k) => document.querySelector('#log').textContent.split('Loaded batch').length > k, n);
  };
  await openFile({}, 1);
  assert.equal(await page.inputValue('#job-half-cut'), '1', 'a file that does not say gets the default');
  await openFile({ halfCut: 0 }, 2);
  assert.equal(await page.inputValue('#job-half-cut'), '0');
  await connect(page);
  await printAndWait(page, '#btn-job-print');
  assert.deepEqual(lastCut(), [2, 1, 1, 1]);
});

await test('a model without a half cutter is never asked for a half cut', {}, async (page) => {
  await open(page);
  assert.equal(await page.inputValue('#copies-half-cut'), '1');
  await page.selectOption('#printer', 'SR-MK1');
  assert.equal(await page.isDisabled('#copies-half-cut'), true);
  assert.equal(await page.isDisabled('#job-half-cut'), true);
  await page.click('details.advanced summary');
  await page.click('#btn-hex');
  assert.match((await page.textContent('#hex-out')).replace(/\n[0-9a-f]{8} |\|.*?\|/g, ' ').replace(/\s+/g, ' '), /43 01 01 01 01/);
});

await test('Cancel after everything is sent says that the labels still print', {}, async (page) => {
  await open(page);
  await connect(page);
  const jobs = fake.state.jobs.length;
  fake.state.printMs = 2500;
  try {
    await page.click('#btn-print');
    await page.waitForFunction(() => document.querySelector('#progress-text').textContent.includes('Printing'));
    await page.click('#btn-cancel');
    await page.waitForFunction(() => document.querySelector('#toasts').textContent.includes('Too late to cancel'));
    assert.equal(await page.isDisabled('#btn-print'), true, 'the printer is still busy');
    await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Label printed'));
    assert.equal(fake.state.jobs.length, jobs + 1);
    assert.doesNotMatch(await page.textContent('#log'), /Print cancelled|finishes the label/);
  } finally {
    fake.state.printMs = 200;
  }
});

await test('Cancel before the server has the job says that it did not work yet', {}, async (page) => {
  await open(page);
  await connect(page);
  await page.route('**/api/net/print?*', async (route) => { await sleep(1000); await route.continue(); });
  await page.click('#btn-print');
  await page.click('#btn-cancel');
  await page.waitForFunction(() => document.querySelector('#toasts').textContent.includes('Not cancelled'));
  await page.waitForFunction(() => document.querySelector('#progress-text').textContent.includes('Opening data connection'));
  await page.click('#btn-cancel');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Print cancelled'));
});

await test('Cancel that cannot reach the server says so', {}, async (page) => {
  await open(page);
  await connect(page);
  await page.route('**/api/net/cancel?*', (route) => route.abort());
  await page.click('#btn-print');
  await page.click('#btn-cancel');
  await page.waitForFunction(() => document.querySelector('#toasts').textContent.includes('Could not cancel'));
  await page.waitForSelector('#btn-print:enabled', { timeout: 10000 });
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

await test('a full-height photo too big to store is kept, scaled down', {}, async (page) => {
  await open(page);
  await page.setInputFiles('#image', { name: 'photo.png', mimeType: 'image/png', buffer: await noisePng(page, 1400, 1050) });
  await page.waitForFunction(() => !document.querySelector('#size-info').textContent.startsWith('0'));
  await sleep(500);
  await page.click('#btn-job-add');
  await page.waitForSelector('#job-list li');
  await sleep(600);
  const [item] = await storedJson(page, 'batch');
  assert.match(item.design.imageDataUrl ?? 'no image', /^data:image\/png;base64,/);
});

await test('an SVG as the full-height photo still says it is not stored', {}, async (page) => {
  await open(page);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24"/></svg>';
  await page.setInputFiles('#image', { name: 'a.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(svg) });
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('cannot be saved in a batch'));
});

await test('changes made while the stored label loads are kept', {
  iconDelayMs: 700,
  stored: {
    draft: { design: { text: '[tabler:plug]' }, print: { copies: '2', density: '3' } },
    batch: [{ name: 'stored', copies: 1, design: { text: 'A' } }],
  },
}, async (page) => {
  await page.goto(URL_APP);
  await page.waitForFunction(() => document.querySelector('#text').value === '[tabler:plug]');
  await page.fill('#copies', '5');
  await page.click('#btn-job-add');
  await sleep(1200);
  assert.equal(await page.inputValue('#copies'), '5');
  assert.equal(await page.inputValue('#density'), '3', 'stored settings are still restored');
  assert.equal(await page.locator('#job-list li').count(), 2, 'the stored item and the added one');
});

await test('a Bluetooth device name is shown as text', {}, async (page) => {
  const name = '<img src=x onerror="document.title=1">';
  await page.route('**/api/state', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ json: { ...await res.json(), rfcomm: true, rfcommError: null } });
  });
  await page.route('**/api/devices', (route) => route.fulfill({ json: { devices: [{ id: 'a"b', name, detail: 'ch 6', likely: true }] } }));
  await open(page);
  await page.check('input[name=conn-kind][value=bluetooth]');
  await page.click('#btn-scan');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Found 1 device'));
  assert.equal(await page.locator('#device option').textContent(), `★ ${name} — ch 6`);
  assert.equal(await page.inputValue('#device'), 'a"b');
});

await test('a printer that stops answering is not shown as ready', {}, async (page) => {
  await page.clock.install();
  await open(page);
  await connect(page);
  const summary = page.locator('#printer-summary');
  const failures = () => page.evaluate(() => document.querySelector('#log').textContent.split('Status poll failed').length - 1);
  assert.match(await summary.textContent(), /Idle/);

  await page.route('**/api/net/status?*', (route) => route.fulfill({ status: 504, json: { error: 'No UDP response' } }));
  await page.clock.runFor(15000);
  await page.waitForFunction(() => document.querySelector('#printer-summary').textContent.includes('No response'));
  assert.doesNotMatch(await summary.textContent(), /Idle/);
  await page.clock.runFor(15000);
  await sleep(200);
  assert.equal(await failures(), 1, 'logged once, not on every poll');

  await page.unroute('**/api/net/status?*');
  await page.clock.runFor(15000);
  await page.waitForFunction(() => document.querySelector('#printer-summary').textContent.includes('Idle'));
});

await browser.close();
server.kill();
await fake.close();
fs.rmSync(dataDir, { recursive: true, force: true });

console.log(failed ? `${failed} failed, ${passed} passed` : `All passed (${passed})`);
process.exit(failed ? 1 : 0);
