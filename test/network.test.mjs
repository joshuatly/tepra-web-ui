// Wi-Fi / LAN path: packet format, job bytes, PNG decoding and a full print
// against the fake SR5900P in test/fake-sr5900p.mjs.
// Run: node test/network.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { buildNetworkJobBytes, TapeCut } from '../app/protocol.js';
import { findPrinter } from '../app/models.js';
import { makePacket, parsePacket, parseNetworkStatus, NetworkPrinter, isBusy } from '../server/network.js';
import { parseEnvPrinters, normalizePrinter, PrinterStore } from '../server/printers.js';
import { decodePng } from '../server/png.js';
import { imageToPage } from '../server/imageprint.js';
import dgram from 'node:dgram';
import { startFakePrinter, parseJob, makeReplyHeader } from './fake-sr5900p.mjs';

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
const hex = (b) => Buffer.from(b).toString('hex');

// ---- Packets ---------------------------------------------------------------

await test('status request header matches takonomura/hikalium', () => {
  assert.equal(hex(makePacket(0x01)),
    '54505254' + '00000000' + '00000001' + '00000020' + '00000001' + '00000000' + '00000000' + '00000000');
  assert.equal(hex(makePacket(0x0101).subarray(16, 20)), '00000101');
});

await test('parsePacket accepts lowercase response signature', () => {
  const msg = Buffer.concat([makePacket(1), Buffer.from([1, 2, 3])]);
  msg.write('tprt', 0);
  const p = parsePacket(msg);
  assert.equal(p.cmd, 1);
  assert.equal(hex(p.body), '010203');
  assert.equal(parsePacket(Buffer.from('nope')), null);
});

