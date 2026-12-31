import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { checkDevice, installApp, fetchVerified } from '../site/js/flow.js';
import { FlasherError, md5Hex } from '../site/js/core.js';
import { otaEntry } from './helpers.mjs';
import { makeImage, fakeDriver, stockPtable } from './helpers.mjs';

const writes = (d) => d.calls.filter((c) => Array.isArray(c) && c[0] === 'write');

test('a good install writes only the app slot, verifies, then resets', async () => {
  const pt = await stockPtable();
  const d = fakeDriver({ ptable: pt.bytes });
  const img = await makeImage();
  const steps = [];
  const res = await installApp(d, img, { stockSha: pt.sha, onStep: (id) => steps.push(id) });
  assert.deepEqual(steps, ['check', 'verify-file', 'write', 'verify-write', 'reset']);
  assert.equal(writes(d).length, 1);
  assert.equal(writes(d)[0][1], 0x10000);
  assert.deepEqual(d.mem.slice(0x8000, 0x8000 + 0xc00), pt.bytes, 'partition table untouched');
  assert.ok(d.mem.slice(0, 0x8000).every((b) => b === 0xff), 'bootloader area untouched');
  assert.equal(md5Hex(d.mem.subarray(0x10000, 0x10000 + img.length)), createHash('md5').update(img).digest('hex'));
  assert.equal(res.size, img.length);
  assert.ok(d.calls.includes('reset'));
});

test('refuses a non-stock partition table and writes nothing', async () => {
  const pt = await stockPtable();
  const other = pt.bytes.slice(); other[3] ^= 1;
  const d = fakeDriver({ ptable: other });
  await assert.rejects(installApp(d, await makeImage(), { stockSha: pt.sha }), (e) => e.code === 'not-stock-layout');
  assert.equal(writes(d).length, 0);
});

test('refuses the wrong chip and the wrong flash size', async () => {
  const pt = await stockPtable();
  await assert.rejects(checkDevice(fakeDriver({ chip: 'ESP32-C3', ptable: pt.bytes }), { stockSha: pt.sha }), (e) => e.code === 'wrong-chip');
  await assert.rejects(checkDevice(fakeDriver({ flash: 8 * 1024 * 1024, ptable: pt.bytes }), { stockSha: pt.sha }), (e) => e.code === 'wrong-flash');
});

test('a damaged image is refused before anything is written', async () => {
  const pt = await stockPtable();
  const d = fakeDriver({ ptable: pt.bytes });
  const img = await makeImage(); img[60] ^= 1;
  await assert.rejects(installApp(d, img, { stockSha: pt.sha }), (e) => e.code === 'bad-image');
  assert.equal(writes(d).length, 0);
});

test('a write that does not verify is reported and the device is not reset', async () => {
  const pt = await stockPtable();
  const d = fakeDriver({ ptable: pt.bytes, failVerify: true });
  await assert.rejects(installApp(d, await makeImage(), { stockSha: pt.sha }), (e) => e.code === 'verify-failed');
  assert.ok(!d.calls.includes('reset'));
});

test('a write error surfaces unchanged', async () => {
  const pt = await stockPtable();
  const d = fakeDriver({ ptable: pt.bytes, failWrite: true });
  await assert.rejects(installApp(d, await makeImage(), { stockSha: pt.sha }), /disconnected/);
});

test('an image whose length is not a multiple of 4 verifies (0xFF padding like esptool-js)', async () => {
  const pt = await stockPtable();
  const d = fakeDriver({ ptable: pt.bytes });
  const base = await makeImage({ hash: false });
  const odd = new Uint8Array(base.length + 3).fill(0xff); odd.set(base); // erased-flash tail, 3 bytes over a 4 multiple
  assert.notEqual(odd.length % 4, 0);
  await installApp(d, odd, { stockSha: pt.sha });
  assert.ok(d.calls.includes('reset'));
});

