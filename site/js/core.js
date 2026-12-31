// Pure helpers for the Xteink X4 Pro web flasher: constants, checks and checksums. No DOM, no device access, so they run in
// the browser and in Node tests alike.

export const APP_OFFSET = 0x10000; // app0 of the stock X4 Pro partition table
export const APP_SLOT_SIZE = 0x7e0000; // 7.9 MB
export const FLASH_SIZE = 16 * 1024 * 1024;
export const PTABLE_OFFSET = 0x8000;
export const PTABLE_LEN = 0xc00;
// SHA-256 of the 3 KB partition table at 0x8000 on the stock X4 Pro (the same on three units checked).
export const STOCK_PTABLE_SHA256 = '601dfe32ceb78f9bf441fdec3047291a65bce575f41396d8555ca446f173ebef';
// SHA-256 of the partition table that CrossPoint's own installer writes (two 6.25 MiB app slots, checked on a real unit).
export const CROSSPOINT_PTABLE_SHA256 = 'bd0f7954aca2ef7d925ee21aaa1f3dc8822d1d6ce5cbbd26a135e5886bfff6ce';
export const CROSSPOINT_APP_SLOT_SIZE = 0x640000; // 6.25 MiB; app1 starts right behind it at 0x650000
// The partition layouts this flasher trusts. Both have app0 at 0x10000 and otadata at 0xe000. `slots` lists where the image may
// go, indexed by the app slot the bootloader starts (the image replaces the firmware that is running now, so it keeps being
// started). On the stock layout only app0 is used (the second slot belongs to Xteink's updater); CrossPoint's two slots are the
// same size and both are ordinary app slots.
// Stock X4 Pro geometry with the data partition named littlefs (subtype 0x83) instead of spiffs (0x82): reported by a user, reproduced
// from its entries (the rebuilt table has this exact SHA-256). Same app slots as stock. That unit runs from app1 (an in-app CrossPoint
// update moved it there), so like CrossPoint's layout the image goes into whichever slot is running.
export const STOCK_LITTLEFS_PTABLE_SHA256 = '0c5305037c0c9c4e22e23405fc6ca35e022f3f45318ec77fcc9e2fbbcf5f23b3';
export const LAYOUTS = [
  { id: 'stock', label: 'stock X4 Pro layout', sha256: STOCK_PTABLE_SHA256, appSize: APP_SLOT_SIZE, slots: [APP_OFFSET] },
  { id: 'stock-littlefs', label: 'stock-style layout (littlefs data partition)', sha256: STOCK_LITTLEFS_PTABLE_SHA256, appSize: APP_SLOT_SIZE, slots: [APP_OFFSET, 0x7f0000] },
  { id: 'crosspoint', label: 'CrossPoint layout', sha256: CROSSPOINT_PTABLE_SHA256, appSize: CROSSPOINT_APP_SLOT_SIZE, slots: [APP_OFFSET, 0x650000] },
];
export const OTADATA_OFFSET = 0xe000; // two 4 KB sectors that say which app slot the bootloader starts
export const OTADATA_LEN = 0x2000;
export const ESP32_S3_CHIP_ID = 9;
export const APP_DESC_MAGIC = 0xabcd5432; // esp_app_desc_t magic at offset 32 of every app image (bootloaders and merged images lack it)

export class FlasherError extends Error {
  constructor(code, message, hint = '') {
    super(message);
    this.name = 'FlasherError';
    this.code = code;
    this.hint = hint;
  }
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256Hex(bytes) {
  return hex(await globalThis.crypto.subtle.digest('SHA-256', bytes));
}

// MD5 (RFC 1321). The ESP bootloader can hash a flash range with MD5, so we compare against that after writing.
export function md5Hex(bytes) {
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const len = bytes.length;
  const padded = new Uint8Array(((len + 8) >> 6 << 6) + 64);
  padded.set(bytes);
  padded[len] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, (len << 3) >>> 0, true);
  dv.setUint32(padded.length - 4, Math.floor(len / 536870912), true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Uint32Array(16);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; }
      else { F = C ^ (B | ~D); g = (7 * i) & 15; }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      const s = S[((i >> 4) << 2) | (i & 3)];
      B = (B + ((F << s) | (F >>> (32 - s)))) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  [a0, b0, c0, d0].forEach((v, i) => odv.setUint32(i * 4, v, true));
  return hex(out);
}

