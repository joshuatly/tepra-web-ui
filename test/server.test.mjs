// The HTTP server as a whole: started as its own process, with the fake SR5900P as the printer.
// Run: node test/server.test.mjs

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { buildNetworkJobBytes } from '../app/protocol.js';
import { startFakePrinter } from './fake-sr5900p.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 17000 + Math.floor(Math.random() * 500);
const PRINTER_PORT = PORT + 600;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
  } catch (err) {
    failed++;
    console.error(`FAIL ${name}\n  ${err.stack || err}`);
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tepra-server-'));

/** Starts the server and resolves once it listens (or has exited) */
async function startServer(port = PORT) {
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: dataDir, TEPRA_BLUETOOTH: '0',
      TEPRA_PRINTERS: `Kitchen=127.0.0.1:${PRINTER_PORT}`,
    },
  });
  const server = { child, stderr: '', exitCode: null };
  child.stderr.on('data', (c) => { server.stderr += c; });
  server.exited = new Promise((r) => { child.on('exit', (code) => { server.exitCode = code; r(code); }); });
  await Promise.race([new Promise((r) => { child.stdout.once('data', r); }), server.exited]);
  return server;
}

/** One request, with the path sent exactly as given (fetch() would tidy it up) */
function request(pathname, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: pathname, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

const server = await startServer();

// ---- Bad requests ---------------------------------------------------------------

await test('a URL that cannot be parsed gets a 400 and the server keeps running', async () => {
  assert.equal((await request('//')).status, 400);
  assert.equal((await request('/healthz')).status, 200);
});

await test('a malformed Host header does not matter', async () => {
  assert.equal((await request('/', { headers: { Host: 'a b' } })).status, 200);
  assert.equal((await request('/healthz')).status, 200);
});

await test('an impossible printer port gets a 400 and the server keeps running', async () => {
  for (const port of ['99999', '-1', '91.5']) {
    const res = await request(`/api/net/status?host=127.0.0.1&port=${port}`);
    assert.equal(res.status, 400, port);
    assert.match(JSON.parse(res.body).error, /port/i);
  }
  assert.equal((await request('/healthz')).status, 200);
});

// ---- Static files -----------------------------------------------------------------

await test('files are compressed and come back as they are on disk', async () => {
  for (const file of ['index.html', 'app/main.js', 'app/icons.json', 'favicon.svg']) {
    const plain = await request(`/${file}`);
    const zipped = await request(`/${file}`, { headers: { 'Accept-Encoding': 'gzip' } });
    const onDisk = fs.readFileSync(path.join(ROOT, file));
    assert.ok(plain.body.equals(onDisk), file);
    assert.equal(plain.headers['content-encoding'], undefined);
    if (onDisk.length > 1024) {
      assert.equal(zipped.headers['content-encoding'], 'gzip', file);
      assert.ok(zlib.gunzipSync(zipped.body).equals(onDisk), file);
    }
  }
});

await test('an unchanged file is not sent again, a changed one is', async () => {
  const file = path.join(ROOT, 'test', `cache-${process.pid}.html`); // test/*.html is served
  try {
    fs.writeFileSync(file, 'one');
    const first = await request(`/test/${path.basename(file)}`);
    assert.equal(first.status, 200);
    const again = await request(`/test/${path.basename(file)}`, { headers: { 'If-None-Match': first.headers.etag } });
    assert.equal(again.status, 304);
    assert.equal(again.body.length, 0);
    fs.writeFileSync(file, 'two'); // same length
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000)); // some file systems have coarse times
    const changed = await request(`/test/${path.basename(file)}`, { headers: { 'If-None-Match': first.headers.etag } });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.toString(), 'two');
  } finally {
    fs.rmSync(file, { force: true });
  }
});

await test('files that are not part of the page stay private', async () => {
  for (const file of ['/package.json', '/server/index.js', '/data/printers.json', '/app/../package.json', '/app/%2e%2e/package.json']) {
    assert.equal((await request(file)).status, 404, file);
  }
});

// ---- Printers -------------------------------------------------------------------

await test('a saved printer is found by name when a port is given too', async () => {
  const fake = await startFakePrinter({ port: PRINTER_PORT, quiet: true });
  try {
    const res = await request(`/api/net/status?printer=Kitchen&port=${PRINTER_PORT}`);
    assert.equal(res.status, 200, res.body.toString());
    assert.equal(JSON.parse(res.body).host, '127.0.0.1');
  } finally {
    await fake.close();
  }
});

// ---- Startup and shutdown -------------------------------------------------------

await test('a port that is taken is explained in one line', async () => {
  const second = await startServer();
  assert.equal(await second.exited, 1);
  assert.match(second.stderr, /Port \d+ is already in use/);
  assert.equal(second.stderr.trim().split('\n').length, 1, second.stderr);
});

await test('stopping the server mid-print releases the printer, even with no browser connected', async () => {
  const fake = await startFakePrinter({ port: PRINTER_PORT, quiet: true, printMs: 5000 });
  const page = { lengthDots: 4, widthDots: 144, marginDots: 0, rows: Array.from({ length: 4 }, () => new Uint8Array(18)) };
  const job = buildNetworkJobBytes([page], { copies: 1, tapeCut: 0, halfCut: 0, density: 0, commandLevel: 3 });
  try {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/api/net/print?printer=Kitchen&tape=4', method: 'POST', agent: false });
    req.on('error', () => {}); // closed on purpose below
    req.end(job);
    for (let i = 0; i < 80 && !fake.state.jobs.length; i++) await sleep(50);
    assert.equal(fake.state.locked, true, 'the job is printing');
    req.destroy();
    await sleep(100);

    const start = Date.now();
    server.child.kill('SIGTERM');
    assert.equal(await server.exited, 0);
    assert.ok(Date.now() - start < 2500, 'it still exits promptly');
    assert.equal(fake.state.locked, false, 'the print session must be closed');
  } finally {
    await fake.close();
  }
});

// ---- Done -----------------------------------------------------------------------

server.child.kill('SIGKILL');
await server.exited;
fs.rmSync(dataDir, { recursive: true, force: true });

console.log(failed ? `${failed} failed, ${passed} passed` : `All passed (${passed})`);
process.exit(failed ? 1 : 0);