const respond = (body, ok = true, status = 200) => async () => ({
  ok, status, headers: { get: () => String(body.length) },
  body: { getReader() { let sent = false; return { async read() { if (sent) return { done: true }; sent = true; return { done: false, value: body }; } }; } },
});

test('fetchVerified refuses oversize files and gives up on a stalled download', async () => {
  const big = new Uint8Array(1000);
  await assert.rejects(fetchVerified('x', { maxBytes: 500, fetchImpl: respond(big) }), (e) => e.code === 'download-failed' && /larger/.test(e.message));
  const stalled = (_url, { signal }) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  await assert.rejects(fetchVerified('x', { fetchImpl: stalled, timeoutMs: 40 }), (e) => e.code === 'download-failed' && /too long/.test(e.message));
});

test('fetchVerified accepts a matching checksum and rejects a mismatch', async () => {
  const body = new Uint8Array(1000).map((_, i) => i & 0xff);
  const sha = createHash('sha256').update(body).digest('hex');
  assert.deepEqual(await fetchVerified('x', { sha256: sha, expectedSize: 1000, fetchImpl: respond(body) }), body);
  await assert.rejects(fetchVerified('x', { sha256: '0'.repeat(64), fetchImpl: respond(body) }), (e) => e.code === 'checksum-mismatch');
  await assert.rejects(fetchVerified('x', { expectedSize: 999, fetchImpl: respond(body) }), (e) => e.code === 'download-failed');
  await assert.rejects(fetchVerified('x', { fetchImpl: respond(body, false, 404) }), (e) => e.code === 'download-failed' && /404/.test(e.message));
});

test('refuses a unit that boots from app1 and writes nothing', async () => {
  const pt = await stockPtable();
  const d = fakeDriver({ ptable: pt.bytes });
  d.mem.set(otaEntry(2), 0xe000); // seq 2 selects app1
  await assert.rejects(installApp(d, await makeImage(), { stockSha: pt.sha }), (e) => e.code === 'not-app0');
  assert.equal(writes(d).length, 0);
});

test('accepts app0 from otadata (seq 1) and ignores an entry with a bad CRC', async () => {
  const pt = await stockPtable();
  const d = fakeDriver({ ptable: pt.bytes });
  d.mem.set(otaEntry(1), 0xe000);
  const bad = otaEntry(2); bad[28] ^= 1; // damaged entry: the bootloader ignores it
  d.mem.set(bad, 0xf000);
  await installApp(d, await makeImage(), { stockSha: pt.sha });
  assert.equal(writes(d).length, 1);
});

test('a unit that stops answering during the check is reported, not waited on forever', async () => {
  const pt = await stockPtable();
  const d = fakeDriver({ ptable: pt.bytes });
  d.read = () => new Promise(() => {}); // never answers
  const orig = setTimeout;
  globalThis.setTimeout = (fn, ms, ...a) => orig(fn, ms > 1000 ? 20 : ms, ...a); // shorten the 25 s limit for the test
  try {
    await assert.rejects(checkDevice(d, { stockSha: pt.sha }), (e) => e.code === 'check-timeout');
  } finally { globalThis.setTimeout = orig; }
});

// ---- CrossPoint's own layout (the real 3 KB table, taken from a unit CrossPoint's installer had set up) ----
import { readFileSync } from 'node:fs';
import { CROSSPOINT_APP_SLOT_SIZE, APP_SLOT_SIZE, CROSSPOINT_PTABLE_SHA256 } from '../site/js/core.js';
const cpTable = () => new Uint8Array(readFileSync(new URL('./fixtures/crosspoint-ptable.bin', import.meta.url)));
// the zero-padded image reaches the wanted size with 0xff after the digest, which validateAppImage rejects: so build real ones
// of the maximum size by growing the last segment instead
const bigImage = (total) => makeImage({ segments: [[0x3c000020, 100], [0x40080000, total - 24 - 108 - 8 - 16 - 33 - 40]] });

