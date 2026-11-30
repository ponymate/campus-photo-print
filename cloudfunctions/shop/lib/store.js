'use strict';

// 本地测试仓库：串行提交模拟事务，不作为生产数据库。
class MemoryStore {
  constructor() { this.data = {}; this.queue = Promise.resolve(); }
  async orderSummaries(filters, offset) { return (await this.list('orders', filters, 50, offset)).map(require('./order-summary').summary); }
  async financeSummary(kind, from, to) {
    const rows = require('./finance').entries(Object.values(this.data.orders || {}), kind, from, to);
    return { amount: rows.reduce((s, r) => s + r.amount, 0), count: rows.length };
  }
  async financeRows(kind, from, to, cursor, limit) {
    const { entries, compare } = require('./finance');
    return entries(Object.values(this.data.orders || {}), kind, from, to).filter(r => !cursor || compare(r, cursor) > 0).sort(compare).slice(0, limit);
  }
  async get(collection, id) { return structuredClone(this.data[collection]?.[id] || null); }
  async list(collection, filters = {}, limit = 50, offset = 0) {
    return Object.values(this.data[collection] || {}).filter(row => Object.entries(filters).every(([k, v]) => row[k] === v))
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || String(b.id).localeCompare(String(a.id))).slice(offset, offset + limit).map(row => structuredClone(row));
  }
  atomic(fn) {
    const run = this.queue.then(async () => {
      const draft = structuredClone(this.data);
      const result = await fn({ get: async (c, id) => structuredClone(draft[c]?.[id] || null),
        set: async (c, id, value) => { (draft[c] ||= {})[id] = structuredClone(value); } });
      this.data = draft; return result;
    });
    this.queue = run.catch(() => {}); return run;
  }
}
class CloudStore {
  constructor(db, performance) { this.db = db; this.performance = performance; }
  measure(name, operation) { return this.performance ? this.performance.measure(name, operation) : operation(); }
  async read(scope, collection, id) {
    try { const result = await this.measure(collection === 'sessions' ? 'sessionRead' : 'documentRead', () => scope.collection(collection).doc(id).get()); return result.data || null; }
    catch (error) {
      if (/DOCUMENT_NOT_EXIST|document.*(not exist|not found)/i.test(`${error.errCode} ${error.message}`)) return null;
      throw error;
    }
  }
  get(c, id) { return this.read(this.db, c, id); }
  async orderSummaries(filters, offset) {
    const $ = this.db.command.aggregate;
    let query = this.db.collection('orders').aggregate().match(filters).sort({ createdAt: -1, id: -1 });
    if (offset) query = query.skip(offset);
    const result = await query.limit(50).project({ _id: 0, id: 1, n: 1, createdAt: 1, fulfillment: 1,
      photoCount: $.size($.ifNull(['$photos', []])), 'price.total': 1, 'price.subtotal': 1, 'price.discount': 1, 'price.deliveryFee': 1,
      'address.recipient': 1, 'address.detail': 1, 'payment.mode': 1, 'payment.status': 1, 'payment.verification': 1,
      'refund.mode': 1, 'refund.status': 1, 'refundRequest.status': 1 }).end();
    const rows = result.list || result.data; if (!Array.isArray(rows)) throw Error('订单列表读取失败，请稍后重试'); return rows;
  }
  financeMatch(kind, from, to) {
    const { root, status } = require('./finance').fields(kind), cmd = this.db.command;
    return { 'payment.mode': 'manual', [`${root}.mode`]: 'manual', [`${root}.status`]: status,
      [`${root}.sourceType`]: 'merchant_verified', [`${root}.verifiedAt`]: cmd.gte(from).and(cmd.lt(to)) };
  }
  async financeSummary(kind, from, to) {
    const { root } = require('./finance').fields(kind), $ = this.db.command.aggregate;
    const result = await this.db.collection('orders').aggregate().match(this.financeMatch(kind, from, to))
      .group({ _id: null, amount: $.sum('$' + root + '.amount'), count: $.sum(1) }).end();
    const rows = result.list || result.data; if (!Array.isArray(rows)) throw Error('财务汇总返回无效，请稍后重试');
    return { amount: rows[0]?.amount || 0, count: rows[0]?.count || 0 };
  }
  async financeRows(kind, from, to, cursor, limit) {
    const { root } = require('./finance').fields(kind), cmd = this.db.command, at = root + '.verifiedAt';
    let query = this.db.collection('orders').aggregate().match(this.financeMatch(kind, from, to));
    if (cursor) {
      const clauses = [{ [at]: cmd.lt(cursor.at) }, { [at]: cursor.at, id: cmd.lt(cursor.orderId) }];
      if (kind.localeCompare(cursor.kind) < 0) clauses.push({ [at]: cursor.at, id: cursor.orderId });
      query = query.match(cmd.or(clauses));
    }
    const result = await query.sort({ [at]: -1, id: -1 }).limit(limit)
      .project({ _id: 0, id: 1, n: 1, 'address.recipient': 1, 'price.total': 1, [root + '.amount']: 1, [at]: 1 }).end();
    const rows = result.list || result.data; if (!Array.isArray(rows)) throw Error('收支记录返回无效，请稍后重试');
    return rows.map(o => ({ key: kind + ':' + o.id, orderId: o.id, kind, at: o[root].verifiedAt,
      amount: o[root].amount, recipient: o.address?.recipient || '', n: o.n, orderTotal: o.price.total }));
  }
  async list(c, filters = {}, limit = 50, offset = 0) { return (await this.db.collection(c).where(filters).orderBy('createdAt', 'desc').orderBy('id', 'desc').skip(offset).limit(limit).get()).data; }
  async atomic(fn, { retryTransferResource = false } = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.measure('transaction', () => this.db.runTransaction(tx => fn({ get: (c, id) => this.read(tx, c, id),
          set: (c, id, value) => { const { _id, ...data } = value; return this.measure(c === 'sessions' ? 'sessionWrite' : 'documentWrite', () => tx.collection(c).doc(id).set({ data })); } })));
      } catch (error) {
        // wx-server-sdk会把部分事务读写冲突包装为-501001，内层只识别code的自动重试无法覆盖。
        // 普通业务只重试明确冲突。传输事务由调用方保证幂等，允许对SDK泛化资源错误有限重跑，
        // 不把-501001宣称为确定冲突；每次都重验会话，不扩大到其他错误或普通订单/资金事务。
        const conflict = error.code === 'DATABASE_TRANSACTION_CONFLICT'
          || (error.errCode === -501001 && /database transaction conflict/i.test(String(error.errMsg || error.message)));
        const retryable = conflict || (retryTransferResource && error.errCode === -501001);
        if (!retryable || attempt >= 2) throw error;
        this.performance?.count('transactionRetry');
        await new Promise(resolve => setTimeout(resolve, 80 * (2 ** attempt) + Math.floor(Math.random() * 80)));
      }
    }
  }
}
module.exports = { MemoryStore, CloudStore };
