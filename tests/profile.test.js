'use strict';
const test = require('node:test'); const assert = require('node:assert/strict'); const crypto = require('node:crypto');
const sharp = require('../cloudfunctions/shop/node_modules/sharp');
const { Access } = require('../cloudfunctions/shop/lib/access'); const { MemoryStore } = require('../cloudfunctions/shop/lib/store');
const { PhotoTransfer } = require('../cloudfunctions/shop/lib/transfer'); const { AvatarTransfer } = require('../cloudfunctions/shop/lib/avatars');
const denied = (p, code) => assert.rejects(p, e => e.code === code);
async function fixture() {
  const store = new MemoryStore(); const files = new Map(); const access = new Access(store, { appId: 'test', admins: ['shop'], mode: 'disabled' });
  const ids = Object.fromEntries(['alice', 'bob', 'shop'].map(id => [id, { id, appId: 'test' }])); const tokens = {};
  for (const id of Object.keys(ids)) tokens[id] = (await access.accounts.login(ids[id], id === 'shop' ? 'merchant' : 'customer')).token;
  const io = { put: async (key, bytes) => { files.set(key, Buffer.from(bytes)); return key; }, get: async key => Buffer.from(files.get(key)) };
  const call = (action, input = {}, id = 'alice', token = tokens[id]) => access.invoke(ids[id], { action, input, authToken: token },
    ctx => /^(avatar|photo)\./.test(ctx.action) ? new (ctx.action.startsWith('avatar.') ? AvatarTransfer : PhotoTransfer)(ctx, io).invoke(ctx.action, ctx.input) : ctx.service.dispatch(ctx.actor, ctx.action, ctx.input));
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#235b45' } }).png().toBuffer();
  async function upload(purpose = 'avatar', id = 'alice') { const key = purpose + 'Id'; const p = await call(purpose + '.prepare', { name: 'generated.png', size: png.length }, id);
    await call(purpose + '.chunk', { [key]: p[key], index: 0, data: png.toString('base64') }, id); return call(purpose + '.confirm', { [key]: p[key] }, id); }
  return { access, store, files, ids, tokens, io, call, png, upload };
}
test('PRF01/02：默认可用；昵称/头像保存跨重新登录持久化，幂等、版本冲突与清空恢复默认', async () => {
  const f = await fixture(); const initial = await f.call('profile.get'); assert.equal(initial.nickname, '校园同学'); assert.equal(initial.avatarId, null);
  const avatar = await f.upload(); const input = { key: 'save1', version: initial.version, nickname: '  林同学  ', avatarId: avatar.avatarId };
  const saved = await f.call('profile.update', input); assert.equal(saved.nickname, '林同学'); assert.equal(saved.avatarId, avatar.avatarId);
  assert.deepEqual(await f.call('profile.update', input), saved);
  await denied(f.call('profile.update', { ...input, nickname: 'different' }), 'IDEMPOTENCY_CONFLICT');
  await denied(f.call('profile.update', { ...input, key: 'stale' }), 'PROFILE_CHANGED');
  await f.access.accounts.logout(f.ids.alice, f.tokens.alice); f.tokens.alice = (await f.access.accounts.login(f.ids.alice, 'customer')).token;
  assert.deepEqual(await f.call('profile.get'), saved);
  const reset = await f.call('profile.update', { key: 'reset', version: saved.version, nickname: '', avatarId: null });
  assert.equal(reset.nickname, '校园同学'); assert.equal(reset.avatarId, null); assert.ok(await f.store.get('avatars', avatar.avatarId), '不删除旧头像');
  assert.equal(reset.accountId, initial.accountId); assert.equal(reset.createdAt, initial.createdAt);
});
test('PRF03：拒绝越权字段、他人/未确认/打印照片头像引用及商家会话更新', async () => {
  const f = await fixture(); const base = { key: 'save', version: 1, nickname: '可选' };
  for (const field of ['role', 'ownerId', 'accountId', 'phone', 'isAdmin', 'ADMIN_OPENIDS']) await denied(f.call('profile.update', { ...base, [field]: 'shop' }), 'INVALID_INPUT');
  for (const nickname of ['a'.repeat(33), 'a\nb', 123, null]) await denied(f.call('profile.update', { ...base, nickname }), 'INVALID_INPUT');
  const other = await f.upload('avatar', 'bob'); const photo = await f.upload('photo'); const pending = await f.call('avatar.prepare', { name: 'pending.png', size: 10 });
  for (const avatarId of [other.avatarId, photo.photoId, pending.avatarId]) await denied(f.call('profile.update', { ...base, avatarId }), 'INVALID_AVATAR');
  await denied(f.call('profile.update', base, 'shop'), 'FORBIDDEN');
  assert.equal((await f.call('profile.get')).version, 1); assert.equal((await f.call('profile.get', {}, 'bob')).nickname, '校园同学');
});
test('PRF04：头像字节校验、私有读取，无临时URL/照片引用；不可进入打印订单', async () => {
  const f = await fixture(); const avatar = await f.upload(); const id = avatar.avatarId;
  assert.equal(avatar.photoId, undefined); assert.equal(avatar.fileId, undefined);
  assert.equal(avatar.hash, crypto.createHash('sha256').update(f.png).digest('hex'));
  assert.deepEqual(Buffer.from((await f.call('avatar.read', { avatarId: id, index: 0 })).data, 'base64'), f.png);
  assert.equal(await f.store.get('photos', id), null); assert.ok(await f.store.get('avatarParts', id + '_0'));
  for (const action of ['avatar.info', 'avatar.read', 'avatar.confirm', 'avatar.chunk']) {
    await denied(f.call(action, { avatarId: id, index: 0 }, 'bob'), 'INVALID_PHOTO');
    await denied(f.call(action, { avatarId: id, index: 0 }, 'shop'), 'FORBIDDEN');
  }
  await denied(f.call('photo.info', { photoId: id }), 'NOT_FOUND');
  await denied(f.call('avatar.url', { avatarId: id }), 'UNKNOWN_ACTION');
  await f.call('price.save', { unitPrice: 230, deliveryFee: 240, threshold: 1000, reduction: 100, enabled: true }, 'shop');
  const q = await f.call('quote', { n: 1 });
  await denied(f.call('order.create', { key: 'not-printable', n: 1, photos: [{ photoId: id, quantity: 1 }], priceVersion: q.version, quotedTotal: q.total,
    address: { recipient: '测试', contact: '测试', detail: '仅测试' } }), 'INVALID_PHOTO');
  assert.equal((await f.call('orders')).length, 0);
});
test('PRF05：游客、撤销会话拒绝全部资料/头像请求，读取和上传期间退出不交付结果', async () => {
  const f = await fixture(); const avatar = await f.upload();
  const actions = ['profile.get', 'profile.update', 'avatar.prepare', 'avatar.chunk', 'avatar.confirm', 'avatar.info', 'avatar.read'];
  for (const action of actions) await denied(f.call(action, {}, 'alice', ''), 'LOGIN_REQUIRED');
  const get = f.io.get; f.io.get = async key => { const bytes = await get(key); await f.access.accounts.logout(f.ids.alice, f.tokens.alice); return bytes; };
  await denied(f.call('avatar.read', { avatarId: avatar.avatarId, index: 0 }), 'SESSION_INVALID');
  for (const action of actions) await denied(f.call(action, {}, 'alice'), 'SESSION_INVALID');
  f.tokens.alice = (await f.access.accounts.login(f.ids.alice, 'customer')).token;
  const p = await f.call('avatar.prepare', { name: 'race.png', size: f.png.length }); const put = f.io.put;
  f.io.put = async (...args) => { const result = await put(...args); await f.access.accounts.logout(f.ids.alice, f.tokens.alice); return result; };
  await denied(f.call('avatar.chunk', { avatarId: p.avatarId, index: 0, data: f.png.toString('base64') }), 'SESSION_INVALID');
  assert.equal(await f.store.get('avatarParts', p.avatarId + '_0'), null);
});
test('PRF05：资料并发更新只有一次成功；事务前退出不能提交昵称', async () => {
  const f = await fixture(); const outcomes = await Promise.allSettled(['A', 'B'].map(nickname => f.call('profile.update', { key: nickname, nickname, version: 1 })));
  assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1); assert.equal(outcomes.find(r => r.status === 'rejected').reason.code, 'PROFILE_CHANGED');
  const context = f.access.accounts.context.bind(f.access.accounts);
  f.access.accounts.context = async (...args) => { const ctx = await context(...args); await f.access.accounts.logout(f.ids.alice, f.tokens.alice); return ctx; };
  await denied(f.call('profile.update', { key: 'after', version: 2, nickname: 'after logout' }), 'SESSION_INVALID');
  assert.notEqual((await f.store.get('users', f.access.accounts.userKey(f.ids.alice))).nickname, 'after logout');
});