test('accepts CrossPoint\'s partition table, reports the layout and writes only app0', async () => {
  const d = fakeDriver({ ptable: cpTable() });
  const res = await installApp(d, await makeImage());
  assert.equal(res.layout.id, 'crosspoint');
  assert.equal(res.partitionSha, CROSSPOINT_PTABLE_SHA256);
  assert.equal(writes(d).length, 1);
  assert.equal(writes(d)[0][1], 0x10000);
  assert.deepEqual(d.mem.slice(0x8000, 0x8000 + 0xc00), cpTable(), 'partition table untouched');
  assert.ok(d.mem.slice(0x650000, 0x650100).every((b) => b === 0xff), 'second app slot untouched');
});

test('on CrossPoint\'s layout an image larger than its 6.25 MiB app slot is refused, nothing is written', async () => {
  const d = fakeDriver({ ptable: cpTable() });
  const big = new Uint8Array(CROSSPOINT_APP_SLOT_SIZE + 1); big[0] = 0xe9;
  await assert.rejects(installApp(d, big), (e) => e.code === 'bad-image' && /larger than/.test(e.message));
  assert.equal(writes(d).length, 0);
});

test('an image that fills the stock slot is fine on the stock layout and refused on CrossPoint\'s', async () => {
  const pt = await stockPtable();
  const stock = fakeDriver({ ptable: pt.bytes });
  const img = await bigImage(CROSSPOINT_APP_SLOT_SIZE + 4096); // bigger than 6.25 MiB, far below 7.9 MiB
  assert.ok(img.length > CROSSPOINT_APP_SLOT_SIZE && img.length < APP_SLOT_SIZE);
  await installApp(stock, img, { stockSha: pt.sha });
  assert.equal(writes(stock).length, 1);
  const cp = fakeDriver({ ptable: cpTable() });
  await assert.rejects(installApp(cp, img), (e) => e.code === 'bad-image');
  assert.equal(writes(cp).length, 0);
});

test('with the check skipped the page passes the layout it found; without one the smaller slot is assumed', async () => {
  const img = await bigImage(CROSSPOINT_APP_SLOT_SIZE + 4096);
  const stockLayout = { id: 'stock', label: 'x', sha256: 'x', appSize: APP_SLOT_SIZE };
  const d1 = fakeDriver({});
  await installApp(d1, img, { skipCheck: true, layout: stockLayout });
  assert.equal(writes(d1).length, 1);
  const d2 = fakeDriver({});
  await assert.rejects(installApp(d2, img, { skipCheck: true }), (e) => e.code === 'bad-image');
  assert.equal(writes(d2).length, 0);
});

test('a CrossPoint unit that runs from app1 gets the image in app1 and app0 is left alone', async () => {
  const d = fakeDriver({ ptable: cpTable() });
  d.mem.set(otaEntry(2), 0xe000); // seq 2 selects app1
  const marker = new Uint8Array(64).fill(0x5a); d.mem.set(marker, 0x10000); // what is in app0 must survive
  const img = await makeImage();
  const res = await installApp(d, img);
  assert.equal(res.slot, 1);
  assert.equal(res.appOffset, 0x650000);
  assert.equal(writes(d).length, 1);
  assert.equal(writes(d)[0][1], 0x650000);
  assert.equal(md5Hex(d.mem.subarray(0x650000, 0x650000 + img.length)), createHash('md5').update(img).digest('hex'));
  assert.deepEqual(d.mem.slice(0x10000, 0x10040), marker, 'app0 untouched');
  assert.deepEqual(d.mem.slice(0x8000, 0x8000 + 0xc00), cpTable(), 'partition table untouched');
  assert.ok(d.mem.slice(0xe000, 0xe020).every((v, i) => v === otaEntry(2)[i]), 'boot selection untouched');
});

test('a CrossPoint unit that runs from app0 still gets app0', async () => {
  const d = fakeDriver({ ptable: cpTable() });
  d.mem.set(otaEntry(1), 0xe000);
  const res = await installApp(d, await makeImage());
  assert.equal(res.slot, 0);
  assert.equal(writes(d)[0][1], 0x10000);
});

