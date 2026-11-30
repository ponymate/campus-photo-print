'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const sharp = require('../cloudfunctions/shop/node_modules/sharp');
const { MemoryStore } = require('../cloudfunctions/shop/lib/store');
const { Access } = require('../cloudfunctions/shop/lib/access');
const { PaymentCodeTransfer } = require('../cloudfunctions/shop/lib/payment-codes');
const { codeKey } = require('../cloudfunctions/shop/lib/manual-payments');
async function fixture(mode = 'manual') {
  const store = new MemoryStore(), files = new Map();
  const access = new Access(store, { appId: 'test', admins: ['shop', 'second'], mode });
  const actors = {}, sessions = {};
  for (const id of ['a', 'b', 'shop', 'second']) {
    actors[id] = { id, appId: 'test' }; sessions[id] = (await access.accounts.login(actors[id], ['shop', 'second'].includes(id) ? 'merchant' : 'customer')).token;
  }
  const io = { get: async key => files.get(key), put: async (key, bytes) => { files.set(key, Buffer.from(bytes)); return key; } };
  const call = (action, input = {}, who = 'shop') => access.invoke(actors[who], { action, input, authToken: sessions[who] },
    ctx => ctx.action.startsWith('paymentCode.') ? new PaymentCodeTransfer(ctx, io).invoke(ctx.action, ctx.input) : ctx.service.dispatch(ctx.actor, ctx.action, ctx.input));
  const png = await sharp({ create: { width: 100, height: 100, channels: 3, background: 'white' } }).png().toBuffer();
  async function upload(who = 'shop') {
    const p = await call('paymentCode.prepare', { name: 'generated-test.png', size: png.length }, who);
    await call('paymentCode.chunk', { paymentCodeId: p.paymentCodeId, index: 0, data: png.toString('base64') }, who);
    return call('paymentCode.confirm', { paymentCodeId: p.paymentCodeId }, who);
  }
  await call('price.save', { unitPrice: 100, deliveryFee: 100, threshold: 1000, reduction: 100, enabled: true });
  const code = await upload();
  await call('payment.settingsSave', { codeId: code.paymentCodeId, enabled: true, version: 0 });
  let sequence = 0;
  async function order(who = 'a') {
    const photoId = (++sequence).toString(16).padStart(24, '0');
    await store.atomic(tx => tx.set('photos', photoId, { id: photoId, ownerId: who, status: 'ready', name: 'test' }));
    return call('order.create', { key: photoId, n: 1, photos: [{ photoId, quantity: 1 }], priceVersion: 1, quotedTotal: 200,
      address: { recipient: '测试', contact: '测试', detail: '生成测试' } }, who);
  }
  return { store, access, call, code, order, upload, png, io, actors, sessions };
}
const rejected = (p, code) => assert.rejects(p, e => e.code === code);

