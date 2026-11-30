'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const { postGrant } = require('../cloudfunctions/shop/lib/direct-grant');
const { MemoryStore } = require('../cloudfunctions/shop/lib/store');
const { Access } = require('../cloudfunctions/shop/lib/access');
const { PhotoTransfer } = require('../cloudfunctions/shop/lib/transfer');
const { AvatarTransfer } = require('../cloudfunctions/shop/lib/avatars');
const sharp = require('../cloudfunctions/shop/node_modules/sharp');
test('DIRECT：POST签名限制确切路径/私有ACL/字节数/120秒，无签名密钥泄露', () => {
  const cloudPath = 'direct-staging/photos/' + 'a'.repeat(24) + '/' + 'b'.repeat(32), now = 1800000000000;
  const args = { cloudPath, size: 5024001, now, credentials: { secretId: 'temp-public-id', secretKey: 'DO_NOT_EXPOSE', sessionToken: 'temporary' },
    metadata: { url: 'https://test-123.cos.ap-shanghai.myqcloud.com/' + cloudPath, fileId: 'cloud://test/' + cloudPath, cosFileId: 'meta-id' } };
  const grant = postGrant(args), policy = JSON.parse(Buffer.from(grant.formData.policy, 'base64'));
  assert.equal(grant.expiresAt, now + 120000); assert.equal(grant.url, 'https://test-123.cos.ap-shanghai.myqcloud.com/');
  for (const condition of [{ key: cloudPath }, { acl: 'private' }, { bucket: 'test-123' }, ['content-length-range', args.size, args.size]])
    assert(policy.conditions.some(x => JSON.stringify(x) === JSON.stringify(condition)));
  assert(!JSON.stringify(grant).includes('DO_NOT_EXPOSE'));
  for (const field of ['x-cos-grant-read', 'x-cos-grant-read-acp', 'x-cos-grant-write-acp', 'x-cos-grant-full-control'])
    assert(policy.conditions.some(x => x[field] === ''), '约束额外ACL字段，不能只签acl');
  const signKey = crypto.createHmac('sha1', args.credentials.secretKey).update(grant.formData['q-key-time']).digest('hex');
  const expected = crypto.createHmac('sha1', signKey).update(crypto.createHash('sha1').update(Buffer.from(grant.formData.policy, 'base64')).digest('hex')).digest('hex');
  assert.equal(grant.formData['q-signature'], expected);
  for (const cloudPath of ['originals/sealed', 'direct-staging/photos/../other', args.cloudPath + '/x']) assert.throws(() => postGrant({ ...args, cloudPath }));
  assert.throws(() => postGrant({ ...args, credentials: { ...args.credentials, sessionToken: '' } }));
});
async function fixture() {
  const store = new MemoryStore(), access = new Access(store, { appId: 'test', admins: ['shop'] }), objects = new Map(), tokens = {};
  for (const id of ['alice', 'bob', 'shop']) tokens[id] = (await access.accounts.login({ id, appId: 'test' }, id === 'shop' ? 'merchant' : 'customer')).token;
  const io = { grant: async (key, size) => ({ fileId: key, grant: { url: 'https://example.invalid/', expiresAt: Date.now() + 120000, formData: { key, size } } }),
    put: async (key, bytes) => { objects.set(key, Buffer.from(bytes)); return key; }, get: async key => Buffer.from(objects.get(key)) };
  const call = (action, input = {}, id = 'alice', token = tokens[id]) => access.invoke({ id, appId: 'test' }, { action, input, authToken: token },
    ctx => new (action.startsWith('avatar.') ? AvatarTransfer : PhotoTransfer)(ctx, io).invoke(ctx.action, ctx.input));
  const bytes = await sharp(crypto.randomBytes(257 * 151 * 3), { raw: { width: 257, height: 151, channels: 3 } }).png().toBuffer();
  const prepare = async (prefix = 'photo') => { const p = await call(prefix + '.directPrepare', { name: 'unmodified.any', size: bytes.length, digest: crypto.createHash('sha1').update(bytes).digest('hex') }); objects.set(p.upload.formData.key, Buffer.from(bytes)); return p; };
  return { store, access, io, objects, tokens, call, bytes, prepare };
}
const denied = (promise, code) => assert.rejects(promise, e => e.code === code);

