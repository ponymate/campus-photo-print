const { labels } = require('./domain');
const { money } = require('./api');
const { timeText } = require('./finance-view');
function orderView(order) {
  return { ...order, shortId: order.id.slice(-8).toUpperCase(), totalText: money(order.price.total),
    photoCount: order.photoCount ?? order.photos?.length ?? 0,
    receivedText: money(order.payment.amount || 0), receivedTime: order.payment.verifiedAt ? timeText(order.payment.verifiedAt) : '',
    returnedText: money(order.refund?.amount || 0), returnedTime: order.refund?.verifiedAt ? timeText(order.refund.verifiedAt) : '',
    subtotalText: money(order.price.subtotal), discountText: money(order.price.discount), deliveryText: money(order.price.deliveryFee),
    fulfillmentText: labels[order.fulfillment] || order.fulfillment, paymentText: order.payment.mode === 'manual' ? (order.payment.status === 'paid' ? '店铺已核实到账' : order.payment.verification === 'requested' ? '待核实到账' : '待付款') : labels[order.payment.status] || order.payment.status,
    refundText: order.refund ? (order.refund.mode === 'manual' ? (order.refund.status === 'success' ? '店铺已记录退款完成' : '待店铺办理退款') : labels[order.refund.status] || order.refund.status) : '',
    requestText: order.refundRequest ? labels[order.refundRequest.status] : '',
    createdText: new Date(order.createdAt).toLocaleString(), simulation: order.payment.mode === 'mock' };
}
module.exports = { orderView };