// Structural check of an ESP32-S3 app image: header, segments, XOR checksum and the appended SHA-256 digest.
// Returns { size, segments, entry }; throws FlasherError('bad-image') when something is off.
// maxSize: the size of the app slot the image is going into.
export async function validateAppImage(bytes, maxSize = APP_SLOT_SIZE) {
  const bad = (m) => new FlasherError('bad-image', m, 'Use a firmware file made for the Xteink X4 Pro (an "app" .bin, not a full-flash image).');
  if (!(bytes instanceof Uint8Array) || bytes.length < 32) throw bad('That file is too small to be a firmware image.');
  if (bytes.length > maxSize) throw bad(`The image is ${bytes.length.toLocaleString()} bytes, larger than this unit's ${(maxSize / 1048576).toFixed(1)} MB app slot.`);
  if (bytes[0] !== 0xe9) throw bad('This is not an ESP firmware image (it does not start with the 0xE9 magic byte).');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const segCount = bytes[1];
  const chipId = dv.getUint16(12, true);
  if (chipId !== ESP32_S3_CHIP_ID) throw bad(`This image is for another chip (id ${chipId}), not an ESP32-S3.`);
  const hashAppended = bytes[23] === 1;
  let pos = 24;
  let sum = 0xef;
  for (let i = 0; i < segCount; i++) {
    if (pos + 8 > bytes.length) throw bad('The image is cut short (a segment header is missing).');
    const size = dv.getUint32(pos + 4, true);
    pos += 8;
    if (pos + size > bytes.length) throw bad('The image is cut short (a segment runs past the end of the file).');
    for (let j = 0; j < size; j++) sum ^= bytes[pos + j];
    pos += size;
  }
  if (bytes.length < 36 || dv.getUint32(32, true) !== APP_DESC_MAGIC) {
    throw bad('This is not an app image (it has no application descriptor). A bootloader or a merged full-flash image would break the device if written to the app slot.');
  }
  const checksumPos = pos + ((15 - (pos % 16)) % 16);
  if (checksumPos >= bytes.length) throw bad('The image is cut short (the checksum is missing).');
  if (bytes[checksumPos] !== sum) throw bad('The image checksum does not match; the file is damaged.');
  if (hashAppended) {
    const end = checksumPos + 1;
    if (end + 32 > bytes.length) throw bad('The image is cut short (the digest is missing).');
    const want = hex(bytes.subarray(end, end + 32));
    if ((await sha256Hex(bytes.subarray(0, end))) !== want) throw bad('The image digest does not match; the file is damaged.');
  }
  // Nothing but erased flash may follow the image (a merged image carries more data behind the first app).
  const end = checksumPos + 1 + (hashAppended ? 32 : 0);
  for (let i = end; i < bytes.length; i++) {
    if (bytes[i] !== 0xff) throw bad('There is extra data after the end of the app image (is this a merged full-flash image?).');
  }
  return { size: bytes.length, segments: segCount, entry: dv.getUint32(4, true) };
}

