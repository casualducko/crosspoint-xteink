import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { md5Hex, sha256Hex, validateAppImage, parseManifest, explainError, FlasherError, STOCK_PTABLE_SHA256, APP_SLOT_SIZE, describePartitionTable, formatPartitionTable } from '../site/js/core.js';
import { makeImage } from './helpers.mjs';

test('md5Hex matches node:crypto for many lengths', () => {
  for (const n of [0, 1, 3, 55, 56, 63, 64, 65, 119, 120, 1000, 4096, 100003]) {
    const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 37 + 11) & 0xff;
    assert.equal(md5Hex(b), createHash('md5').update(b).digest('hex'), `length ${n}`);
  }
});

test('sha256Hex matches node:crypto', async () => {
  const b = new Uint8Array(5000).map((_, i) => i & 0xff);
  assert.equal(await sha256Hex(b), createHash('sha256').update(b).digest('hex'));
});

test('a well-formed image (with and without appended digest) validates', async () => {
  for (const hash of [true, false]) {
    const info = await validateAppImage(await makeImage({ hash }));
    assert.equal(info.segments, 2);
  }
});

test('broken images are refused with a clear reason', async () => {
  const good = await makeImage();
  const reject = async (bytes, re) => await assert.rejects(validateAppImage(bytes), (e) => e instanceof FlasherError && e.code === 'bad-image' && re.test(e.message));
  await reject(new Uint8Array(10), /too small/);
  const noMagic = good.slice(); noMagic[0] = 0x00; await reject(noMagic, /magic/);
  await reject(await makeImage({ chipId: 5 }), /another chip/);
  await reject(good.slice(0, good.length - 40), /cut short|digest|checksum/);
  const flip = good.slice(); flip[40] ^= 1; await reject(flip, /checksum|digest/);
  const tooBig = new Uint8Array(APP_SLOT_SIZE + 1); tooBig[0] = 0xe9; await reject(tooBig, /larger than/);
  const noDigest = good.slice(); noDigest[noDigest.length - 5] ^= 1; await reject(noDigest, /digest/);
});

test('bootloaders, merged images and images with trailing data are refused', async () => {
  const good = await makeImage();
  const reject = (bytes, re) => assert.rejects(validateAppImage(bytes), (e) => e.code === 'bad-image' && re.test(e.message));
  const noDesc = good.slice(); noDesc[32] ^= 0xff; // a bootloader-like image: valid structure, no app descriptor
  // recompute is not needed for this branch: the descriptor check runs before the checksum
  await reject(noDesc, /not an app image/);
  const merged = new Uint8Array(good.length + 64); merged.set(good); merged[good.length + 10] = 0x12;
  await reject(merged, /extra data/);
  const padded = new Uint8Array(good.length + 64).fill(0xff); padded.set(good);
  assert.equal((await validateAppImage(padded)).size, padded.length, 'an all-0xFF tail (erased flash) is fine');
});

test('parseManifest', () => {
  const sha = 'a'.repeat(64);
  assert.deepEqual(parseManifest({ version: '1', firmware: { path: 'firmware/x.bin', size: 5, sha256: sha } }).firmware, { path: 'firmware/x.bin', size: 5, sha256: sha });
  assert.equal(parseManifest({ version: 'dev' }).firmware, null);
  assert.throws(() => parseManifest({ firmware: { path: 'https://evil/x.bin', size: 5, sha256: sha } }), /not allowed/);
  assert.throws(() => parseManifest({ firmware: { path: '../x.bin', size: 5, sha256: sha } }), /not allowed/);
  for (const bad of ['\\\\host\\share\\x.bin', '/abs/x.bin', 'fire\tware/x.bin', 'javascript:alert(1)', 'a\\b.bin']) {
    assert.throws(() => parseManifest({ firmware: { path: bad, size: 5, sha256: sha } }), /not allowed/, bad);
  }
  assert.throws(() => parseManifest(null));
});

test('explainError gives friendly text for the common failures', () => {
  assert.match(explainError(Object.assign(new Error('x'), { name: 'NotFoundError' })).title, /No device/);
  assert.match(explainError(new Error('Failed to open serial port.')).title, /busy/);
  assert.match(explainError(new Error('Failed to connect with the device')).hint, /download mode/);
  assert.match(explainError(new Error('The device has been lost')).title, /disconnected/);
  assert.match(explainError(new Error('Failed to fetch')).title, /downloaded/);
  assert.ok(explainError(new Error('weird')).hint);
});


test('real firmware validates when FIRMWARE_BIN is set', { skip: !process.env.FIRMWARE_BIN || !existsSync(process.env.FIRMWARE_BIN) }, async () => {
  const info = await validateAppImage(new Uint8Array(readFileSync(process.env.FIRMWARE_BIN)));
  assert.ok(info.size > 1_000_000);
});

test('a real X4 Pro dump has the pinned partition table and boots app0 (set X4PRO_DUMP)', { skip: !process.env.X4PRO_DUMP || !existsSync(process.env.X4PRO_DUMP) }, async () => {
  const { activeAppSlot } = await import('../site/js/core.js');
  const dump = new Uint8Array(readFileSync(process.env.X4PRO_DUMP));
  assert.equal(await sha256Hex(dump.subarray(0x8000, 0x8000 + 0xc00)), STOCK_PTABLE_SHA256);
  assert.equal(activeAppSlot(dump.subarray(0xe000, 0x10000)), 0);
});

test('the known layouts: stock and CrossPoint, each recognised by its own table only', async () => {
  const { LAYOUTS, checkPartitionTable, CROSSPOINT_PTABLE_SHA256 } = await import('../site/js/core.js');
  assert.deepEqual(LAYOUTS.map((l) => l.id), ['stock', 'stock-littlefs', 'crosspoint']);
  for (const l of LAYOUTS) assert.match(l.sha256, /^[0-9a-f]{64}$/);
  const cp = new Uint8Array(readFileSync(new URL('./fixtures/crosspoint-ptable.bin', import.meta.url)));
  const r = await checkPartitionTable(cp);
  assert.equal(r.ok, true);
  assert.equal(r.layout.id, 'crosspoint');
  assert.equal(r.sha, CROSSPOINT_PTABLE_SHA256);
  assert.equal(r.layout.appSize, 0x640000);
  cp[0] ^= 1;
  const bad = await checkPartitionTable(cp);
  assert.equal(bad.ok, false);
  assert.equal(bad.layout, null);
});

test('describePartitionTable reads the real CrossPoint table and copes with junk', () => {
  const real = new Uint8Array(readFileSync(new URL('./fixtures/crosspoint-ptable.bin', import.meta.url)));
  const e = describePartitionTable(real);
  assert.deepEqual(e.map((x) => x.name), ['nvs', 'otadata', 'app0', 'app1', 'spiffs', 'coredump']);
  assert.equal(e[2].offset, 0x10000); assert.equal(e[2].size, 0x640000); assert.equal(e[3].offset, 0x650000);
  assert.match(formatPartitionTable(e), /^nvs 0x9000\+0x5000 \(type 1\/2\), otadata /);
  assert.deepEqual(describePartitionTable(new Uint8Array(3072).fill(0xff)), []);
  assert.deepEqual(describePartitionTable(new Uint8Array(0)), []);
  assert.equal(formatPartitionTable([]), 'no readable partition entries');
});