test('免单号登记：并发及重试只记一笔实收/全额退款，历史单号保留', async () => {
  const f = await fixture(), o = await f.order();
  const input = { orderId: o.id, amount: 200, verified: true };
  await rejected(f.call('payment.manualConfirm', { ...input, amount: 199 }), 'PAYMENT_MISMATCH');
  await Promise.all([f.call('payment.manualConfirm', input), f.call('payment.manualConfirm', input)]);
  assert.equal(Object.keys(f.store.data.receipts).length, 1);
  assert.equal((await f.call('finance.query')).summary.today.income, 200);
  await f.call('order.decide', { orderId: o.id, accept: false, reason: '无法配送' });
  assert.equal((await f.call('finance.query')).summary.today.refund, 0);
  await rejected(f.call('refund.manualConfirm', { ...input, amount: 100 }), 'PAYMENT_MISMATCH');
  await Promise.all([f.call('refund.manualConfirm', input), f.call('refund.manualConfirm', input)]);
  assert.equal(Object.keys(f.store.data.receipts).length, 2);
  const q = await f.call('finance.query'); assert.equal(q.summary.today.net, 0); assert.equal(q.rows.length, 2);
  const old = await f.order('b'), legacy = { ...input, orderId: old.id, transactionId: 'legacy-id-123' };
  await f.call('payment.manualConfirm', legacy); await f.call('payment.manualConfirm', { ...input, orderId: old.id });
  assert.equal(f.store.data.orders[old.id].payment.transactionId, legacy.transactionId);
  assert.equal(Object.keys(f.store.data.receipts).length, 3);
});
test('开启manual但未配置收款码：拒绝下单、付款反馈和取码，不写入订单或占用照片', async () => {
  const f = await fixture(); const prior = await f.order();
  delete f.store.data.settings['manual-payment'];
  const before = JSON.stringify(f.store.data.orders);
  await rejected(f.order(), 'PAYMENT_UNAVAILABLE');
  assert.equal(JSON.stringify(f.store.data.orders), before);
  assert.equal(f.store.data.photos['000000000000000000000002'].orderId, undefined);
  await rejected(f.call('payment.intent', { orderId: prior.id }, 'a'), 'PAYMENT_UNAVAILABLE');
  await rejected(f.call('payment.report', { orderId: prior.id }, 'a'), 'PAYMENT_UNAVAILABLE');
  await rejected(f.call('paymentCode.read', { paymentCodeId: f.code.paymentCodeId, orderId: prior.id, index: 0 }, 'a'), 'PAYMENT_UNAVAILABLE');
  await f.call('payment.settingsSave', { codeId: f.code.paymentCodeId, version: 0, enabled: true });
  const next = await f.order();
  assert.equal((await f.call('payment.intent', { orderId: next.id }, 'a')).mode, 'manual');
  assert.equal(next.payment.status, 'unpaid');
});
test('人工付款：顾客自报不算到账，核款精确金额、账单去重、并发幂等及原业务退款', async () => {
  const f = await fixture(); const o = await f.order();
  const report = await f.call('payment.report', { orderId: o.id }, 'a');
  assert.equal(report.payment.status, 'unpaid'); assert.equal(report.payment.verification, 'requested');
  await rejected(f.call('order.decide', { orderId: o.id, accept: true }), 'INVALID_STATE');
  const confirm = { orderId: o.id, amount: 200, transactionId: 'test-receipt-1', verified: true };
  await rejected(f.call('payment.manualConfirm', confirm, 'a'), 'FORBIDDEN');
  await rejected(f.call('payment.manualConfirm', { ...confirm, amount: 199 }), 'PAYMENT_MISMATCH');
  await rejected(f.call('payment.manualConfirm', { ...confirm, verified: false }), 'INVALID_INPUT');
  const [paid] = await Promise.all([f.call('payment.manualConfirm', confirm), f.call('payment.manualConfirm', confirm)]);
  assert.equal(paid.payment.status, 'paid'); assert.equal(paid.payment.sourceType, 'merchant_verified'); assert.equal(paid.payment.verifiedBy, undefined);
  assert.equal(paid.events.filter(e => e.type === 'manual_payment_confirmed').length, 1);
  const other = await f.order('b');
  await rejected(f.call('payment.manualConfirm', { ...confirm, orderId: other.id }), 'PAYMENT_MISMATCH');
  await f.call('order.decide', { orderId: o.id, accept: true });
  await f.call('refund.request', { orderId: o.id, reason: '测试取消' }, 'a');
  await rejected(f.call('order.progress', { orderId: o.id, next: 'printing' }), 'REFUND_REVIEW_PENDING');
  const reviewed = await f.call('refund.review', { orderId: o.id, approve: true, reason: '未打印', amount: 200 });
  assert.equal(reviewed.refund.status, 'pending'); assert.equal(reviewed.refund.amount, 200);
  const refund = { ...confirm, transactionId: 'test-refund-1' };
  await rejected(f.call('refund.manualConfirm', { ...refund, amount: 100 }), 'PAYMENT_MISMATCH');
  const done = await f.call('refund.manualConfirm', refund);
  assert.equal(done.refund.status, 'success'); assert.equal(done.refund.sourceType, 'merchant_verified');
  assert.deepEqual(await f.call('refund.manualConfirm', refund), done);
});
test('收款码：字节完整、独立命名空间、订单归属/停用/替换版本/撤销会话保护', async () => {
  const f = await fixture(); const o = await f.order(); const id = f.code.paymentCodeId;
  assert.equal(f.store.data.avatars, undefined); assert.equal(f.store.data.photos[id], undefined);
  await rejected(f.call('paymentCode.prepare', { name: 'x', size: 1 }, 'a'), 'FORBIDDEN');
  await rejected(f.call('payment.settingsSave', { version: 1, codeId: id, enabled: false }, 'a'), 'FORBIDDEN');
  const input = { paymentCodeId: id, orderId: o.id, index: 0 };
  const part = await f.call('paymentCode.read', input, 'a'); assert.deepEqual(Buffer.from(part.data, 'base64'), f.png);
  assert.equal(part.fileId, undefined);
  await rejected(f.call('paymentCode.read', input, 'b'), 'NOT_FOUND');
  const replacement = await f.upload(); await f.call('payment.settingsSave', { version: 1, codeId: replacement.paymentCodeId, enabled: true });
  assert.deepEqual(Buffer.from((await f.call('paymentCode.read', input, 'a')).data, 'base64'), f.png);
  const newer = await f.order(); assert.equal(newer.payment.codeId, replacement.paymentCodeId);
  await rejected(f.call('paymentCode.read', { ...input, paymentCodeId: replacement.paymentCodeId }, 'a'), 'FORBIDDEN');
  await f.call('payment.settingsSave', { version: 2, codeId: replacement.paymentCodeId, enabled: false }, 'second');
  await rejected(f.call('paymentCode.read', input, 'a'), 'PAYMENT_UNAVAILABLE');
  await rejected(f.order(), 'PAYMENT_UNAVAILABLE');
  assert.ok(await f.store.get('settings', codeKey(id)));
  await f.access.accounts.logout(f.actors.shop, f.sessions.shop);
  await rejected(f.call('payment.settings'), 'SESSION_INVALID');
});
test('关闭模式仍能准备码，但不能收款核款；旧订单/渠道结算不可转换人工', async () => {
  const f = await fixture('disabled'), o = await f.order();
  assert.equal(o.payment.mode, 'disabled'); assert.equal(o.payment.codeId, undefined);
  await rejected(f.call('payment.manualConfirm', { orderId: o.id, amount: 200, transactionId: 'test-receipt-1', verified: true }), 'PAYMENT_UNAVAILABLE');
  await rejected(f.call('payment.intent', { orderId: o.id }, 'a'), 'PAYMENT_UNAVAILABLE');
  f.access.options.mode = 'manual';
  await rejected(f.call('payment.manualConfirm', { orderId: o.id, amount: 200, transactionId: 'test-receipt-1', verified: true }), 'PAYMENT_MISMATCH');
  await rejected(f.call('payment.intent', { orderId: o.id }, 'a'), 'PAYMENT_MISMATCH');
});