await test('status bodies captured by hikalium', () => {
  const idle = parseNetworkStatus(Buffer.from([20, 0, 0, 4, 0, 0, 0, 0, 64, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  assert.equal(idle.ST, 0);
  assert.equal(idle.ER, 0);
  assert.equal(idle.tapeWidthCode, 5); // TW 0x04 = 18mm
  assert.equal(isBusy(idle), false);
  const printing = parseNetworkStatus(Buffer.from([20, 2, 0, 4, 0, 0, 0, 0, 64, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  assert.equal(isBusy(printing), true);
  const done = parseNetworkStatus(Buffer.from([20, 0, 0, 4, 0, 0, 0, 0, 64, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
  assert.equal(done.PP, 1);
  const tapeEnd = parseNetworkStatus(Buffer.from([20, 0, 66, 4, 0, 0, 0, 0, 64, 0, 0, 64, 0, 0, 66, 0, 64, 0, 0, 0]));
  assert.equal(tapeEnd.ER, 66);
  assert.throws(() => parseNetworkStatus(Buffer.alloc(12)));
});

// ---- Job bytes ---------------------------------------------------------------

await test('network job header is byte-identical to the captured SR5900P stream (margin in T)', () => {
  const page = { lengthDots: 104, widthDots: 8, marginDots: 42, rows: [Uint8Array.from([0xff])] };
  const bytes = buildNetworkJobBytes([page], {
    copies: 1, tapeCut: TapeCut.EACH_LABEL, halfCut: 1, density: 0, commandLevel: 3, marginAsRows: false,
  });
  // From hikalium/sr5900p gen_tcp_data() with td.width = 100
  const expected = [
    27, 123, 3, 64, 64, 125,
    27, 123, 7, 123, 0, 0, 83, 84, 34, 125,
    27, 123, 7, 67, 2, 2, 1, 1, 73, 125,
    27, 123, 4, 68, 5, 73, 125,
    27, 123, 3, 71, 71, 125,
    27, 123, 7, 76, 104, 0, 0, 0, (76 + 104) & 0xff, 125,
    27, 123, 5, 84, 42, 0, 126, 125,
    27, 123, 4, 72, 5, 77, 125,
    27, 123, 4, 115, 0, 115, 125,
    0x1b, 0x2e, 0, 0, 0, 1, 8, 0, 0xff,
    0x0c,
    27, 123, 3, 64, 64, 125,
  ];
  assert.equal(hex(bytes), hex(expected));
});

await test('network job sends T = 0 and puts the leading margin in blank rows', () => {
  const page = { lengthDots: 2, widthDots: 16, marginDots: 3, rows: [Uint8Array.from([0xff, 0x01]), Uint8Array.from([0x80, 0x00])] };
  const bytes = buildNetworkJobBytes([page], {
    copies: 1, tapeCut: TapeCut.EACH_LABEL, halfCut: 0, leadingHalfCut: true, density: 0, commandLevel: 3,
  });
  const expected = [
    27, 123, 3, 64, 64, 125,
    27, 123, 7, 123, 0, 0, 83, 84, 34, 125,
    27, 123, 7, 67, 2, 1, 1, 1, 72, 125, // C: leading half cut, full cut after the label
    27, 123, 4, 68, 5, 73, 125,
    27, 123, 3, 71, 71, 125,
    27, 123, 7, 76, 5, 0, 0, 0, 81, 125, // L = 3 margin rows + 2 label rows
    27, 123, 5, 84, 0, 0, 84, 125,       // T = 0
    27, 123, 4, 72, 5, 77, 125,
    27, 123, 4, 115, 0, 115, 125,
    ...[0, 1, 2].flatMap(() => [0x1b, 0x2e, 0, 0, 0, 1, 16, 0, 0x00, 0x00]),
    0x1b, 0x2e, 0, 0, 0, 1, 16, 0, 0xff, 0x01,
    0x1b, 0x2e, 0, 0, 0, 1, 16, 0, 0x80, 0x00,
    0x0c,
    27, 123, 3, 64, 64, 125,
  ];
  assert.equal(hex(bytes), hex(expected));
  assert.equal(page.rows.length, 2, 'the caller\'s page is not modified');
});

await test('half-cut continuous adds the X frame only when enabled', () => {
  const page = { lengthDots: 10, widthDots: 8, marginDots: 0, rows: [Uint8Array.from([0])] };
  const opts = { copies: 1, tapeCut: 0, halfCut: 0, density: 0, commandLevel: 3 };
  assert.ok(!parseJob(Buffer.from(buildNetworkJobBytes([page], opts))).frames.includes('X'));
  assert.ok(parseJob(Buffer.from(buildNetworkJobBytes([page], { ...opts, halfCutContinuous: true }))).frames.includes('X'));
});

await test('copies repeat every page', () => {
  const page = { lengthDots: 3, widthDots: 16, marginDots: 0, rows: [new Uint8Array(2), new Uint8Array(2), new Uint8Array(2)] };
  const job = parseJob(Buffer.from(buildNetworkJobBytes([page, page], { copies: 3, tapeCut: 0, halfCut: 0, density: 0, commandLevel: 3 })));
  assert.equal(job.pages.length, 6);
  assert.equal(job.pages[0].rows.length, 3);
});

// ---- Printers config ---------------------------------------------------------

await test('TEPRA_PRINTERS parsing', () => {
  const list = parseEnvPrinters('192.168.1.50, Garage=10.0.0.2:9101@SR5900C');
  assert.equal(list.length, 2);
  assert.deepEqual([list[0].host, list[0].port, list[0].model], ['192.168.1.50', 9100, 'TEPRA PRO SR5900P']);
  assert.deepEqual([list[1].name, list[1].host, list[1].port, list[1].model], ['Garage', '10.0.0.2', 9101, 'TEPRA PRO SR5900C']);
  assert.throws(() => normalizePrinter({ host: '' }));
  assert.throws(() => normalizePrinter({ host: 'bad host!' }));
  assert.throws(() => normalizePrinter({ host: '1.2.3.4', port: 70000 }));
});

await test('printers saved at the same time are all kept', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tepra-store-'));
  try {
    const store = new PrinterStore(dir);
    const hosts = ['10.0.0.1', '10.0.0.2', '10.0.0.3'];
    await Promise.all(hosts.map((host) => store.add({ host })));
    const reread = new PrinterStore(dir);
    await reread.load();
    assert.deepEqual(reread.list().map((p) => p.host), hosts);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- PNG ---------------------------------------------------------------------

function crc32(buf) {
  let c;
  let crc = 0xffffffff;
  for (const b of buf) {
    c = (crc ^ b) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function makePng(width, height, colorType, depth, rowsRaw, extra = []) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = depth; ihdr[9] = colorType;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), ...extra,
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rowsRaw))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

await test('PNG: RGBA with alpha and Sub/Up filters', () => {
  // 2x2: black opaque, transparent; white, red
  const png = makePng(2, 2, 6, 8, [
    Buffer.from([0, 0, 0, 0, 255, 0, 0, 0, 0]),                  // filter none
    Buffer.from([2, 255, 255, 255, 1, 255, 0, 0, 255]),          // filter up (adds row above)
  ]);
  const img = decodePng(png);
  assert.equal(img.width, 2);
  assert.deepEqual([...img.gray], [0, 255, 255, Math.floor(255 * 0.299)]);
});

await test('PNG: 1-bit grayscale', () => {
  const img = decodePng(makePng(10, 1, 0, 1, [Buffer.from([0, 0b10100000, 0b01000000])]));
  assert.deepEqual([...img.gray], [255, 0, 255, 0, 0, 0, 0, 0, 0, 255]);
});

await test('PNG: palette with tRNS', () => {
  const plte = chunk('PLTE', Buffer.from([0, 0, 0, 255, 255, 255]));
  const trns = chunk('tRNS', Buffer.from([0]));
  const img = decodePng(makePng(2, 1, 3, 8, [Buffer.from([0, 0, 1])], [plte, trns]));
  assert.deepEqual([...img.gray], [255, 255]);
  assert.throws(() => decodePng(Buffer.from('GIF89a')));
});

await test('PNG: data that unpacks to far more than the image is refused', () => {
  const bomb = makePng(10, 10, 0, 8, [Buffer.alloc(50e6)]);
  assert.throws(() => decodePng(bomb), /larger than/);
  // a little too much data has always been accepted
  const padded = decodePng(makePng(2, 1, 0, 8, [Buffer.from([0, 7, 9]), Buffer.alloc(100)]));
  assert.deepEqual([...padded.gray], [7, 9]);
});

await test('imageToPage centres small images and scales big ones', () => {
  const model = findPrinter('TEPRA PRO SR5900P');
  const small = { width: 10, height: 10, gray: new Uint8ClampedArray(100) };
  const p = imageToPage(small, { model, tapeCode: 4, paddingMm: 0 });
  assert.equal(p.widthDots, 144);
  assert.ok(p.lengthDots >= 10);
  const big = { width: 400, height: 400, gray: new Uint8ClampedArray(400 * 400).fill(255) };
  const q = imageToPage(big, { model, tapeCode: 4, paddingMm: 0 });
  assert.equal(q.widthDots, 144);
  assert.equal(q.lengthDots, 144);
});

// ---- End to end against the emulator ---------------------------------------

const PORT = 19100 + Math.floor(Math.random() * 500);

await test('full print session against the fake printer', async () => {
  const fake = await startFakePrinter({ port: PORT, tape: 4, quiet: true, printMs: 300 });
  try {
    const printer = new NetworkPrinter('127.0.0.1', { port: PORT });
    const phases = [];
    printer.on('progress', (p) => phases.push(p.phase));
    const s = await printer.status();
    assert.equal(s.tapeWidthCode, 4);
    fake.state.log.length = 0;

    const page = { lengthDots: 50, widthDots: 144, marginDots: 14, rows: Array.from({ length: 50 }, () => new Uint8Array(18).fill(0xaa)) };
    const bytes = buildNetworkJobBytes([page], { copies: 2, tapeCut: 0, halfCut: 0, density: 0, commandLevel: 3 });
    await printer.print(bytes, { pages: 2, tapeCode: 4 });

    assert.equal(fake.state.jobs.length, 1);
    assert.equal(fake.state.jobs[0].pages.length, 2);
    assert.equal(fake.state.jobs[0].bytes, bytes.length);
    assert.equal(fake.state.locked, false, 'printer must be unlocked afterwards');
    const cmds = fake.state.log.filter((l) => l.startsWith('UDP')).map((l) => l.slice(8, 14));
    assert.deepEqual(cmds.slice(0, 4), ['0x0001', '0x0002', '0x0101', '0x0100']);
    assert.equal(cmds.at(-1), '0x0003');
    assert.ok(phases.includes('Done'));
    assert.equal(fake.state.tcpOpenAtUnlock, true, 'the data connection must stay open until the unlock');
    for (let i = 0; i < 50 && fake.state.tcpOpen; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(fake.state.tcpOpen, 0, 'the data connection is closed afterwards');

    // pauses of STEP_PAUSE_MS (500 ms) around the TCP connect and before the job bytes
    const at = (ev) => fake.state.events.find((e) => e.ev === ev).t;
    const gaps = {
      'lock → connect': at('tcp connect') - at('udp 0x0002'),
      'connect → notify': at('udp 0x0101') - at('tcp connect'),
      'stream ok → data': at('tcp data') - at('udp 0x0100'),
    };
    for (const [step, ms] of Object.entries(gaps)) assert.ok(ms >= 450, `${step}: ${ms} ms`);
  } finally {
    await fake.close();
  }
});

const smallPage = { lengthDots: 4, widthDots: 144, marginDots: 0, rows: Array.from({ length: 4 }, () => new Uint8Array(18)) };
const smallJob = () => buildNetworkJobBytes([smallPage], { copies: 1, tapeCut: 0, halfCut: 0, density: 0, commandLevel: 3 });
const fastOpts = (port) => ({ port, stepPauseMs: 10, timeoutMs: 150 });

await test('a lost reply to the lock request still releases the print session', async () => {
  const fake = await startFakePrinter({ port: PORT + 3, quiet: true, silent: [0x0002] });
  try {
    const printer = new NetworkPrinter('127.0.0.1', fastOpts(PORT + 3));
    await assert.rejects(printer.print(smallJob(), { tapeCode: 4 }), /timed out/);
    assert.equal(fake.state.locked, false, 'unlock must be sent after the lock timed out');
    assert.equal(fake.state.jobs.length, 0);
  } finally {
    await fake.close();
  }
});

await test('an error reported only in ER2 refuses the job', async () => {
  // the "unidentified" SR5900P status captured by uzuna/sr5900p: ER = 0, ER2 = 66 (tape end)
  const fake = await startFakePrinter({ port: PORT + 4, quiet: true, er2: 66 });
  try {
    const printer = new NetworkPrinter('127.0.0.1', fastOpts(PORT + 4));
    await assert.rejects(printer.print(smallJob(), { tapeCode: 4 }), /Tape end/);
    assert.equal(fake.state.locked, false);
    assert.equal(fake.state.jobs.length, 0);
  } finally {
    await fake.close();
  }
});

await test('Cancel before anything is sent prints nothing', async () => {
  const fake = await startFakePrinter({ port: PORT + 8, quiet: true });
  try {
    const printer = new NetworkPrinter('127.0.0.1', fastOpts(PORT + 8));
    printer.on('progress', ({ phase }) => { if (phase === 'Opening data connection') printer.cancel(); });
    await assert.rejects(printer.print(smallJob(), { tapeCode: 4 }), { name: 'PrintCancelled', sent: 'none' });
    assert.equal(fake.state.jobs.length, 0);
    assert.equal(fake.state.locked, false);
  } finally {
    await fake.close();
  }
});

await test('Cancel while sending says that a part was sent', async () => {
  const fake = await startFakePrinter({ port: PORT + 9, quiet: true });
  try {
    const printer = new NetworkPrinter('127.0.0.1', fastOpts(PORT + 9));
    printer.on('progress', ({ phase }) => { if (phase === 'Sending data') printer.cancel(); });
    const page = { ...smallPage, lengthDots: 5000, rows: Array.from({ length: 5000 }, () => new Uint8Array(18)) };
    const job = buildNetworkJobBytes([page], { copies: 1, tapeCut: 0, halfCut: 0, density: 0, commandLevel: 3 });
    await assert.rejects(printer.print(job, { tapeCode: 4 }), { name: 'PrintCancelled', sent: 'part' });
    assert.equal(fake.state.locked, false);
  } finally {
    await fake.close();
  }
});

await test('Cancel after everything is sent follows the job to its end', async () => {
  // a real SR5900P prints every label it has received
  const fake = await startFakePrinter({ port: PORT + 10, quiet: true, printMs: 1200 });
  try {
    const printer = new NetworkPrinter('127.0.0.1', fastOpts(PORT + 10));
    const phases = [];
    printer.on('progress', ({ phase }) => phases.push(phase));
    const job = printer.print(smallJob(), { tapeCode: 4 });
    for (let i = 0; i < 100 && !fake.state.jobs.length; i++) await new Promise((r) => setTimeout(r, 20));
    printer.cancel();
    assert.equal(printer.sent, 'all');
    await job;
    assert.equal(fake.state.ST, 0, 'the session is only closed once the printer is done');
    assert.equal(phases.at(-1), 'Done');
    assert.equal(printer.sent, 'none', 'reset for the next job');
  } finally {
    await fake.close();
  }
});

await test('Cancel works when the printer has stopped answering', async () => {
  const silent = [];
  const fake = await startFakePrinter({ port: PORT + 7, quiet: true, printMs: 1000, silent });
  try {
    const printer = new NetworkPrinter('127.0.0.1', { ...fastOpts(PORT + 7), timeoutMs: 50 });
    const job = printer.print(smallJob(), { tapeCode: 4 }).then(() => 'done', (err) => err.name);
    for (let i = 0; i < 100 && !fake.state.jobs.length; i++) await new Promise((r) => setTimeout(r, 20));
    silent.push(0x0001, 0x0003); // switched off mid-job
    await new Promise((r) => setTimeout(r, 700)); // past the first poll
    assert.equal(printer.cancel(), true);
    const result = await Promise.race([job, new Promise((r) => setTimeout(() => r('still running'), 3000))]);
    assert.equal(result, 'PrintCancelled');
    assert.equal(printer.busy, false);
  } finally {
    await fake.close();
  }
});

await test('a late reply to another command is not taken as the answer', async () => {
  // an idle status arriving just before the lock reply used to be read as a refused lock
  const fake = await startFakePrinter({
    port: PORT + 5, quiet: true, printMs: 50,
    beforeReply: (cmd, rinfo, reply) => {
      if (cmd === 0x0002) reply(0x0001, Buffer.from([20, 0, 0, 3, 0, 0, 0, 0, 64, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    },
  });
  try {
    const printer = new NetworkPrinter('127.0.0.1', fastOpts(PORT + 5));
    await printer.print(smallJob(), { tapeCode: 4 });
    assert.equal(fake.state.jobs.length, 1);
  } finally {
    await fake.close();
  }
});

await test('a reply from another host is ignored', async () => {
  // 127.0.0.2 is a loopback address on Linux; skip where it is not configured
  const stranger = dgram.createSocket('udp4');
  const bound = await new Promise((resolve) => {
    stranger.once('error', () => resolve(false));
    stranger.bind(0, '127.0.0.2', () => resolve(true));
  });
  if (!bound) { console.log('  (skipped: 127.0.0.2 is not available)'); return; }
  const fake = await startFakePrinter({
    port: PORT + 6, quiet: true, printMs: 50,
    beforeReply: (cmd, rinfo) => {
      if (cmd === 0x0002) {
        const body = Buffer.from([0x02, 0x01, 0x00]); // "refused"
        stranger.send(Buffer.concat([makeReplyHeader(0x0002, body.length), body]), rinfo.port, rinfo.address);
      }
    },
  });
  try {
    const printer = new NetworkPrinter('127.0.0.1', fastOpts(PORT + 6));
    await printer.print(smallJob(), { tapeCode: 4 });
    assert.equal(fake.state.jobs.length, 1);
  } finally {
    stranger.close();
    await fake.close();
  }
});

await test('tape mismatch is refused before anything is sent', async () => {
  const fake = await startFakePrinter({ port: PORT + 1, tape: 5, quiet: true });
  try {
    const printer = new NetworkPrinter('127.0.0.1', { port: PORT + 1 });
    await assert.rejects(printer.print(new Uint8Array([0x0c]), { tapeCode: 4 }), /Loaded tape is 18mm/);
    assert.equal(fake.state.jobs.length, 0);
    assert.equal(fake.state.locked, false);
  } finally {
    await fake.close();
  }
});

await test('unreachable printer times out cleanly', async () => {
  const printer = new NetworkPrinter('127.0.0.1', { port: PORT + 2 });
  await assert.rejects(printer.status(), /UDP|timed out/);
});

console.log(failed ? `${failed} failed, ${passed} passed` : `All passed (${passed})`);
if (failed) process.exitCode = 1;
