'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('../cloudfunctions/shop/node_modules/sharp');
const { inspectPhoto } = require('../cloudfunctions/shop/lib/photos');
const hash = b => crypto.createHash('sha256').update(b).digest('hex');

test('TRF08完整解码：多格式保留原始摘要/尺寸/字节，文件输入保持原EXIF', async () => {
  const pixels = crypto.randomBytes(180 * 120 * 3);
  for (const format of ['jpeg', 'png', 'webp', 'tiff', 'gif']) {
    const bytes = await sharp(pixels, { raw: { width: 180, height: 120, channels: 3 } }).toFormat(format).toBuffer();
    const original = Buffer.from(bytes), result = await inspectPhoto(bytes);
    assert.deepEqual(result, { readable: true, width: 180, height: 120, format, hash: hash(original) });
    assert.deepEqual(bytes, original);
  }
  const bytes = await sharp(pixels, { raw: { width: 180, height: 120, channels: 3 } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'campus-inspection-test-')), file = path.join(dir, 'original.jpg'), cache = sharp.cache();
  try {
    await fs.writeFile(file, bytes);
    const result = await inspectPhoto(file);
    assert.equal(result.hash, hash(bytes)); assert.equal(result.width, 180); assert.equal(result.height, 120);
    assert.deepEqual(await fs.readFile(file), bytes);
    assert.equal((await sharp(file).metadata()).orientation, 6);
  } finally {
    // libvips may retain a file handle on Windows; release the test's decoder cache before unlink.
    sharp.cache(false);
    try { await fs.unlink(file); await fs.rmdir(dir); }
    finally { sharp.cache({ memory: cache.memory.max, files: cache.files.max, items: cache.items.max }); }
  }
});

test('TRF08完整解码：仅头信息可读的截断像素流仍拒绝', async () => {
  const pixels = crypto.randomBytes(512 * 400 * 3);
  const bytes = await sharp(pixels, { raw: { width: 512, height: 400, channels: 3 } }).jpeg().toBuffer();
  for (const ratio of [0.25, 0.6, 0.9]) {
    const damaged = bytes.subarray(0, Math.floor(bytes.length * ratio));
    assert.equal((await sharp(damaged).metadata()).width, 512);
    await assert.rejects(inspectPhoto(damaged), { code: 'UNREADABLE_PHOTO' });
  }
  await assert.rejects(inspectPhoto(Buffer.from('not a photo')), { code: 'UNREADABLE_PHOTO' });
});

test('TRF08兼容回退：输出设备受限仍完整解码，有效原图可用而截断图拒绝', async () => {
  const bytes = await sharp(crypto.randomBytes(256 * 128 * 3), { raw: { width: 256, height: 128, channels: 3 } }).jpeg().toBuffer();
  const original = sharp.prototype.toFile;
  sharp.prototype.toFile = async () => { throw new Error('Test output device unavailable'); };
  try {
    assert.equal((await inspectPhoto(bytes)).hash, hash(bytes));
    await assert.rejects(inspectPhoto(bytes.subarray(0, Math.floor(bytes.length / 2))), { code: 'UNREADABLE_PHOTO' });
  } finally { sharp.prototype.toFile = original; }
});
