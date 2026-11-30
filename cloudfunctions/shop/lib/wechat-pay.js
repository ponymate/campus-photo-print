'use strict';
const crypto = require('node:crypto');
const { requireThat: check } = require('./domain');

// 按官方 APIv3 协议准备的适配器。未提供真实凭证、不联调就不能宣称接通。
class WechatPay {
  constructor(config, transport = fetch) { this.config = config; this.transport = transport; }
  assertConfigured() {
    const c = this.config;
    check(c.enabled === true && c.appId && c.merchantId && c.serial && c.privateKey && c.apiV3Key && c.platformKeys && c.notifyUrl,
      'PAYMENT_UNAVAILABLE', '真实微信支付尚未配置');
  }
  signature(text) { return crypto.sign('RSA-SHA256', Buffer.from(text), this.config.privateKey).toString('base64'); }
  authorization(method, path, body, timestamp, nonce) {
    const signature = this.signature(`${method}\n${path}\n${timestamp}\n${nonce}\n${body}\n`);
    return `WECHATPAY2-SHA256-RSA2048 mchid="${this.config.merchantId}",nonce_str="${nonce}",timestamp="${timestamp}",serial_no="${this.config.serial}",signature="${signature}"`;
  }
  verify(headers, rawBody, now = Date.now()) {
    const normalized = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
    const get = key => normalized[key];
    const timestamp = get('wechatpay-timestamp'); const nonce = get('wechatpay-nonce');
    const signature = get('wechatpay-signature'); const serial = get('wechatpay-serial');
    check(/^\d+$/.test(String(timestamp)) && Math.abs(now / 1000 - Number(timestamp)) <= 300, 'UNTRUSTED_PAYMENT', '通知时间无效');
    const key = this.config.platformKeys?.[serial];
    check(key && typeof nonce === 'string' && typeof signature === 'string', 'UNTRUSTED_PAYMENT', '缺少可信签名');
    check(crypto.verify('RSA-SHA256', Buffer.from(`${timestamp}\n${nonce}\n${rawBody}\n`), key, Buffer.from(signature, 'base64')),
      'UNTRUSTED_PAYMENT', '通知验签失败');
  }
  notification(headers, rawBody) {
    this.assertConfigured(); this.verify(headers, rawBody);
    const event = JSON.parse(rawBody); const resource = event.resource;
    check(resource?.algorithm === 'AEAD_AES_256_GCM', 'UNTRUSTED_PAYMENT', '通知加密算法不支持');
    const data = Buffer.from(resource.ciphertext, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(this.config.apiV3Key), Buffer.from(resource.nonce));
    decipher.setAuthTag(data.subarray(-16)); decipher.setAAD(Buffer.from(resource.associated_data || ''));
    const result = JSON.parse(Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]).toString());
    check(result.mchid === this.config.merchantId, 'PAYMENT_MISMATCH', '商户号不匹配');
    if (event.event_type === 'TRANSACTION.SUCCESS') {
      check(result.appid === this.config.appId && result.trade_state === 'SUCCESS', 'PAYMENT_MISMATCH', '支付主体或状态不匹配');
      return { type: 'payment', orderId: result.out_trade_no, amount: result.amount.total, currency: result.amount.currency,
        transactionId: result.transaction_id, mode: 'wechat' };
    }
    check(['REFUND.SUCCESS', 'REFUND.ABNORMAL', 'REFUND.CLOSED'].includes(event.event_type), 'UNSUPPORTED_EVENT', '不支持的资金通知');
    check(result.amount.currency === 'CNY', 'REFUND_MISMATCH', '退款币种不匹配');
    return { type: 'refund', orderId: result.out_trade_no, refundId: result.out_refund_no, amount: result.amount.refund,
      mode: 'wechat', status: event.event_type === 'REFUND.SUCCESS' ? 'success' : 'failed' };
  }
  async request(method, path, payload) {
    this.assertConfigured(); const body = payload ? JSON.stringify(payload) : '';
    const response = await this.transport(`https://api.mch.weixin.qq.com${path}`, { method,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json',
        Authorization: this.authorization(method, path, body, Math.floor(Date.now() / 1000), crypto.randomBytes(16).toString('hex')) },
      ...(body ? { body } : {}), signal: AbortSignal.timeout(15000) });
    const raw = await response.text(); this.verify(Object.fromEntries(response.headers), raw);
    check(response.ok, 'PAYMENT_CHANNEL_ERROR', '微信支付暂未受理，请查询订单后重试'); return JSON.parse(raw);
  }
  async createPayment(order, openid) {
    const data = await this.request('POST', '/v3/pay/transactions/jsapi', { appid: this.config.appId, mchid: this.config.merchantId,
      description: '校园照片打印', out_trade_no: order.id, notify_url: this.config.notifyUrl,
      amount: { total: order.price.total, currency: 'CNY' }, payer: { openid } });
    const timeStamp = String(Math.floor(Date.now() / 1000)); const nonceStr = crypto.randomBytes(16).toString('hex'); const pkg = `prepay_id=${data.prepay_id}`;
    return { timeStamp, nonceStr, package: pkg, signType: 'RSA', paySign: this.signature(`${this.config.appId}\n${timeStamp}\n${nonceStr}\n${pkg}\n`) };
  }
  queryPayment(orderId) { return this.request('GET', `/v3/pay/transactions/out-trade-no/${encodeURIComponent(orderId)}?mchid=${encodeURIComponent(this.config.merchantId)}`); }
  refund(order) {
    return this.request('POST', '/v3/refund/domestic/refunds', { out_trade_no: order.id, out_refund_no: order.refund.id,
      reason: order.refund.reason, notify_url: this.config.notifyUrl, amount: { refund: order.refund.amount, total: order.price.total, currency: 'CNY' } });
  }
  queryRefund(refundId) { return this.request('GET', `/v3/refund/domestic/refunds/${encodeURIComponent(refundId)}`); }
}
module.exports = { WechatPay };
