'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const { MemoryStore } = require('../cloudfunctions/shop/lib/store'); const { ShopService } = require('../cloudfunctions/shop/lib/service');
const { quote } = require('../cloudfunctions/shop/lib/domain');
const user = { id: 'alice', role: 'user' }, other = { id: 'bob', role: 'user' }, admin = { id: 'merchant', role: 'admin' };
async function fixture(options = {}) {
  const store = new MemoryStore(); const service = new ShopService(store, { mode: 'mock', mockUsers: ['alice', 'merchant'], ...options });
  const price = await service.savePrice(admin, { unitPrice: 100, deliveryFee: 200, threshold: 1000, reduction: 100, enabled: true });
  async function photo(actor = user) { const p = await service.preparePhoto(actor, '相片.png'); await service.confirmPhoto(actor, p.photoId, { readable: true, fileId: p.photoId, hash: 'sha256', width: 50, height: 76, format: 'png' }); return p.photoId; }
  async function input() { const photos = await Promise.all([4, 3, 3].map(async quantity => ({ photoId: await photo(), quantity })));
    return { key: 'one-order', n: 10, photos, address: { recipient: '同学', contact: '123456', detail: '远校区宿舍' }, priceVersion: price.version, quotedTotal: quote(10, price).total }; }
  async function order() { return service.createOrder(user, await input()); }
  async function paid() { const o = await order(); await service.mockPayment(user, o.id, 'success'); return service.order(user, o.id); }
  return { service, store, price, photo, input, order, paid };
}
const code = expected => error => { assert.equal(error.code, expected); return true; };

