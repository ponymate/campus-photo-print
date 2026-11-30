'use strict';
const test = require('node:test'); const assert = require('node:assert/strict'); const crypto = require('node:crypto');
const sharp = require('../cloudfunctions/shop/node_modules/sharp');
const { Access } = require('../cloudfunctions/shop/lib/access'); const { MemoryStore } = require('../cloudfunctions/shop/lib/store');
const { PhotoTransfer, CHUNK_SIZE } = require('../cloudfunctions/shop/lib/transfer');
async function fixture() {
  const store = new MemoryStore(); const files = new Map(); const access = new Access(store, { appId: 'test', admins: ['shop'] });
  const identities = Object.fromEntries(['a', 'b', 'shop'].map(id => [id, { id, appId: 'test' }])); const tokens = {};
  for (const id of Object.keys(identities)) tokens[id] = (await access.accounts.login(identities[id], id === 'shop' ? 'merchant' : 'customer')).token;
  const io = { put: async (path, bytes) => { files.set(path, Buffer.from(bytes)); return path; }, get: async id => Buffer.from(files.get(id)) };
  const call = (action, input = {}, id = 'a') => access.invoke(identities[id], { action, input, authToken: tokens[id] },
    ctx => new PhotoTransfer(ctx, io).invoke(ctx.action, ctx.input));
  const png = await sharp(crypto.randomBytes(800 * 600 * 3), { raw: { width: 800, height: 600, channels: 3 } }).png().toBuffer();
  const start = async (bytes = png) => call('photo.prepare', { name: 'original.unknown', size: bytes.length });
  const chunk = (p, index, bytes = png) => call('photo.chunk', { photoId: p.photoId, index, data: bytes.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE).toString('base64') });
  async function upload(bytes = png) { const p = await start(bytes); for (let i = 0; i < p.chunkCount; i++) await chunk(p, i, bytes); return { p, ready: await call('photo.confirm', { photoId: p.photoId }) }; }
  return { store, files, access, identities, tokens, io, call, png, start, chunk, upload };
}
const denied = (promise, code) => assert.rejects(promise, e => e.code === code);

test('UI10：私有预览小于桥预算且保持原图，商家/本人可读、他人/普通商家调用拒绝', async () => {
  const f = await fixture(); const { ready } = await f.upload(); const before = await f.store.get('photos', ready.photoId), count = f.files.size;
  for (const [action, actor] of [['photo.preview', 'a'], ['merchant.photo.preview', 'shop']]) {
    const preview = await f.call(action, { photoId: ready.photoId }, actor);
    const bytes = Buffer.from(preview.data, 'base64'); assert.equal(bytes.length, preview.size); assert(bytes.length <= 40960);
    assert(Buffer.byteLength(JSON.stringify({ ok: true, data: preview })) < 98304);
    const meta = await sharp(bytes).metadata(); assert.equal(meta.format, 'jpeg'); assert(meta.width <= 480 && meta.height <= 480);
    assert.equal(preview.fileId, undefined); assert.equal(preview.url, undefined);
  }
  assert.deepEqual(await f.store.get('photos', ready.photoId), before); assert.equal(f.files.size, count);
  await denied(f.call('photo.preview', { photoId: ready.photoId }, 'b'), 'NOT_FOUND');
  await denied(f.call('merchant.photo.preview', { photoId: ready.photoId }), 'FORBIDDEN');
  const get = f.io.get; f.io.get = async id => { const bytes = await get(id); await f.access.accounts.logout(f.identities.shop, f.tokens.shop); return bytes; };
  await denied(f.call('merchant.photo.preview', { photoId: ready.photoId }, 'shop'), 'SESSION_INVALID');
});

test('P02：跨块原图哈希/字节相同，无存储路径或临时URL；重复确认与块重试幂等', async () => {
  const f = await fixture(); const p = await f.start(); assert.ok(p.chunkCount > 2);
  await f.chunk(p, 0); await f.chunk(p, 0); assert.equal((await f.store.get('photos', p.photoId)).received, 1);
  await denied(f.call('photo.confirm', { photoId: p.photoId }), 'UPLOAD_INCOMPLETE');
  for (let i = 1; i < p.chunkCount; i++) await f.chunk(p, i);
  const ready = await f.call('photo.confirm', { photoId: p.photoId });
  assert.deepEqual(await f.call('photo.confirm', { photoId: p.photoId }), ready);
  assert.equal(ready.hash, crypto.createHash('sha256').update(f.png).digest('hex'));
  assert.equal(ready.fileId, undefined); assert.equal(ready.cloudPath, undefined);
  const parts = []; for (let index = 0; index < p.chunkCount; index++) parts.push(Buffer.from((await f.call('photo.read', { photoId: p.photoId, index })).data, 'base64'));
  assert.deepEqual(Buffer.concat(parts), f.png);
  assert.equal((await f.call('merchant.photo.info', { photoId: p.photoId }, 'shop')).hash, ready.hash);
  for (const action of ['photo.url', 'merchant.photo.url']) await denied(f.call(action, { photoId: p.photoId }), 'UNKNOWN_ACTION');
  await denied(f.chunk(p, 0), 'INVALID_STATE');
});

