'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { MemoryStore } = require('../cloudfunctions/shop/lib/store');
const { Access } = require('../cloudfunctions/shop/lib/access');
const { dateStart } = require('../cloudfunctions/shop/lib/finance');
async function fixture() {
  const now = Date.parse('2026-10-17T12:00:00+08:00'), store = new MemoryStore();
  const access = new Access(store, { appId: 'test', admins: ['shop'], mode: 'manual', clock: () => now });
  const actor = { id: 'shop', appId: 'test' }, session = await access.accounts.login(actor, 'merchant');
  const call = input => access.invoke(actor, { action: 'finance.query', input, authToken: session.token });
  const put = (i, at, refundAt, amount = 200) => {
    const id = i.toString(16).padStart(24, '0');
    const record = time => ({ mode: 'manual', sourceType: 'merchant_verified', verifiedAt: time, amount, transactionId: 'legacy-private-id', verifiedBy: 'shop' });
    const order = { id, ownerId: 'private-person', n: 1, price: { total: amount }, address: { recipient: '测试顾客', contact: 'private-contact' },
      payment: { ...record(at), status: 'paid' }, ...(refundAt ? { refund: { ...record(refundAt), status: 'success' } } : {}) };
    (store.data.orders ||= {})[id] = order; return order;
  };
  return { now, store, access, actor, session, call, put };
}
test('收支按北京时间登记日/月：跨月退款可为负，未核实、模拟与待退款不计入', async () => {
  const f = await fixture(), today = dateStart('2026-10-17'), month = dateStart('2026-10-01');
  f.put(1, month - 1, today, 300); f.put(2, today - 1); f.put(3, today, undefined, 500);
  f.put(4, today).payment.status = 'unpaid'; f.put(5, today).payment.mode = 'mock';
  f.put(6, today).payment.sourceType = 'provider'; f.put(7, today, today).refund.status = 'pending';
  const q = await f.call({});
  assert.deepEqual(q.summary.today, { income: 700, refund: 300, net: 400, incomeCount: 2, refundCount: 1 });
  assert.equal(q.summary.month.income, 900); assert.equal(q.summary.month.net, 600);
  const negative = await f.call({ start: '2026-10-17', end: '2026-10-17', asOf: today + 1 });
  assert.equal(negative.rows.length, 3);
  const single = await fixture(); single.put(1, month - 1, today, 300);
  assert.equal((await single.call({})).summary.month.net, -300);
  const text = JSON.stringify(q); for (const secret of ['legacy-private-id', 'private-person', 'private-contact', 'verifiedBy', 'transactionId']) assert(!text.includes(secret));
});
test('全量汇总超过100条，收入/退款同毫秒游标无遗漏重复，后续新登记不混入本次分页', async () => {
  const f = await fixture(), at = f.now - 1000;
  for (let i = 1; i <= 123; i++) f.put(i, at, i % 2 ? at : undefined, i);
  let q = await f.call({}), rows = [...q.rows];
  assert.equal(q.summary.today.incomeCount, 123); assert.equal(q.summary.today.income, 123 * 124 / 2);
  assert.equal(q.summary.today.refundCount, 62); assert.equal(q.summary.today.refund, 62 * 62);
  f.put(999, f.now + 1);
  while(q.hasMore) {
    q = await f.call({ start: q.start, end: q.end, asOf: q.asOf, cursor: q.nextCursor });
    assert.equal(q.summary, undefined); rows.push(...q.rows);
  }
  assert.equal(rows.length, 185); assert.equal(new Set(rows.map(r => r.key)).size, 185);
  assert.equal(rows[0].kind, 'refund'); assert.equal(rows[1].kind, 'income');
  assert.equal(rows[0].orderId, rows[1].orderId);
});
test('日期、游标校验；游客、普通登录（含白名单）、退出及迟到响应拒绝账本', async () => {
  const f = await fixture();
  for (const input of [{ start: '2026-02-30' }, { start: '2026-11-01', end: '2026-10-01' }, { asOf: f.now + 10 }, { cursor: { at: f.now, orderId: 'bad', kind: 'income' } }])
    await assert.rejects(f.call(input), e => e.code === 'INVALID_INPUT');
  await assert.rejects(f.access.invoke(f.actor, { action: 'finance.query' }), e => e.code === 'LOGIN_REQUIRED');
  const normal = await f.access.accounts.login(f.actor, 'customer');
  await assert.rejects(f.access.invoke(f.actor, { action: 'finance.query', authToken: normal.token }), e => e.code === 'FORBIDDEN');
  const original = f.store.financeSummary.bind(f.store); let once = false;
  f.store.financeSummary = async (...args) => { const r = await original(...args); if(!once) {once = true; await f.access.accounts.logout(f.actor, f.session.token);} return r; };
  await assert.rejects(f.call({}), e => e.code === 'SESSION_INVALID');
  await assert.rejects(f.call({}), e => e.code === 'SESSION_INVALID');
});
