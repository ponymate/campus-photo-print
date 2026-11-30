'use strict';
const crypto = require('node:crypto');
const { requireThat: check, integer } = require('./domain');
const codeKey = id => `payment-code-${id}`;
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
function reference(value) {
  check(typeof value === 'string' && /^[A-Za-z0-9_-]{6,100}$/.test(value.trim()), 'INVALID_INPUT', '请填写账单中完整的交易单号（至少6位字母或数字）');
  return value.trim();
}
class ManualPayments {
  constructor(service) { this.service = service; this.store = service.store; }
  async settings(actor) {
    this.service.admin(actor);
    return await this.store.get('settings', 'manual-payment') || { version: 0, codeId: null, enabled: false };
  }
  async save(actor, input) {
    this.service.admin(actor);
    check(Object.keys(input).every(k => ['version', 'codeId', 'enabled'].includes(k)) && typeof input.enabled === 'boolean', 'INVALID_INPUT', '收款设置无效');
    integer(input.version, '收款设置版本', 0);
    check(typeof input.codeId === 'string' && /^[a-f0-9]{24}$/.test(input.codeId), 'INVALID_INPUT', '请先上传收款码');
    return this.store.atomic(async tx => {
      const old = await tx.get('settings', 'manual-payment');
      const code = await tx.get('settings', codeKey(input.codeId));
      check(input.version === (old?.version || 0), 'PAYMENT_SETTINGS_CHANGED', '收款设置已变化，请刷新后重试');
      check(code?.status === 'ready' && (code.ownerId === actor.id || old?.codeId === code.id), 'INVALID_INPUT', '收款码尚未完成或不属于本次上传');
      const value = { version: input.version + 1, codeId: code.id, enabled: input.enabled, updatedAt: this.service.clock(), actor: actor.id };
      await tx.set('settings', 'manual-payment', value); return value;
    });
  }
  async intent(actor, order) {
    check(this.service.mode === 'manual' && order.payment.mode === 'manual', 'PAYMENT_UNAVAILABLE', '此订单未开放人工付款');
    const config = await this.store.get('settings', 'manual-payment');
    check(config?.enabled && order.payment.codeId, 'PAYMENT_UNAVAILABLE', '店铺暂未开放收款，请联系店铺');
    return { mode: 'manual', orderId: order.id, amount: order.price.total, codeId: order.payment.codeId };
  }
  async report(actor, input) {
    // 包括照片可用性及当前模式检查；事务内再次校验订单与收款开关。
    await this.service.paymentIntent(actor, input.orderId);
    return this.store.atomic(async tx => {
      const o = await tx.get('orders', input.orderId); this.service.owner(actor, o);
      check(o.ownerId === actor.id && o.payment.mode === 'manual' && o.payment.status === 'unpaid', 'INVALID_STATE', '请刷新订单状态');
      check((await tx.get('settings', 'manual-payment'))?.enabled, 'PAYMENT_UNAVAILABLE', '店铺暂未开放收款');
      if (o.payment.verification === 'requested') return o;
      o.payment.verification = 'requested'; o.payment.reportedAt = this.service.clock();
      this.service.event(o, actor, 'payment_reported'); await tx.set('orders', o.id, o); return o;
    });
  }
  async confirm(actor, input, refund = false) {
    this.service.admin(actor);
    check(this.service.mode === 'manual', 'PAYMENT_UNAVAILABLE', '人工资金记录尚未启用');
    check(input.verified === true, 'INVALID_INPUT', '请先核对实际账单');
    // 旧客户端仍可提交账单号；新客户端省略，按订单/类型幂等登记。
    const transactionId = input.transactionId ? reference(input.transactionId) : null;
    integer(input.amount, '实收或退款金额（分）', 1);
    return this.store.atomic(async tx => {
      const o = await tx.get('orders', input.orderId); this.service.owner(actor, o);
      check(o.payment.mode === 'manual', 'PAYMENT_MISMATCH', '不能修改其他支付方式的订单');
      const record = refund ? o.refund : o.payment;
      check(record && (!refund || (o.payment.status === 'paid' && record.mode === 'manual')), 'INVALID_STATE', '没有可登记的退款');
      check(input.amount === (refund ? record.amount : o.price.total), 'PAYMENT_MISMATCH', '金额与订单不符，请先核对实际账单');
      const finalStatus = refund ? 'success' : 'paid';
      if (record.status === finalStatus) {
        check((!transactionId || record.transactionId === transactionId) && record.sourceType === 'merchant_verified', 'PAYMENT_MISMATCH', '已登记其他交易，请勿重复核款'); return o;
      }
      check(refund ? ['pending', 'processing', 'failed'].includes(record.status) : record.status === 'unpaid' && o.fulfillment === 'unpaid', 'INVALID_STATE', '当前订单不能登记此操作');
      const key = transactionId ? hash(`manual:${refund ? 'refund' : 'receipt'}:${transactionId}`)
        : hash(`manual:order:${refund ? 'refund' : 'receipt'}:${o.id}`);
      const old = await tx.get('receipts', key);
      check(!old || old.orderId === o.id, 'PAYMENT_MISMATCH', '这笔交易已登记到另一订单');
      Object.assign(record, { status: finalStatus, transactionId, sourceType: 'merchant_verified', verifiedAt: this.service.clock(), verifiedBy: actor.id, amount: input.amount });
      if (refund) { record.resultAt = record.verifiedAt; record.failure = ''; }
      else { record.paidAt = record.verifiedAt; record.verification = 'confirmed'; o.fulfillment = 'awaiting_review'; }
      this.service.event(o, actor, refund ? 'manual_refund_confirmed' : 'manual_payment_confirmed');
      await tx.set('receipts', key, { orderId: o.id, type: refund ? 'manual_refund' : 'manual_receipt', amount: input.amount });
      await tx.set('orders', o.id, o); return o;
    });
  }
}
module.exports = { ManualPayments, codeKey };
