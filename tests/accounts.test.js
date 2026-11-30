'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const { MemoryStore } = require('../cloudfunctions/shop/lib/store');
const { Accounts } = require('../cloudfunctions/shop/lib/accounts');
const { Access } = require('../cloudfunctions/shop/lib/access');
const { ShopService } = require('../cloudfunctions/shop/lib/service');
const alice = { id: 'alice', appId: 'test' }; const bob = { id: 'bob', appId: 'test' }; const merchant = { id: 'merchant', appId: 'test' };
function fixture() {
  const store = new MemoryStore(); const options = { appId: 'test', admins: ['merchant'], mode: 'disabled' };
  const access = new Access(store, options); return { store, access, accounts: access.accounts, options };
}
const rejects = (p, code) => assert.rejects(p, e => e.code === code);

test('ACC01/02：游客读公开信息不建档，旧OPENID调用和所有私有入口均不能绕过会话', async () => {
  const { access, store } = fixture();
  assert.equal((await access.invoke(alice, { action: 'public.meta' })).price, null);
  assert.equal((await access.invoke(alice, { action: 'session' })).scope, 'guest');
  assert.deepEqual(store.data, {});
  for (const action of ['orders', 'order', 'order.create', 'photo.prepare', 'photo.confirm', 'photo.read', 'photo.info', 'photo.chunk', 'merchant.orders',
    'merchant.order', 'merchant.photo.read', 'merchant.photo.info', 'price.save', 'order.decide', 'order.progress', 'refund.review', 'cleanup.preview', 'meta', 'profile.get']) {
    await rejects(access.invoke(alice, { action, input: { role: 'admin', ownerId: 'merchant' } }), 'LOGIN_REQUIRED');
  }
});
test('ACC03：并发首次登录仅建一份持久普通档案；会话仅存摘要且不固定到期', async () => {
  const { accounts, store, options } = fixture();
  const sessions = await Promise.all([accounts.login(alice, 'customer'), accounts.login(alice, 'customer')]);
  assert.notEqual(sessions[0].token, sessions[1].token);
  assert.equal(sessions[0].profile.accountId, sessions[1].profile.accountId);
  assert.equal(Object.keys(store.data.users).length, 1);
  assert.equal(JSON.stringify(store.data).includes(sessions[0].token), false);
  const future = new Accounts(store, { ...options, clock: () => Date.now() + 3650 * 86400000 });
  assert.equal((await future.status(alice, sessions[0].token)).scope, 'customer');
  await rejects(accounts.login({ ...alice, appId: 'other' }, 'customer'), 'UNAUTHENTICATED');
});
test('ACC04/05/06：商家微信普通入口无管理权限，专用登录后才授权，切换撤销旧会话', async () => {
  const { access, accounts } = fixture();
  const normal = await access.invoke(merchant, { action: 'auth.login', input: { role: 'admin' } });
  assert.equal(normal.scope, 'customer');
  await rejects(access.invoke(merchant, { action: 'merchant.orders', authToken: normal.token }), 'FORBIDDEN');
  await rejects(access.invoke(merchant, { action: 'price.save', authToken: normal.token }), 'FORBIDDEN');
  await rejects(access.invoke(alice, { action: 'auth.merchantLogin', input: { ownerId: 'merchant', role: 'admin' } }), 'FORBIDDEN');
  const admin = await access.invoke(merchant, { action: 'auth.merchantLogin', authToken: normal.token });
  assert.equal(admin.scope, 'merchant');
  assert.equal((await accounts.status(merchant, normal.token)).scope, 'guest');
  assert.deepEqual(await access.invoke(merchant, { action: 'merchant.orders', authToken: admin.token }), []);
  await rejects(access.invoke(merchant, { action: 'orders', authToken: admin.token }), 'FORBIDDEN');
  accounts.admins.delete('merchant');
  await rejects(access.invoke(merchant, { action: 'merchant.orders', authToken: admin.token }), 'SESSION_INVALID');
});
test('ACC07/13：用户看本人旧OPENID订单、其他用户不能看，商家专用会话看到全店', async () => {
  const { store, access, accounts, options } = fixture(); const service = new ShopService(store, options);
  const old = { id: 'old-order', ownerId: alice.id, fingerprint: 'private', n: 10, photos: [], createdAt: 1, events: [{ actor: alice.id, type: 'created' }] };
  await store.atomic(tx => tx.set('orders', old.id, old));
  const a = await accounts.login(alice, 'customer'); const b = await accounts.login(bob, 'customer'); const m = await accounts.login(merchant, 'merchant');
  const read = await access.invoke(alice, { action: 'order', input: { orderId: old.id }, authToken: a.token });
  assert.equal(read.id, old.id); assert.equal(read.ownerId, undefined); assert.equal(read.events[0].actor, undefined);
  await rejects(access.invoke(bob, { action: 'order', input: { orderId: old.id }, authToken: b.token }), 'NOT_FOUND');
  assert.equal((await access.invoke(merchant, { action: 'merchant.orders', authToken: m.token }))[0].id, old.id);
  assert.equal((await service.order({ id: alice.id, role: 'user' }, old.id)).ownerId, alice.id);
});
test('ACC09/10：登出幂等且旧token失效、其他设备保持；复制token或伪造身份不可使用', async () => {
  const { access, accounts } = fixture(); const a = await accounts.login(alice, 'customer'); const other = await accounts.login(alice, 'customer');
  await rejects(access.invoke(bob, { action: 'orders', authToken: a.token }), 'SESSION_INVALID');
  await rejects(accounts.logout(bob, a.token), 'FORBIDDEN');
  await accounts.logout(alice, a.token); await accounts.logout(alice, a.token);
  for (const action of ['orders', 'profile.get', 'photo.prepare', 'order.create']) await rejects(access.invoke(alice, { action, authToken: a.token }), 'SESSION_INVALID');
  assert.equal((await accounts.status(alice, other.token)).scope, 'customer');
});
test('ACC16：事务外已验证后并发退出，后续写入事务必须重新校验并拒绝', async () => {
  const { accounts, store } = fixture(); const logged = await accounts.login(alice, 'customer');
  const ctx = await accounts.context(alice, logged.token, 'customer');
  await accounts.logout(alice, logged.token);
  await rejects(ctx.store.atomic(tx => tx.set('orders', 'after-logout', { id: 'after-logout' })), 'SESSION_INVALID');
  assert.equal(await store.get('orders', 'after-logout'), null);
});
test('ACC09/16：读取期间退出不返回迟到私有数据；会话撤销参与业务写事务', async () => {
  const { access, accounts, store } = fixture(); const logged = await accounts.login(alice, 'customer');
  await rejects(access.invoke(alice, { action: 'orders', authToken: logged.token }, async () => {
    await accounts.logout(alice, logged.token); return [{ id: 'private' }];
  }), 'SESSION_INVALID');
  const next = await accounts.login(alice, 'customer'); const ctx = await accounts.context(alice, next.token, 'customer');
  await ctx.store.atomic(tx => tx.set('orders', 'before-logout', { id: 'before-logout' }));
  const active = Object.values(store.data.sessions).find(s => !s.revokedAt);
  assert.equal(active.revision, 1); assert.ok(await store.get('orders', 'before-logout'));
});
