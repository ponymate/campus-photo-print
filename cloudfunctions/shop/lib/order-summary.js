'use strict';
function summary(o) {
  const select = (source, keys) => Object.fromEntries(keys.filter(k => source[k] !== undefined).map(k => [k, source[k]]));
  return { id: o.id, n: o.n, createdAt: o.createdAt, fulfillment: o.fulfillment, photoCount: o.photos?.length || 0,
    price: select(o.price, ['total', 'subtotal', 'discount', 'deliveryFee']),
    address: select(o.address, ['recipient', 'detail']), payment: select(o.payment, ['mode', 'status', 'verification']),
    ...(o.refund ? { refund: select(o.refund, ['mode', 'status']) } : {}),
    ...(o.refundRequest ? { refundRequest: select(o.refundRequest, ['status']) } : {}) };
}
module.exports = { summary };