test('PERF2：封存原件info不预读字节，实际读取仍验摘要，旧路径与缺失元数据仍回源',async()=>{
 const f=await fixture(),p=await f.prepare();await f.call('photo.directConfirm',{photoId:p.photoId});
 const record=f.store.data.photos[p.photoId],get=f.io.get;let reads=0;f.io.get=async id=>{reads++;return get(id);};
 const info=await f.call('photo.info',{photoId:p.photoId});assert.equal(info.size,f.bytes.length);assert.equal(reads,0);
 await denied(f.call('photo.info',{photoId:p.photoId},'bob'),'NOT_FOUND');assert.equal(reads,0);
 const part=await f.call('photo.read',{photoId:p.photoId,index:0});assert.equal(reads,1);assert.deepEqual(Buffer.from(part.data,'base64'),f.bytes.subarray(0,info.chunkSize));
 f.objects.set(record.fileId,Buffer.from('corrupted'));await denied(f.call('photo.read',{photoId:p.photoId,index:0}),'PHOTO_INTEGRITY');
 f.objects.set(record.fileId,Buffer.from(f.bytes));record.size=undefined;await f.call('photo.info',{photoId:p.photoId});assert.equal(reads,3);
 record.fileId='legacy-object';f.objects.set(record.fileId,Buffer.from(f.bytes));await f.call('photo.info',{photoId:p.photoId});assert.equal(reads,4);
});
test('DIRECT：封存同一原字节、重复确认、旧暂存覆盖不影响已确认照片；商家读取仍鉴权', async () => {
  const f = await fixture(), p = await f.prepare(), input = { photoId: p.photoId };
  const ready = await f.call('photo.directConfirm', input);
  assert.equal(ready.hash, crypto.createHash('sha256').update(f.bytes).digest('hex'));
  assert.deepEqual(await f.call('photo.directConfirm', input), ready);
  f.objects.get(p.upload.formData.key).fill(0);
  const parts = [], info = await f.call('photo.info', input);
  for (let i = 0; i < info.chunkCount; i++) parts.push(Buffer.from((await f.call('photo.read', { ...input, index: i })).data, 'base64'));
  assert.deepEqual(Buffer.concat(parts), f.bytes);
  assert.equal((await f.call('merchant.photo.info', input, 'shop')).hash, ready.hash);
  assert.equal(ready.fileId, undefined); assert.equal(ready.stagingFileId, undefined);
  await denied(f.call('photo.directConfirm', { ...input, fileId: 'foreign' }), 'INVALID_INPUT');
  await denied(f.call('photo.directConfirm', input, 'bob'), 'INVALID_PHOTO');
  await denied(f.call('photo.read', { ...input, index: 0 }, 'bob'), 'NOT_FOUND');
  await denied(f.call('merchant.photo.read', { ...input, index: 0 }), 'FORBIDDEN');
});
test('DIRECT：游客不能领凭证；签发/封存期间撤权不能返回凭证或ready；旧会话不能确认', async () => {
  const f = await fixture(); await denied(f.call('photo.directPrepare', { name: 'x', size: 1 }, 'alice', ''), 'LOGIN_REQUIRED');
  const p = await f.prepare(), put = f.io.put;
  f.io.put = async (...args) => { const id = await put(...args); await f.access.accounts.logout({ id: 'alice', appId: 'test' }, f.tokens.alice); return id; };
  await denied(f.call('photo.directConfirm', { photoId: p.photoId }), 'SESSION_INVALID');
  assert.equal((await f.store.get('photos', p.photoId)).status, 'uploading');
  await denied(f.call('photo.directPrepare', { name: 'x', size: 1 }), 'SESSION_INVALID');
  const g = await fixture(), grant = g.io.grant;
  g.io.grant = async (...args) => { const value = await grant(...args); await g.access.accounts.logout({ id: 'alice', appId: 'test' }, g.tokens.alice); return value; };
  await denied(g.call('photo.directPrepare', { name: 'x', size: 1, digest: 'a'.repeat(40) }), 'SESSION_INVALID'); assert.equal((await g.store.list('photos', {})).length, 0);
});
test('DIRECT：损坏/短文件不能ready、照片头像隔离，头像可被本人确认后复用', async () => {
  const f = await fixture(), p = await f.prepare();
  f.objects.set(p.upload.formData.key, Buffer.alloc(f.bytes.length - 1));
  await denied(f.call('photo.directConfirm', { photoId: p.photoId }), 'PHOTO_INTEGRITY');
  f.objects.set(p.upload.formData.key, Buffer.alloc(f.bytes.length));
  await denied(f.call('photo.directConfirm', { photoId: p.photoId }), 'PHOTO_INTEGRITY');
  const a = await f.prepare('avatar'), ready = await f.call('avatar.directConfirm', { avatarId: a.avatarId });
  assert.equal(ready.status, 'ready'); assert.equal(await f.store.get('photos', a.avatarId), null);
  await denied(f.call('photo.directConfirm', { photoId: a.avatarId }), 'INVALID_PHOTO');
  await denied(f.call('avatar.directConfirm', { avatarId: a.avatarId }, 'bob'), 'INVALID_PHOTO');
  assert.equal((await f.call('avatar.info', { avatarId: a.avatarId })).hash, ready.hash);
  const bad = Buffer.from('not an image');
  const invalid = await f.call('photo.directPrepare', { name: 'corrupt', size: bad.length, digest: crypto.createHash('sha1').update(bad).digest('hex') });
  f.objects.set(invalid.upload.formData.key, bad);
  await denied(f.call('photo.directConfirm', { photoId: invalid.photoId }), 'UNREADABLE_PHOTO');
  assert.equal((await f.store.get('photos', invalid.photoId)).status, 'uploading');
});
test('DIRECT：重签只延长原暂存授权，确认后不再签发；封存间更改暂存不替换校验字节', async () => {
  const f = await fixture(), p = await f.prepare(), input = { photoId: p.photoId, name: 'retry', size: f.bytes.length, digest: crypto.createHash('sha1').update(f.bytes).digest('hex') };
  const again = await f.call('photo.directPrepare', input); assert.equal(again.upload.formData.key, p.upload.formData.key);
  const put = f.io.put; f.io.put = async (...args) => { f.objects.get(p.upload.formData.key).fill(0); return put(...args); };
  const ready = await f.call('photo.directConfirm', { photoId: p.photoId }); assert.equal(ready.hash, crypto.createHash('sha256').update(f.bytes).digest('hex'));
  const noGrant = await f.call('photo.directPrepare', input); assert.equal(noGrant.status, 'ready'); assert.equal(noGrant.upload, undefined);
  const saved = await f.store.get('photos', p.photoId); assert.deepEqual(f.objects.get(saved.fileId), f.bytes);
});