test('私有码直传封存保持字节，伪造文件引用与普通登录商家提权被拒，退出后读取不返回', async () => {
  const f = await fixture(); const crypto = require('node:crypto');
  const image = await sharp(crypto.randomBytes(300 * 300 * 3), { raw: { width: 300, height: 300, channels: 3 } }).png().toBuffer();
  let staging;
  f.io.grant = async (path, size) => {
    staging = path;
    const grant = require('../cloudfunctions/shop/lib/direct-grant').postGrant({ cloudPath: path, size,
      metadata: { url: 'https://test-123.cos.ap-shanghai.myqcloud.com/', fileId: 'cloud://test/' + path, cosFileId: 'test-meta' },
      credentials: { secretId: 'test-id', secretKey: 'test-secret', sessionToken: 'test-token' } });
    assert.equal(grant.formData.acl, 'private'); assert.equal(grant.formData.key, path);
    return { fileId: path, grant };
  };
  const prepared = await f.call('paymentCode.directPrepare', { name: 'generated.png', size: image.length, digest: crypto.createHash('sha1').update(image).digest('hex') });
  await f.io.put(staging, image);
  await rejected(f.call('paymentCode.directConfirm', { paymentCodeId: prepared.paymentCodeId, fileId: 'foreign' }), 'INVALID_INPUT');
  const ready = await f.call('paymentCode.directConfirm', { paymentCodeId: prepared.paymentCodeId });
  await f.io.put(staging, Buffer.from('changed staging'));
  await f.call('payment.settingsSave', { codeId: ready.paymentCodeId, enabled: true, version: 1 });
  const o = await f.order(), input = { orderId: o.id, paymentCodeId: ready.paymentCodeId };
  const meta = await f.call('paymentCode.info', input, 'a'), parts = [];
  for (let index = 0; index < meta.chunkCount; index++) parts.push(Buffer.from((await f.call('paymentCode.read', { ...input, index }, 'a')).data, 'base64'));
  assert.deepEqual(Buffer.concat(parts), image);
  const normal = await f.access.accounts.login(f.actors.shop, 'customer');
  await rejected(f.access.invoke(f.actors.shop, { action: 'payment.settings', authToken: normal.token }), 'FORBIDDEN');
  const get = f.io.get;
  f.io.get = async id => { const bytes = await get(id); await f.access.accounts.logout(f.actors.a, f.sessions.a); return bytes; };
  await rejected(f.call('paymentCode.read', { ...input, index: 0 }, 'a'), 'SESSION_INVALID');
});

test('商家拒单产生全额退款待办，未实际登记不算退款完成，退款交易不能复用', async () => {
  const f = await fixture(), a = await f.order(), b = await f.order('b');
  for (const [i, o] of [a, b].entries()) {
    await f.call('payment.manualConfirm', { orderId: o.id, transactionId: `receipt-${i}`, amount: 200, verified: true });
    const rejected = await f.call('order.decide', { orderId: o.id, accept: false, reason: '测试配送距离' });
    assert.equal(rejected.refund.amount, 200); assert.equal(rejected.refund.status, 'pending');
  }
  const refund = { amount: 200, transactionId: 'refund-shared', verified: true };
  await f.call('refund.manualConfirm', { ...refund, orderId: a.id });
  await rejected(f.call('refund.manualConfirm', { ...refund, orderId: b.id }), 'PAYMENT_MISMATCH');
  assert.equal((await f.call('merchant.order', { orderId: b.id })).refund.status, 'pending');
});