// Which app slot the bootloader starts, from the two otadata sectors (ESP-IDF's rule: the valid entry with the higher
// sequence number picks slot (seq - 1) % 2; with no valid entry it starts app0). An entry is the sequence number, a
// 20-byte label, the OTA state and a CRC-32 of the sequence number alone.
function otaCrc(seq) {
  let c = 0;
  for (let i = 0; i < 4; i++) {
    c ^= (seq >>> (8 * i)) & 0xff;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function activeAppSlot(otadata) {
  let best = null;
  for (const off of [0, 0x1000]) {
    if (off + 32 > otadata.length) continue;
    const dv = new DataView(otadata.buffer, otadata.byteOffset + off, 32);
    const seq = dv.getUint32(0, true);
    const state = dv.getUint32(24, true);
    if (seq === 0xffffffff || dv.getUint32(28, true) !== otaCrc(seq) || state === 3 /* invalid */ || state === 4 /* aborted */) continue;
    if (best === null || seq > best) best = seq;
  }
  return best === null ? 0 : (best - 1) % 2;
}

// Recognises the partition table. `expected` is normally left out (every layout in LAYOUTS is accepted); a SHA-256 string
// makes it accept only that table, as the stock layout (the tests use this with their own fake table).
// Returns { ok, sha, layout }; layout is null when the table is not a known one.
export async function checkPartitionTable(ptableBytes, expected) {
  const sha = await sha256Hex(ptableBytes);
  const known = typeof expected === 'string'
    ? [{ id: 'stock', label: 'stock X4 Pro layout', sha256: expected, appSize: APP_SLOT_SIZE, slots: [APP_OFFSET] }]
    : (expected || LAYOUTS);
  const layout = known.find((l) => l.sha256 === sha) || null;
  return { ok: !!layout, sha, layout };
}

// Reads the entries of an ESP32 partition table (32-byte records starting 0xAA 0x50, ended by the 0xEB 0xEB MD5 record or erased flash).
// Used only to describe an unknown table in a refusal, so a report says what the layout is. Never decides whether to write.
export function describePartitionTable(bytes) {
  const out = [];
  if (!bytes || bytes.length < 32) return out;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i + 32 <= bytes.length && out.length < 24; i += 32) {
    if (bytes[i] !== 0xaa || bytes[i + 1] !== 0x50) break;
    let name = '';
    for (let j = 12; j < 28 && bytes[i + j] !== 0; j++) name += String.fromCharCode(bytes[i + j]);
    out.push({ name, type: bytes[i + 2], subtype: bytes[i + 3], offset: dv.getUint32(i + 4, true), size: dv.getUint32(i + 8, true) });
  }
  return out;
}

export function formatPartitionTable(entries) {
  if (!entries.length) return 'no readable partition entries';
  return entries.map((e) => `${e.name || '?'} 0x${e.offset.toString(16)}+0x${e.size.toString(16)} (type ${e.type}/${e.subtype})`).join(', ');
}

// Validates and normalises the release manifest (manifest.json).
export function parseManifest(m) {
  if (!m || typeof m !== 'object') throw new FlasherError('bad-manifest', 'The firmware list could not be read.');
  const fw = m.firmware;
  if (!fw || typeof fw.path !== 'string' || !/^[0-9a-f]{64}$/.test(fw.sha256 || '') || !Number.isInteger(fw.size)) {
    return { version: String(m.version || 'dev'), name: m.name || '', firmware: null };
  }
  if (/^[a-z][a-z0-9+.-]*:|^[\/\\]|[\\\u0000-\u001f]/i.test(fw.path) || fw.path.includes('..')) throw new FlasherError('bad-manifest', 'The firmware path in the list is not allowed.');
  return { version: String(m.version || ''), name: m.name || '', released: m.released || '', firmware: { path: fw.path, size: fw.size, sha256: fw.sha256 } };
}

// Turns a thrown error into a short title and a plain-language hint.
export function explainError(err) {
  if (err instanceof FlasherError) return { title: err.message, hint: err.hint };
  const msg = String((err && err.message) || err || '');
  const name = (err && err.name) || '';
  if (name === 'NotFoundError' || /no port selected/i.test(msg)) return { title: 'No device was chosen.', hint: 'Click the button again and pick the "USB JTAG/serial debug unit".' };
  if (name === 'NetworkError' || /failed to open serial port|port is already open|device is busy|access denied/i.test(msg)) {
    return { title: 'The USB port is busy or could not be opened.', hint: 'Close any serial monitor or other tab using the X4 Pro, unplug and replug it in download mode, then try again.' };
  }
  if (/timeout|no serial data|failed to connect|wrong boot mode|invalid head of packet|sync/i.test(msg)) {
    return { title: 'The X4 Pro did not answer.', hint: 'It is probably not in download mode. Unplug the cable, hold the left page button, plug in the USB-C cable while holding, release after about 3 seconds, and try again.' };
  }
  if (/disconnect|lost|device has been lost|the device was disconnected/i.test(msg)) return { title: 'The USB cable was disconnected.', hint: 'Plug it back in (download mode) and start again. A cut-off write leaves the app slot incomplete; flashing again fixes it.' };
  if (/Failed to fetch|NetworkError when|Load failed/i.test(msg)) return { title: 'The firmware could not be downloaded.', hint: 'Check your internet connection and try again.' };
  return { title: msg || 'Something went wrong.', hint: 'Unplug the X4 Pro, put it back in download mode and try again. If it keeps happening, flash the file with esptool (see the guide) for more detail.' };
}
