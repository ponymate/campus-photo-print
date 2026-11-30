'use strict';
const test = require('node:test'); const assert = require('node:assert/strict'); const crypto = require('node:crypto');
const { WechatPay } = require('../cloudfunctions/shop/lib/wechat-pay');
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const config = { enabled: true, appId: 'test-app', merchantId: 'test-merchant', serial: 'test-serial', privateKey,
  platformKeys: { platform: publicKey }, apiV3Key: '12345678901234567890123456789012', notifyUrl: 'https://invalid.example/test' };
function envelope(result, type = 'TRANSACTION.SUCCESS') {
  const nonce = 'abcdefghijkl'; const aad = 'transaction';
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(config.apiV3Key), Buffer.from(nonce)); cipher.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(result)), cipher.final(), cipher.getAuthTag()]).toString('base64');
  const raw = JSON.stringify({ event_type: type, resource: { algorithm: 'AEAD_AES_256_GCM', nonce, associated_data: aad, ciphertext } });
  const headers = { 'wechatpay-timestamp': String(Math.floor(Date.now() / 1000)), 'wechatpay-nonce': 'notice-nonce', 'wechatpay-serial': 'platform' };
  headers['wechatpay-signature'] = crypto.sign('RSA-SHA256', Buffer.from(`${headers['wechatpay-timestamp']}\nnotice-nonce\n${raw}\n`), privateKey).toString('base64');
  return { raw, headers };
}
const payment = { mchid: 'test-merchant', appid: 'test-app', trade_state: 'SUCCESS', out_trade_no: 'order', transaction_id: 'tx', amount: { total: 1100, currency: 'CNY' } };
test('APIv3: 验签+AES解密有效通知；伪造、改包、未知公钥、过期通知失败', () => {
  const pay = new WechatPay(config); const { raw, headers } = envelope(payment);
  assert.equal(pay.notification(headers, raw).transactionId, 'tx');
  assert.equal(pay.notification(Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toUpperCase(), v])), raw).transactionId, 'tx');
  for (const [h, body] of [[headers, raw + ' '], [{ ...headers, 'wechatpay-signature': 'fake' }, raw], [{ ...headers, 'wechatpay-serial': 'other' }, raw], [{ ...headers, 'wechatpay-timestamp': '1' }, raw]]) assert.throws(() => pay.notification(h, body));
});
test('APIv3: 已签名但appid/mchid不匹配也不认付款', () => {
  const pay = new WechatPay(config);
  for (const wrong of [{ ...payment, appid: 'someone-else' }, { ...payment, mchid: 'someone-else' }]) { const { raw, headers } = envelope(wrong); assert.throws(() => pay.notification(headers, raw)); }
});
test('APIv3: 退款结果单独解析，受理不等于资金成功', () => {
  const pay = new WechatPay(config); const r = { mchid: 'test-merchant', out_trade_no: 'order', out_refund_no: 'refund', amount: { refund: 1100, currency: 'CNY' } };
  for (const [event, status] of [['REFUND.SUCCESS', 'success'], ['REFUND.ABNORMAL', 'failed'], ['REFUND.CLOSED', 'failed']]) {
    const { raw, headers } = envelope(r, event); assert.equal(pay.notification(headers, raw).status, status);
  }
});
test('未配置真实支付时不发生网络调用；请求签名可被公钥验证', async () => {
  let calls = 0; const disabled = new WechatPay({}, () => { calls++; });
  await assert.rejects(disabled.createPayment({ id: 'o', price: { total: 10 } }, 'openid')); assert.equal(calls, 0);
  const pay = new WechatPay(config); const auth = pay.authorization('POST', '/v3/test', '{}', '123', 'nonce');
  const signature = auth.match(/signature="([^"]+)"/)[1];
  assert.equal(crypto.verify('RSA-SHA256', Buffer.from('POST\n/v3/test\n123\nnonce\n{}\n'), publicKey, Buffer.from(signature, 'base64')), true);
});
