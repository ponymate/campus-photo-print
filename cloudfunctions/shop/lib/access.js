'use strict';
const { Accounts } = require('./accounts');
const { ShopService } = require('./service');
const { requireThat: check, quote } = require('./domain');

const customer = new Set(['orders.summary', 'order.view', 'orders', 'order', 'order.create', 'photo.prepare', 'photo.chunk', 'photo.confirm', 'photo.info', 'photo.read', 'photo.preview',
  'photo.downloadPrepare', 'avatar.downloadPrepare',
  'photo.directPrepare', 'photo.directConfirm', 'avatar.directPrepare', 'avatar.directConfirm',
  'avatar.prepare', 'avatar.chunk', 'avatar.confirm', 'avatar.info', 'avatar.read',
  'paymentCode.info', 'paymentCode.read', 'payment.report', 'payment.intent', 'payment.query', 'payment.mock', 'refund.request']);
const merchant = new Set(['merchant.orders.summary', 'merchant.order.view', 'merchant.orders', 'merchant.order', 'merchant.photo.info', 'merchant.photo.read', 'merchant.photo.preview', 'price.save', 'order.decide',
  'finance.query', 'contact.save', 'payment.settings', 'payment.settingsSave', 'payment.manualConfirm', 'refund.manualConfirm',
  'paymentCode.prepare', 'paymentCode.chunk', 'paymentCode.confirm', 'paymentCode.directPrepare', 'paymentCode.directConfirm',
  'merchant.paymentCode.info', 'merchant.paymentCode.read',
  'merchant.photo.downloadPrepare',
  'order.progress', 'refund.review', 'refund.execute', 'refund.query', 'refund.mock', 'cleanup.preview']);

// 只对外返回业务展示字段，OPENID和内部归属/提交指纹不暴露到页面。
function publicResult(value) {
  if (Array.isArray(value)) return value.map(publicResult);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !['ownerId', 'fingerprint', '_openid', '_id', 'fileId', 'stagingFileId', 'actor', 'verifiedBy', 'cloudPath', 'stagingPath'].includes(key))
    .map(([key, item]) => [key, publicResult(item)]));
}
class Access {
  constructor(store, options = {}) {
    this.store = store; this.options = options; this.accounts = new Accounts(store, options);
  }
  async publicMeta() {
    const service = new ShopService(this.store, this.options);
    const [price, contact] = await Promise.all([this.store.get('settings', 'price'), service.contact()]);
    return { price, contact, mode: this.options.mode || 'disabled', policy: service.policy };
  }
  async invoke(identity, event, extension) {
    const { action, input = {}, authToken } = event;
    if (action === 'public.meta') return this.publicMeta();
    if (action === 'quote') return quote(input.n, await this.store.get('settings', 'price'));
    if (action === 'auth.status' || action === 'session') return this.accounts.status(identity, authToken);
    if (action === 'auth.login') return this.accounts.login(identity, 'customer', authToken);
    if (action === 'auth.merchantLogin') return this.accounts.login(identity, 'merchant', authToken);
    if (action === 'auth.logout') return this.accounts.logout(identity, authToken);
    if (action === 'profile.get') return this.accounts.getProfile(identity, authToken);
    if (action === 'profile.update') return this.accounts.updateProfile(identity, authToken, input);
    check(customer.has(action) || merchant.has(action) || action === 'meta', 'UNKNOWN_ACTION', '操作不存在');
    const transfer = /^(merchant\.)?(photo|avatar)\./.test(action);
    // 只读白名单仍由入口/返回各一次新查询包围；不跨请求缓存授权，不改变写事务栅栏。
    const batchReads = ['meta', 'orders.summary', 'merchant.orders.summary', 'order.view', 'merchant.order.view', 'finance.query'].includes(action);
    const ctx = await this.accounts.context(identity, authToken, customer.has(action) ? 'customer' : merchant.has(action) ? 'merchant' : undefined,
      { requestReads: transfer, batchReads });
    const service = new ShopService(ctx.store, this.options);
    if (action === 'meta') {
      const meta = await service.meta(ctx.actor); await ctx.verify();
      return { ...meta, user: { role: ctx.actor.role } };
    }
    const mapped = action.replace(/^merchant\./, '');
    const result = extension ? await extension({ ...ctx, service, action: mapped, input }) : await service.dispatch(ctx.actor, mapped, input);
    await ctx.verify(); return publicResult(result);
  }
}
module.exports = { Access, publicResult };