test('A08/A09: 用户订单与照片隔离，普通用户不能改价或接单', async () => {
  const f = await fixture(); const o = await f.order();
  assert.equal((await f.service.orders(other)).length, 0);
  await assert.rejects(f.service.order(other, o.id), code('NOT_FOUND'));
  await assert.rejects(f.service.authorizedPhoto(other, o.photos[0].photoId), code('NOT_FOUND'));
  await assert.rejects(f.service.savePrice(user, {}), code('FORBIDDEN'));
  await assert.rejects(f.service.decideOrder(user, o.id, true), code('FORBIDDEN'));
  await assert.rejects(f.service.dispatch(null, 'meta'), code('UNAUTHENTICATED'));
});
test('A10/A11: 调价不改旧单；旧报价不能落单', async () => {
  const f = await fixture(); const old = await f.order();
  await f.service.savePrice(admin, { ...f.price, unitPrice: 200 });
  assert.equal((await f.service.order(user, old.id)).price.total, 1100);
  const input = await f.input(); input.key = 'new';
  await assert.rejects(f.service.createOrder(user, input), code('PRICE_CHANGED'));
});
test('A15: 并发重试一张单，重复key不同内容拒绝，照片不能跨单复用', async () => {
  const f = await fixture(); const input = await f.input();
  const [a, b] = await Promise.all([f.service.createOrder(user, input), f.service.createOrder(user, input)]);
  assert.equal(a.id, b.id); assert.equal((await f.service.orders(user)).length, 1);
  await assert.rejects(f.service.createOrder(user, { ...input, address: { ...input.address, detail: '另一处' } }), code('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(f.service.createOrder(user, { ...input, key: 'other' }), code('INVALID_PHOTO'));
});
test('确认金额必须对应最新N；错误订单不占用照片', async () => {
  const f = await fixture(); const input = await f.input();
  await assert.rejects(f.service.createOrder(user, { ...input, quotedTotal: 1 }), code('PRICE_CHANGED'));
  assert.equal((await f.store.get('photos', input.photos[0].photoId)).orderId, null);
  await f.service.createOrder(user, input);
});
test('A15/A26: 未完成/不可读/他人照片不能落单或付款', async () => {
  const f = await fixture(); const input = await f.input(); const pending = await f.service.preparePhoto(user, '坏照片');
  input.photos[0].photoId = pending.photoId;
  await assert.rejects(f.service.createOrder(user, input), code('INVALID_PHOTO'));
  await assert.rejects(f.service.confirmPhoto(user, pending.photoId, { readable: false }), code('UNREADABLE_PHOTO'));
  input.photos[0].photoId = await f.photo(other);
  await assert.rejects(f.service.createOrder(user, input), code('INVALID_PHOTO'));
  assert.equal((await f.service.orders(user)).length, 0);
});
test('A19/A22/A23: 任意自填地址可下单，未支付、取消、失败都不接单或制作', async () => {
  const f = await fixture(); const o = await f.order(); assert.equal(o.fulfillment, 'unpaid');
  for (const result of ['cancel', 'fail']) await f.service.mockPayment(user, o.id, result);
  await assert.rejects(f.service.decideOrder(admin, o.id, true), code('INVALID_STATE'));
  await assert.rejects(f.service.progress(admin, o.id, 'printing'), code('INVALID_STATE'));
  await assert.rejects(f.service.dispatch(user, 'payment.success', { orderId: o.id }), code('UNKNOWN_ACTION'));
  await f.service.mockPayment(user, o.id, 'success'); assert.equal((await f.service.order(user, o.id)).fulfillment, 'awaiting_review');
});
test('A24: 可信付款检查金额、币种和环境，重复回调不会回退制作进度', async () => {
  const f = await fixture(); const o = await f.order();
  const result = { orderId: o.id, amount: 1100, currency: 'CNY', mode: 'mock', transactionId: 'transaction1' };
  await assert.rejects(f.service.settlePayment({ ...result, amount: 1 }), code('PAYMENT_MISMATCH'));
  await assert.rejects(f.service.settlePayment({ ...result, mode: 'wechat' }), code('PAYMENT_MISMATCH'));
  await Promise.all([f.service.settlePayment(result), f.service.settlePayment(result)]);
  await f.service.decideOrder(admin, o.id, true); await f.service.progress(admin, o.id, 'printing');
  await f.service.settlePayment(result); const latest = await f.service.order(user, o.id);
  assert.equal(latest.fulfillment, 'printing'); assert.equal(latest.events.filter(e => e.type === 'paid').length, 1);
});
test('A12/A14: 清单份数稳定，状态不可跳步，支付与交付分离', async () => {
  const f = await fixture(); const o = await f.paid(); await f.service.decideOrder(admin, o.id, true);
  await assert.rejects(f.service.progress(admin, o.id, 'completed'), code('INVALID_STATE'));
  for (const next of ['printing', 'ready', 'completed']) await f.service.progress(admin, o.id, next);
  const final = await f.service.order(user, o.id); assert.deepEqual(final.photos.map(p => p.quantity), [4, 3, 3]); assert.equal(final.printed, true); assert.equal(final.payment.status, 'paid');
});
test('A20/A21: 拒单事务必然留下全额退款待办，退款失败仍可跟进', async () => {
  const f = await fixture(); const o = await f.paid(); const rejected = await f.service.decideOrder(admin, o.id, false, '地址太远');
  assert.equal(rejected.fulfillment, 'rejected'); assert.equal(rejected.refund.amount, 1100); assert.equal(rejected.refund.status, 'pending');
  assert.equal(rejected.refundRequest, null); assert.equal(rejected.payment.status, 'paid');
  await f.service.mockRefund(admin, o.id, 'failed'); assert.equal((await f.service.order(user, o.id)).refund.status, 'failed');
  await f.service.mockRefund(admin, o.id, 'success'); const final = await f.service.order(user, o.id);
  await f.service.settleRefund({ orderId: o.id, refundId: final.refund.id, amount: 1100, mode: 'mock', status: 'failed' });
  assert.equal((await f.service.order(user, o.id)).refund.status, 'success');
});
test('显式关闭退款开关时拒单被拦截，保留原状态', async () => {
  const f = await fixture({ policy: {} }); const o = await f.paid();
  await assert.rejects(f.service.decideOrder(admin, o.id, false, '太远'), code('POLICY_PENDING'));
  assert.equal((await f.service.order(user, o.id)).fulfillment, 'awaiting_review');
  await assert.rejects(f.service.requestRefund(user, o.id, '取消'), code('POLICY_PENDING'));
});
test('A27/A29: 未打印退款需审核，批准不等于资金已退，申请时暂停打印', async () => {
  const f = await fixture(); const o = await f.paid(); await f.service.decideOrder(admin, o.id, true);
  await f.service.requestRefund(user, o.id, '不需要了');
  await assert.rejects(f.service.progress(admin, o.id, 'printing'), code('REFUND_REVIEW_PENDING'));
  const reviewed = await f.service.reviewRefund(admin, o.id, true, '同意', 1100);
  assert.equal(reviewed.refundRequest.status, 'approved'); assert.equal(reviewed.refund.status, 'pending'); assert.equal(reviewed.payment.status, 'paid');
  await f.service.mockRefund(admin, o.id, 'success'); assert.equal((await f.service.order(user, o.id)).refund.status, 'success');
});
test('A28: 打印完成普通退款不通过；拒申请不作废订单，不一概拒绝质量问题', async () => {
  const f = await fixture(); const o = await f.paid(); await f.service.decideOrder(admin, o.id, true);
  await f.service.progress(admin, o.id, 'printing'); await f.service.progress(admin, o.id, 'ready');
  await f.service.requestRefund(user, o.id, '普通取消');
  // 已确认暂停的是新打印；全部打印完成后的申请不应阻塞既有交付。
  await f.service.progress(admin, o.id, 'completed');
  await assert.rejects(f.service.reviewRefund(admin, o.id, true, '批准', 1100), code('ALREADY_PRINTED'));
  const denied = await f.service.reviewRefund(admin, o.id, false, '照片已经完成打印');
  assert.equal(denied.fulfillment, 'completed'); assert.equal(denied.payment.status, 'paid'); assert.equal(denied.refund, null);
  await assert.rejects(f.service.requestRefund(user, o.id, '成品有质量问题', 'exception'), code('POLICY_PENDING'));
});
test('模拟支付仅允许开发白名单；普通用户不能模拟退款', async () => {
  const f = await fixture(); await assert.rejects(f.service.mockRefund(user, 'none', 'success'), code('FORBIDDEN'));
  await assert.rejects(f.service.mockPayment(other, 'none', 'success'), code('MOCK_DISABLED'));
  const real = await fixture({ mode: 'wechat' }); const o = await real.order();
  await assert.rejects(real.service.mockPayment(user, o.id, 'success'), code('MOCK_DISABLED'));
});
test('切换支付环境不会把模拟订单送入真实支付或退款', async () => {
  const f = await fixture(); const o = await f.order();
  f.service.mode = 'wechat'; await assert.rejects(f.service.paymentIntent(user, o.id), code('PAYMENT_MISMATCH'));
  f.service.mode = 'mock'; await f.service.mockPayment(user, o.id, 'success');
  await f.service.decideOrder(admin, o.id, false, '测试拒单');
  f.service.mode = 'wechat'; await assert.rejects(f.service.startRefund(admin, o.id), code('REFUND_MISMATCH'));
  assert.equal((await f.service.order(user, o.id)).refund.status, 'pending');
});
test('订单分页可读到第100单之后，保持归属隔离及同时间排序', async () => {
  const f = await fixture();
  await f.store.atomic(async tx => { for (let i = 0; i < 125; i++) {
    const id = String(i).padStart(4, '0'); await tx.set('orders', id, { id, ownerId: i < 120 ? user.id : other.id, createdAt: 1000 });
  } });
  const rows = [];
  for (const offset of [0, 50, 100]) rows.push(...await f.service.dispatch(user, 'orders', { offset }));
  assert.equal(rows.length, 120); assert.equal(new Set(rows.map(o => o.id)).size, 120);
  assert.equal(rows[0].id, '0119'); assert.equal(rows[119].id, '0000');
  await assert.rejects(f.service.orders(user, -1), code('INVALID_INPUT'));
});
test('A16: 保留期限未定时不清理；显式测试期限只预览完成订单与草稿', async () => {
  let now = 1000; const f = await fixture({ clock: () => now }); const o = await f.paid(); await f.photo();
  now += 10 * 86400000; assert.equal((await f.service.cleanupCandidates(admin)).candidates.length, 0);
  f.service.retention = { draftDays: 1, completedDays: 1 };
  assert.equal((await f.service.cleanupCandidates(admin)).candidates.length, 1);
  for (const next of ['accepted', 'printing', 'ready', 'completed']) { if (next === 'accepted') await f.service.decideOrder(admin, o.id, true); else await f.service.progress(admin, o.id, next); }
  now += 2 * 86400000; const preview = await f.service.cleanupCandidates(admin);
  assert.equal(preview.candidates.length, 4); assert.equal(preview.dryRun, true);
  assert.equal((await f.service.authorizedPhoto(user, o.photos[0].photoId)).status, 'ready');
});
