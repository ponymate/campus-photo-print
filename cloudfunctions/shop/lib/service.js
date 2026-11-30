'use strict';
const crypto = require('node:crypto');
const { confirmedPolicy } = require('./policy');
const { requireThat: check, integer, validateAllocation, validatePrice, quote } = require('./domain');
const id = () => crypto.randomBytes(12).toString('hex');
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const cleanText = (value, name, max = 500) => { check(typeof value === 'string' && value.trim().length > 0 && value.length <= max, 'INVALID_INPUT', `请填写有效${name}`); return value.trim(); };

class ShopService {
  constructor(store, options = {}) {
    this.store = store; this.clock = options.clock || Date.now;
    this.mode = options.mode || 'disabled'; this.mockUsers = new Set(options.mockUsers || []);
    this.retention = options.retention || { draftDays: null, completedDays: null };
    this.policy = options.policy || confirmedPolicy;
    this.manual = new (require('./manual-payments').ManualPayments)(this);
  }
  actor(actor) { check(actor && typeof actor.id === 'string' && actor.id.length > 0, 'UNAUTHENTICATED', '请先登录'); }
  admin(actor) { this.actor(actor); check(actor.role === 'admin', 'FORBIDDEN', '仅商家可操作'); }
  owner(actor, order) { this.actor(actor); check(order && (order.ownerId === actor.id || actor.role === 'admin'), 'NOT_FOUND', '订单不存在或无权访问'); }
  mock(actor) { this.actor(actor); check(this.mode === 'mock' && this.mockUsers.has(actor.id), 'MOCK_DISABLED', '当前环境不允许模拟资金操作'); }
  event(order, actor, type, detail = '') { order.events.push({ type, detail, actor: actor.id, at: this.clock() }); }
  async meta(actor) {
    this.actor(actor); const [price, contact] = await Promise.all([this.store.get('settings', 'price'), this.contact()]);
    return { user: { role: actor.role, id: actor.id }, price, contact, mode: this.mode, simulationAllowed: this.mode === 'mock' && this.mockUsers.has(actor.id), retention: this.retention, policy: this.policy };
  }
  async contact() { const value = await this.store.get('settings', 'contact'); return { wechat: value?.wechat || '', version: value?.version || 0 }; }
  async saveContact(actor, input) {
    this.admin(actor);
    check(Object.keys(input).every(k => ['wechat', 'version'].includes(k)) && typeof input.wechat === 'string'
      && /^(?:[A-Za-z0-9_-]{1,64})?$/.test(input.wechat.trim()), 'INVALID_INPUT', '微信号仅填写字母、数字、下划线或减号，可留空隐藏');
    integer(input.version, '联系信息版本', 0);
    return this.store.atomic(async tx => {
      const old = await tx.get('settings', 'contact');
      check(input.version === (old?.version || 0), 'CONTACT_CHANGED', '联系微信已被修改，请刷新页面后重试');
      const value = { wechat: input.wechat.trim(), version: (old?.version || 0) + 1 };
      await tx.set('settings', 'contact', value); return value;
    });
  }
  async savePrice(actor, input) {
    this.admin(actor); const valid = validatePrice(input);
    return this.store.atomic(async tx => {
      const before = await tx.get('settings', 'price');
      if (before) check(input.version === before.version, 'PRICE_CHANGED', '价格已被修改，请刷新后重试');
      const price = { ...valid, version: (before?.version || 0) + 1, createdAt: this.clock() };
      await tx.set('settings', 'price', price); return price;
    });
  }
  async preparePhoto(actor, name) {
    this.actor(actor); const photoId = id();
    const photo = { id: photoId, ownerId: actor.id, name: cleanText(name, '文件名', 255), status: 'uploading',
      stagingPath: `staging/${actor.id}/${photoId}`, createdAt: this.clock(), orderId: null };
    await this.store.atomic(tx => tx.set('photos', photoId, photo)); return { photoId, cloudPath: photo.stagingPath };
  }
  // 仅由服务端解码/私有存储适配器调用；不出现在客户端操作分发中。
  async confirmPhoto(actor, photoId, verified) {
    this.actor(actor);
    return this.store.atomic(async tx => {
      const photo = await tx.get('photos', photoId);
      check(photo && photo.ownerId === actor.id && photo.status === 'uploading', 'INVALID_PHOTO', '上传记录不存在或已处理');
      check(verified.readable && verified.fileId && verified.hash && verified.width > 0 && verified.height > 0, 'UNREADABLE_PHOTO', '无法读取该照片，请重试或更换');
      Object.assign(photo, { status: 'ready', fileId: verified.fileId, hash: verified.hash, width: verified.width, height: verified.height, format: verified.format });
      await tx.set('photos', photoId, photo); return { photoId, status: 'ready', width: photo.width, height: photo.height };
    });
  }
  async authorizedPhoto(actor, photoId) {
    this.actor(actor); const photo = await this.store.get('photos', photoId);
    check(photo && (photo.ownerId === actor.id || actor.role === 'admin'), 'NOT_FOUND', '照片不存在或无权访问');
    check(photo.status === 'ready', 'PHOTO_UNAVAILABLE', '照片尚未准备好或已清理'); return photo;
  }
  async createOrder(actor, input) {
    this.actor(actor); validateAllocation(input.n, input.photos);
    const key = cleanText(input.key, '提交标识', 100);
    const address = { recipient: cleanText(input.address?.recipient, '收件人', 50), contact: cleanText(input.address?.contact, '联系方式', 80), detail: cleanText(input.address?.detail, '配送地址', 300) };
    const canonical = { n: input.n, photos: input.photos.map(p => ({ photoId: p.photoId, quantity: p.quantity })), address, priceVersion: input.priceVersion };
    const orderId = digest([actor.id, key]).slice(0, 28); const fingerprint = digest(canonical);
    return this.store.atomic(async tx => {
      const old = await tx.get('orders', orderId);
      if (old) { check(old.fingerprint === fingerprint, 'IDEMPOTENCY_CONFLICT', '此提交标识已用于另一份订单'); return old; }
      const price = await tx.get('settings', 'price'); const snapshot = quote(input.n, price);
      check(input.priceVersion === price.version, 'PRICE_CHANGED', '价格已变化，请核对最新金额后再次确认', snapshot);
      check(input.quotedTotal === snapshot.total, 'PRICE_CHANGED', '确认金额与当前张数不一致，请重新核对', snapshot);
      let paymentCode;
      if (this.mode === 'manual') {
        paymentCode = await tx.get('settings', 'manual-payment');
        check(paymentCode?.enabled && paymentCode.codeId, 'PAYMENT_UNAVAILABLE', '店铺暂未开放收款，请联系店铺');
        check((await tx.get('settings', require('./manual-payments').codeKey(paymentCode.codeId)))?.status === 'ready', 'PAYMENT_UNAVAILABLE', '收款码暂不可用');
      }
      const photos = [];
      for (const item of canonical.photos) {
        const photo = await tx.get('photos', item.photoId);
        check(photo && photo.ownerId === actor.id && photo.status === 'ready' && !photo.orderId, 'INVALID_PHOTO', '照片不可用、已用于其他订单或不属于本人');
        photo.orderId = orderId; await tx.set('photos', photo.id, photo);
        photos.push({ photoId: photo.id, name: photo.name, quantity: item.quantity, sequence: photos.length + 1 });
      }
      const order = { id: orderId, ownerId: actor.id, fingerprint, n: input.n, photos, address, price: snapshot,
        payment: { status: 'unpaid', mode: this.mode, transactionId: null, ...(paymentCode ? { codeId: paymentCode.codeId, codeVersion: paymentCode.version } : {}) }, fulfillment: 'unpaid', printed: false,
        refundRequest: null, refund: null, events: [], createdAt: this.clock(), completedAt: null };
      this.event(order, actor, 'created'); await tx.set('orders', orderId, order); return order;
    });
  }
  async orders(actor, offset = 0) { this.actor(actor); integer(offset, '订单分页位置', 0); return this.store.list('orders', actor.role === 'admin' ? {} : { ownerId: actor.id }, 50, offset); }
  async orderSummaries(actor, offset = 0) { this.actor(actor); integer(offset, '订单分页位置', 0); return this.store.orderSummaries(actor.role === 'admin' ? {} : { ownerId: actor.id }, offset); }
  async order(actor, orderId) { const order = await this.store.get('orders', orderId); this.owner(actor, order); return order; }
  async paymentIntent(actor, orderId) {
    const order = await this.order(actor, orderId);
    check(order.ownerId === actor.id, 'FORBIDDEN', '仅下单用户可付款');
    check(order.payment.status === 'unpaid', 'ALREADY_PAID', '订单已支付，请查看最新状态');
    check(this.mode !== 'disabled', 'PAYMENT_UNAVAILABLE', '支付接入尚未配置，此订单未收款');
    check(order.payment.mode === this.mode, 'PAYMENT_MISMATCH', '此订单属于其他支付环境，请在原环境处理');
    // 首次及重试支付前，照片必须仍然可用。
    for (const p of order.photos) await this.authorizedPhoto(actor, p.photoId);
    if (this.mode === 'manual') return this.manual.intent(actor, order);
    return { orderId, amount: order.price.total, mode: this.mode };
  }
  // trustedResult 只来自验签/可信查询适配器；客户端没有此操作。
  async settlePayment(trustedResult) {
    check(['mock', 'wechat'].includes(trustedResult.mode), 'PAYMENT_MISMATCH', '人工核款须使用独立操作');
    return this.store.atomic(async tx => {
      const order = await tx.get('orders', trustedResult.orderId);
      check(order, 'NOT_FOUND', '支付订单不存在');
      check(trustedResult.amount === order.price.total && trustedResult.currency === 'CNY' && trustedResult.transactionId,
        'PAYMENT_MISMATCH', '支付金额或交易标识不匹配');
      check(trustedResult.mode === order.payment.mode, 'PAYMENT_MISMATCH', '支付环境不匹配');
      if (order.payment.status === 'paid') {
        check(order.payment.transactionId === trustedResult.transactionId, 'PAYMENT_MISMATCH', '交易号冲突'); return order;
      }
      const receipt = await tx.get('receipts', digest(trustedResult.transactionId));
      check(!receipt || receipt.orderId === order.id, 'PAYMENT_MISMATCH', '交易已关联其他订单');
      order.payment = { ...order.payment, status: 'paid', transactionId: trustedResult.transactionId, paidAt: this.clock() };
      order.fulfillment = 'awaiting_review'; this.event(order, { id: 'payment-channel' }, 'paid');
      await tx.set('receipts', digest(trustedResult.transactionId), { orderId: order.id });
      await tx.set('orders', order.id, order); return order;
    });
  }
  async mockPayment(actor, orderId, result) {
    this.mock(actor); const intent = await this.paymentIntent(actor, orderId);
    check(['success', 'cancel', 'fail'].includes(result), 'INVALID_INPUT', '无效模拟结果');
    if (result !== 'success') return { simulated: true, result, order: await this.order(actor, orderId) };
    const order = await this.settlePayment({ orderId, amount: intent.amount, currency: 'CNY', mode: 'mock', transactionId: `mock_${orderId}` });
    return { simulated: true, result, order };
  }
  buildRefund(order, source, amount, reason) {
    check(!order.refund, 'REFUND_EXISTS', '已有退款处理事项，请跟进原记录');
    integer(amount, '退款金额（分）', 1); check(amount <= order.price.total, 'INVALID_REFUND', '退款金额不能超过实收金额');
    return { id: `r_${order.id}`, source, amount, reason, status: 'pending', mode: order.payment.mode, createdAt: this.clock() };
  }
  async decideOrder(actor, orderId, accept, reason) {
    this.admin(actor); check(typeof accept === 'boolean', 'INVALID_INPUT', '请选择接单或拒单');
    return this.store.atomic(async tx => {
      const order = await tx.get('orders', orderId); this.owner(actor, order);
      check(order.payment.status === 'paid' && order.fulfillment === 'awaiting_review', 'INVALID_STATE', '订单不在待审核状态');
      check(order.refundRequest?.status !== 'requested', 'REFUND_REVIEW_PENDING', '请先处理退款申请');
      if (accept) order.fulfillment = 'accepted';
      else {
        check(this.policy.merchantRejectFullRefund, 'POLICY_PENDING', '当前环境已关闭拒单退款处理，请联系商家');
        order.rejectionReason = cleanText(reason, '拒单原因');
        order.refund = this.buildRefund(order, 'merchant_rejection', order.price.total, order.rejectionReason);
        order.fulfillment = 'rejected'; // 与退款事项在同一事务内保存，禁止只有拒单没有资金处理。
      }
      this.event(order, actor, accept ? 'accepted' : 'rejected', reason || '');
      await tx.set('orders', order.id, order); return order;
    });
  }
  async progress(actor, orderId, next) {
    this.admin(actor);
    return this.store.atomic(async tx => {
      const order = await tx.get('orders', orderId); this.owner(actor, order);
      check(order.payment.status === 'paid' && !order.refund, 'INVALID_STATE', '订单不允许继续制作');
      check(next !== 'printing' || order.refundRequest?.status !== 'requested', 'REFUND_REVIEW_PENDING', '退款申请待审核，暂停新的打印操作');
      const allowed = { accepted: 'printing', printing: 'ready', ready: 'completed' };
      check(allowed[order.fulfillment] === next, 'INVALID_STATE', '请按接单、打印、待交付、完成的顺序操作');
      order.fulfillment = next;
      if (next === 'ready') order.printed = true;
      if (next === 'completed') order.completedAt = this.clock();
      this.event(order, actor, next); await tx.set('orders', order.id, order); return order;
    });
  }
  async requestRefund(actor, orderId, reason, kind = 'ordinary') {
    this.actor(actor); check(['ordinary', 'exception'].includes(kind), 'INVALID_INPUT', '退款类型无效');
    return this.store.atomic(async tx => {
      const order = await tx.get('orders', orderId); this.owner(actor, order);
      check(order.ownerId === actor.id && order.payment.status === 'paid', 'FORBIDDEN', '仅本人已支付订单可申请');
      check(!order.refund && order.refundRequest?.status !== 'requested', 'REFUND_EXISTS', '已有申请或退款事项，请查看原进度');
      // 未决阶段不自动拒赔，保留人工联系入口而不是推断政策。
      check(order.fulfillment !== 'printing' && kind !== 'exception', 'POLICY_PENDING', '打印中或特殊情况的处理规则尚未确定，请联系商家人工处理');
      check(order.printed || this.policy.pauseOnRefundRequest, 'POLICY_PENDING', '当前环境已关闭未打印退款申请，请联系商家');
      const message = cleanText(reason, '申请原因');
      order.refundRequest = { id: id(), kind, reason: message, status: 'requested', createdAt: this.clock() };
      this.event(order, actor, 'refund_requested', message); await tx.set('orders', order.id, order); return order;
    });
  }
  async reviewRefund(actor, orderId, approve, reason, amount) {
    this.admin(actor); check(typeof approve === 'boolean', 'INVALID_INPUT', '审核结果无效');
    return this.store.atomic(async tx => {
      const order = await tx.get('orders', orderId); this.owner(actor, order);
      check(order.refundRequest?.status === 'requested', 'INVALID_STATE', '没有待审核申请');
      const message = cleanText(reason, '审核原因');
      if (approve) {
        check(this.policy.userFullRefund, 'POLICY_PENDING', '当前环境已关闭获批申请退款处理，请联系商家');
        check(amount === order.price.total, 'INVALID_REFUND', '按当前启用规则，获批普通申请退回全额实付');
        check(!order.printed, 'ALREADY_PRINTED', '已完成打印，普通取消退款申请不予通过');
        check(['awaiting_review', 'accepted'].includes(order.fulfillment), 'POLICY_PENDING', '当前打印阶段需另行确定处理方式');
        order.refund = this.buildRefund(order, 'user_request', amount, message);
        order.fulfillment = 'cancelled';
      }
      order.refundRequest.status = approve ? 'approved' : 'denied'; order.refundRequest.reviewReason = message;
      this.event(order, actor, approve ? 'refund_approved' : 'refund_denied', message);
      await tx.set('orders', order.id, order); return order;
    });
  }
  async startRefund(actor, orderId) {
    this.admin(actor);
    return this.store.atomic(async tx => {
      const order = await tx.get('orders', orderId); this.owner(actor, order);
      check(order.refund, 'INVALID_STATE', '没有退款事项');
      check(this.mode !== 'disabled', 'PAYMENT_UNAVAILABLE', '退款渠道尚未接入，待处理事项已保留');
      check(order.refund.mode === this.mode, 'REFUND_MISMATCH', '此退款属于其他支付环境，请在原环境处理');
      if (order.refund.status !== 'success') { order.refund.status = 'processing'; this.event(order, actor, 'refund_processing'); }
      await tx.set('orders', order.id, order); return order;
    });
  }
  async settleRefund(result) {
    check(['mock', 'wechat'].includes(result.mode), 'REFUND_MISMATCH', '人工退款须使用独立操作');
    return this.store.atomic(async tx => {
      const order = await tx.get('orders', result.orderId);
      check(order?.refund && order.refund.id === result.refundId && order.refund.amount === result.amount && order.refund.mode === result.mode,
        'REFUND_MISMATCH', '退款结果与记录不匹配');
      check(['success', 'failed'].includes(result.status), 'INVALID_INPUT', '退款状态无效');
      if (order.refund.status === 'success') return order;
      order.refund.status = result.status; order.refund.resultAt = this.clock(); order.refund.failure = result.status === 'failed' ? '渠道退款失败，需要商家跟进' : '';
      this.event(order, { id: 'refund-channel' }, `refund_${result.status}`);
      await tx.set('orders', order.id, order); return order;
    });
  }
  async mockRefund(actor, orderId, status) {
    check(['success', 'failed'].includes(status), 'INVALID_INPUT', '退款状态无效');
    this.mock(actor); this.admin(actor); const order = await this.startRefund(actor, orderId);
    return this.settleRefund({ orderId, refundId: order.refund.id, amount: order.refund.amount, mode: 'mock', status });
  }
  async cleanupCandidates(actor) {
    this.admin(actor); const photos = await this.store.list('photos', {}, 100); const candidates = [];
    for (const photo of photos) {
      if (photo.status !== 'ready') continue;
      let since = photo.createdAt; let days = this.retention.draftDays;
      if (photo.orderId) {
        const order = await this.store.get('orders', photo.orderId);
        if (!order || order.fulfillment !== 'completed' || order.refundRequest?.status === 'requested' || (order.refund && order.refund.status !== 'success')) continue;
        since = order.completedAt; days = this.retention.completedDays;
      }
      if (Number.isInteger(days) && days > 0 && since + days * 86400000 <= this.clock()) candidates.push({ photoId: photo.id, fileId: photo.fileId });
    }
    return { enabled: Number.isInteger(this.retention.draftDays) || Number.isInteger(this.retention.completedDays), dryRun: true, scanned: photos.length, sampleLimit: 100, candidates };
  }
  async dispatch(actor, action, input = {}) {
    this.actor(actor);
    switch (action) {
      case 'finance.query': return new (require('./finance').Finance)(this).query(actor, input);
      case 'meta': return this.meta(actor);
      case 'payment.settings': return this.manual.settings(actor);
      case 'payment.settingsSave': return this.manual.save(actor, input);
      case 'payment.report': return this.manual.report(actor, input);
      case 'payment.manualConfirm': return this.manual.confirm(actor, input);
      case 'refund.manualConfirm': return this.manual.confirm(actor, input, true);
      case 'price.save': return this.savePrice(actor, input);
      case 'contact.save': return this.saveContact(actor, input);
      case 'quote': return quote(input.n, await this.store.get('settings', 'price'));
      case 'photo.prepare': return this.preparePhoto(actor, input.name);
      case 'order.create': return this.createOrder(actor, input);
      case 'orders': return this.orders(actor, input.offset);
      case 'orders.summary': return this.orderSummaries(actor, input.offset);
      case 'order.view': return { order: await this.order(actor, input.orderId), meta: { mode: this.mode, user: { role: actor.role } } };
      case 'order': return this.order(actor, input.orderId);
      case 'order.decide': return this.decideOrder(actor, input.orderId, input.accept, input.reason);
      case 'order.progress': return this.progress(actor, input.orderId, input.next);
      case 'payment.intent': return this.paymentIntent(actor, input.orderId);
      case 'payment.mock': return this.mockPayment(actor, input.orderId, input.result);
      case 'refund.request': return this.requestRefund(actor, input.orderId, input.reason, input.kind);
      case 'refund.review': return this.reviewRefund(actor, input.orderId, input.approve, input.reason, input.amount);
      case 'refund.mock': return this.mockRefund(actor, input.orderId, input.status);
      case 'cleanup.preview': return this.cleanupCandidates(actor);
      default: check(false, 'UNKNOWN_ACTION', '操作不存在');
    }
  }
}
module.exports = { ShopService, digest, id };