test('the second slot is size-checked like the first, and with the check skipped the page passes the offset on', async () => {
  const d = fakeDriver({ ptable: cpTable() });
  d.mem.set(otaEntry(2), 0xe000);
  const big = new Uint8Array(CROSSPOINT_APP_SLOT_SIZE + 1); big[0] = 0xe9;
  await assert.rejects(installApp(d, big), (e) => e.code === 'bad-image');
  assert.equal(writes(d).length, 0);
  const info = await checkDevice(d, {});
  const d2 = fakeDriver({});
  await installApp(d2, await makeImage(), { skipCheck: true, layout: info.layout, appOffset: info.appOffset });
  assert.equal(writes(d2)[0][1], 0x650000);
});

const lfsTable = () => new Uint8Array(readFileSync(new URL('./fixtures/stock-littlefs-ptable.bin', import.meta.url)));

test('a stock-geometry table with a littlefs data partition is accepted like stock: app0 only, full stock slot size', async () => {
  const d = fakeDriver({ ptable: lfsTable() });
  d.mem.set(otaEntry(1), 0xe000);
  const img = await bigImage(APP_SLOT_SIZE);
  const res = await installApp(d, img);
  assert.equal(res.slot, 0);
  assert.equal(res.appOffset, 0x10000);
  assert.equal(writes(d).length, 1);
  assert.equal(writes(d)[0][1], 0x10000);
  assert.deepEqual(d.mem.slice(0x8000, 0x8000 + 0xc00), lfsTable(), 'partition table untouched');
  assert.equal(d.mem.slice(0x7f0000, 0x7f0040).every((v) => v === 0xff), true, 'app1 untouched');
});

test('the littlefs layout writes into app1 when the unit runs from it, and leaves app0, the table and otadata alone', async () => {
  const d = fakeDriver({ ptable: lfsTable() });
  d.mem.set(otaEntry(2), 0xe000);
  const marker = new Uint8Array(64).fill(0x5a); d.mem.set(marker, 0x10000);
  const img = await makeImage();
  const res = await installApp(d, img);
  assert.equal(res.slot, 1);
  assert.equal(res.appOffset, 0x7f0000);
  assert.equal(writes(d).length, 1);
  assert.equal(writes(d)[0][1], 0x7f0000);
  assert.equal(md5Hex(d.mem.subarray(0x7f0000, 0x7f0000 + img.length)), createHash('md5').update(img).digest('hex'));
  assert.deepEqual(d.mem.slice(0x10000, 0x10040), marker, 'app0 untouched');
  assert.deepEqual(d.mem.slice(0x8000, 0x8000 + 0xc00), lfsTable(), 'partition table untouched');
  assert.ok(d.mem.slice(0xe000, 0xe020).every((v, k) => v === otaEntry(2)[k]), 'boot selection untouched');
});

test('the stock layout itself still refuses a unit that boots app1 (see the app1 test above)', async () => {
  const pt = await stockPtable();
  const d = fakeDriver({ ptable: pt.bytes });
  d.mem.set(otaEntry(2), 0xe000);
  await assert.rejects(installApp(d, await makeImage(), { stockSha: pt.sha }), (e) => e.code === 'not-app0');
  assert.equal(writes(d).length, 0);
});

test('an unknown table is still refused, and the message carries its fingerprint', async () => {
  const other = cpTable(); other[2000] ^= 1; // padding after the entries: a different table fingerprint, same entries
  const d = fakeDriver({ ptable: other });
  const logs = [];
  await assert.rejects(installApp(d, await makeImage(), { log: (l) => logs.push(l) }), (e) => e.code === 'not-stock-layout' && /fingerprint: [0-9a-f]{16}/.test(e.hint)
    && /Entries: nvs 0x9000\+0x5000 \(type 1\/2\), otadata 0xe000\+0x2000/.test(e.hint) && /app1 0x650000\+0x640000/.test(e.hint));
  assert.equal(writes(d).length, 0);
  assert.ok(logs.some((l) => /Partition table entries: nvs/.test(l)), 'the entries are logged too');
});
