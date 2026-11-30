'use strict';
const { PhotoTransfer } = require('./transfer');
const { requireThat: check } = require('./domain');
const { codeKey } = require('./manual-payments');
// 复用私有传输算法；通过独立键空间保存，不建立照片/头像记录。
const key = (collection, id) => collection === 'paymentCodes' ? codeKey(id) : `payment-part-${id}`;
function namespaced(store) {
  return { get: (c, id) => store.get('settings', key(c, id)),
    atomic: fn => store.atomic(tx => fn({ get: (c, id) => tx.get('settings', key(c, id)), set: (c, id, v) => tx.set('settings', key(c, id), v) })) };
}
class PaymentCodeTransfer extends PhotoTransfer {
  constructor(context, io) {
    super(context, io); this.businessStore = context.store; this.store = namespaced(context.store);
    this.collection = 'paymentCodes'; this.partsCollection = 'paymentCodeParts'; this.storageRoot = 'payment-code-parts';
  }
  result(p) { const { photoId, ...rest } = super.result(p); return { paymentCodeId: photoId, ...rest }; }
  async photo(id, ready = false) {
    if (this.actor.role !== 'admin') {
      check(ready && typeof id === 'string' && /^[a-f0-9]{24}$/.test(id), 'FORBIDDEN', '无权访问收款码');
      const order = await this.service.order(this.actor, this.orderId);
      check(order.ownerId === this.actor.id && order.payment.mode === 'manual' && order.payment.codeId === id && order.payment.status === 'unpaid', 'FORBIDDEN', '无权访问此收款码');
      await this.service.manual.intent(this.actor, order);
      const p = await this.store.get(this.collection, id);
      check(p?.status === 'ready', 'PHOTO_UNAVAILABLE', '收款码暂不可用，请联系店铺'); return p;
    }
    if (ready) {
      const p = await this.store.get(this.collection, id);
      const config = await this.businessStore.get('settings', 'manual-payment');
      if (p?.status === 'ready' && config?.codeId === id) return p;
    }
    return super.photo(id, ready);
  }
  invoke(action, input) {
    check(this.actor.role === 'admin' || ['paymentCode.info', 'paymentCode.read'].includes(action), 'FORBIDDEN', '仅店铺可上传收款码');
    this.orderId = input.orderId;
    return super.invoke(action.replace(/^paymentCode\./, 'photo.'), { ...input, photoId: input.paymentCodeId });
  }
}
module.exports = { PaymentCodeTransfer };
