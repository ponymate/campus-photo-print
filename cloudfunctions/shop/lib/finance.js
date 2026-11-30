'use strict';
const { requireThat: check, integer } = require('./domain');
const DAY = 86400000, OFFSET = 8 * 3600000;
function dateText(time) { return new Date(time + OFFSET).toISOString().slice(0, 10); }
function dateStart(value) {
  check(typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value), 'INVALID_INPUT', '请选择有效日期');
  const at = Date.parse(value + 'T00:00:00+08:00');
  check(Number.isFinite(at) && dateText(at) === value, 'INVALID_INPUT', '请选择有效日期'); return at;
}
function fields(kind) { return kind === 'income' ? { root: 'payment', status: 'paid' } : { root: 'refund', status: 'success' }; }
function entries(orders, kind, from, to) {
  const { root, status } = fields(kind);
  return orders.filter(o => o.payment?.mode === 'manual' && o[root]?.mode === 'manual' && o[root]?.status === status
    && o[root]?.sourceType === 'merchant_verified' && o[root].verifiedAt >= from && o[root].verifiedAt < to)
    .map(o => ({ key: kind + ':' + o.id, orderId: o.id, kind, at: o[root].verifiedAt, amount: o[root].amount,
      recipient: o.address?.recipient || '', n: o.n, orderTotal: o.price.total }));
}
function compare(a, b) { return b.at - a.at || b.orderId.localeCompare(a.orderId) || b.kind.localeCompare(a.kind); }
class Finance {
  constructor(service) { this.service = service; this.store = service.store; }
  async query(actor, input) {
    this.service.admin(actor);
    const now = this.service.clock(), today = dateText(now), month = today.slice(0, 7) + '-01';
    const start = input.start || today, end = input.end || today;
    const from = dateStart(start), endTime = dateStart(end) + DAY;
    check(from < endTime, 'INVALID_INPUT', '开始日期不能晚于结束日期');
    const asOf = input.asOf === undefined ? now + 1 : integer(input.asOf, '查询时间', 1);
    check(asOf <= now + 1, 'INVALID_INPUT', '查询时间无效，请刷新');
    const to = Math.min(endTime, asOf), cursor = input.cursor;
    if (cursor) check(Number.isSafeInteger(cursor.at) && cursor.at >= from && cursor.at < to
      && typeof cursor.orderId === 'string' && /^[a-f0-9]{24,28}$/.test(cursor.orderId)
      && ['income', 'refund'].includes(cursor.kind), 'INVALID_INPUT', '分页位置无效，请重新查询');
    const summaries = new Map();
    const summary = (a, b) => {
      const key = a + ':' + b;
      if (!summaries.has(key)) summaries.set(key, (async () => {
      const [income, refund] = await Promise.all(['income', 'refund'].map(kind => this.store.financeSummary(kind, a, b)));
      return { income: income.amount, refund: refund.amount, net: income.amount - refund.amount, incomeCount: income.count, refundCount: refund.count };
      })());
      return summaries.get(key);
    };
    const [groups, totals] = await Promise.all([
      Promise.all(['income', 'refund'].map(kind => this.store.financeRows(kind, from, to, cursor, 21))),
      cursor ? null : Promise.all([summary(dateStart(today), asOf), summary(dateStart(month), asOf), summary(from, to)])
    ]);
    const combined = groups.flat().sort(compare), rows = combined.slice(0, 20), last = rows[rows.length - 1];
    return { start, end, asOf, today, month, rows, hasMore: combined.length > 20,
      nextCursor: combined.length > 20 ? { at: last.at, orderId: last.orderId, kind: last.kind } : null,
      ...(totals ? { summary: { today: totals[0], month: totals[1], selected: totals[2] } } : {}) };
  }
}
module.exports = { Finance, dateStart, dateText, fields, entries, compare };