test('P02：伪造块/越界/不同内容覆盖/他人块和原件均拒绝', async () => {
  const f = await fixture(); const p = await f.start(); await f.chunk(p, 0);
  const changed = Buffer.from(f.png); changed[0] ^= 1;
  await denied(f.chunk(p, 0, changed), 'CHUNK_CONFLICT');
  await denied(f.call('photo.chunk', { photoId: p.photoId, index: p.chunkCount, data: '' }), 'INVALID_INPUT');
  await denied(f.call('photo.chunk', { photoId: p.photoId, index: 1, data: 'bad' }), 'INVALID_CHUNK');
  await denied(f.call('photo.chunk', { photoId: p.photoId, index: 0, data: f.png.subarray(0, CHUNK_SIZE).toString('base64') }, 'b'), 'INVALID_PHOTO');
  const { ready } = await f.upload();
  for (const action of ['photo.info', 'photo.read']) await denied(f.call(action, { photoId: ready.photoId, index: 0 }, 'b'), 'NOT_FOUND');
  await denied(f.call('merchant.photo.info', { photoId: ready.photoId }), 'FORBIDDEN');
  await denied(f.call('photo.read', { photoId: ready.photoId, index: -1 }), 'INVALID_INPUT');
});

test('P02：损坏文件及存储块损坏不标ready，客户端声明fileId无法绕过完整解码', async () => {
  const f = await fixture(); const bad = Buffer.from('not a photo'); const p = await f.start(bad); await f.chunk(p, 0, bad);
  await denied(f.call('photo.confirm', { photoId: p.photoId, fileId: 'forged' }), 'UNREADABLE_PHOTO');
  assert.equal((await f.store.get('photos', p.photoId)).status, 'uploading');
  const original = await f.start(); for (let i = 0; i < original.chunkCount; i++) await f.chunk(original, i);
  const part = await f.store.get('photoParts', `${original.photoId}_0`); f.files.get(part.fileId)[0] ^= 1;
  await denied(f.call('photo.confirm', { photoId: original.photoId }), 'PHOTO_INTEGRITY');
});

test('P02：登出后旧token上传/读取均失效；撤销与存储写入并发不能提交块记录', async () => {
  const f = await fixture(); const p = await f.start(); const basePut = f.io.put;
  f.io.put = async (...args) => { const result = await basePut(...args); await f.access.accounts.logout(f.identities.a, f.tokens.a); return result; };
  await denied(f.chunk(p, 0), 'SESSION_INVALID'); assert.equal(await f.store.get('photoParts', `${p.photoId}_0`), null);
  for (const action of ['photo.prepare', 'photo.chunk', 'photo.confirm', 'photo.info', 'photo.read']) await denied(f.call(action, { photoId: p.photoId }), 'SESSION_INVALID');
});

test('P02：读取期间撤销会话不交付迟到字节，旧OPENID原图经服务端兼容读取', async () => {
  const f = await fixture(); const id = '0123456789abcdef01234567'; const hash = crypto.createHash('sha256').update(f.png).digest('hex');
  f.files.set('legacy-id', f.png); await f.store.atomic(tx => tx.set('photos', id, { id, ownerId: 'a', status: 'ready', fileId: 'legacy-id', hash, width: 800, height: 600, format: 'png' }));
  const info = await f.call('photo.info', { photoId: id }); assert.equal(info.size, f.png.length); assert.equal(info.hash, hash);
  assert.equal((await f.call('merchant.photo.info', { photoId: id }, 'shop')).size, f.png.length);
  const get = f.io.get; f.io.get = async fileId => { const b = await get(fileId); await f.access.accounts.logout(f.identities.a, f.tokens.a); return b; };
  await denied(f.call('photo.read', { photoId: id, index: 0 }), 'SESSION_INVALID');
});
