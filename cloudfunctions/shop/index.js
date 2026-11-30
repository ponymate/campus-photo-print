'use strict';
const cloud = require('wx-server-sdk');
const { CloudStore } = require('./lib/store');
const { ShopService } = require('./lib/service');
const { Access } = require('./lib/access');
const { PhotoTransfer } = require('./lib/transfer');
const { AvatarTransfer } = require('./lib/avatars');
const { PaymentCodeTransfer } = require('./lib/payment-codes');
const { Performance } = require('./lib/performance');
const { ImmutableCache, transferIO } = require('./lib/immutable-cache');
const { issueGrant } = require('./lib/direct-grant');
const { BinaryDownload } = require('./lib/binary-download');
const { requireThat: check, BusinessError } = require('./lib/domain');
const { WechatPay } = require('./lib/wechat-pay');
const { policyFromEnv } = require('./lib/policy');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const immutableCache = new ImmutableCache();

function createRuntime(performance) {
  const production = process.env.APP_ENV === 'production';
  const mode = process.env.PAYMENT_MODE || 'disabled';
  check(!(production && mode === 'mock'), 'UNSAFE_CONFIG', '生产环境禁止模拟支付');
  check(['disabled', 'mock', 'wechat', 'manual'].includes(mode), 'INVALID_CONFIG', '支付模式无效');
  const admins = (process.env.ADMIN_OPENIDS || '').split(',').filter(Boolean);
  const policy = policyFromEnv(process.env);
  const store = new CloudStore(cloud.database(), performance);
  const options = { appId: process.env.ACCOUNT_APPID || 'wx0000000000000000', admins, mode, mockUsers: (process.env.DEV_OPENIDS || '').split(','), policy };
  const service = new ShopService(store, options);
  const access = new Access(store, options);
  const pay = new WechatPay({ enabled: mode === 'wechat', appId: process.env.WX_APPID, merchantId: process.env.WX_MCHID,
    serial: process.env.WX_SERIAL, privateKey: process.env.WX_PRIVATE_KEY, apiV3Key: process.env.WX_API_V3_KEY,
    platformKeys: JSON.parse(process.env.WX_PLATFORM_KEYS || '{}'), notifyUrl: process.env.WX_NOTIFY_URL });
  return { service, access, pay };
}
exports.main = async event => {
  const performance = new Performance(process.env.APP_ENV === 'development' && event.performance === true
    && /^(merchant\.)?(photo|avatar)\.(directPrepare|directConfirm|prepare|chunk|confirm|info|read)$/.test(event.action));
  try {
    const { service, access, pay } = createRuntime(performance);
    const binary = new BinaryDownload(access, transferIO(cloud, immutableCache, performance), {
      secret: process.env.DOWNLOAD_TICKET_SECRET, url: process.env.DOWNLOAD_PROXY_URL });
    // HTTP读取只接受独立签名票据；不使用HTTP请求或复用实例里的微信身份。
    if (event.httpMethod === 'GET') return binary.http(event);
    // HTTP 通知入口不依赖客户端身份，只信验签和解密后的渠道数据。
    if (event.httpMethod) {
      check(event.httpMethod === 'POST', 'INVALID_INPUT', '仅接受POST');
      const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString() : event.body;
      const result = pay.notification(event.headers || {}, raw);
      if (result.type === 'payment') await service.settlePayment(result); else await service.settleRefund(result);
      return { statusCode: 200, body: JSON.stringify({ code: 'SUCCESS' }) };
    }
    const wxContext = cloud.getWXContext();
    const identity = { id: wxContext.OPENID, appId: wxContext.APPID };
    const result = await access.invoke(identity, event, async (context) => {
    const { actor, service, action, input, verify } = context;
    let data;
    if (action.endsWith('.downloadPrepare')) {
      data = await binary.prepare(context, event.authToken);
    } else if (action.startsWith('photo.') || action.startsWith('avatar.') || action.startsWith('paymentCode.')) {
      const Transfer = action.startsWith('paymentCode.') ? PaymentCodeTransfer : action.startsWith('avatar.') ? AvatarTransfer : PhotoTransfer;
      data = await new Transfer(context, { ...transferIO(cloud, immutableCache, performance),
        grant: (path, size) => performance.measure('storageGrant', () => issueGrant(path, size)) }).invoke(action, input);
    } else if (action === 'payment.intent' && service.mode === 'wechat') {
      await service.paymentIntent(actor, input.orderId); const order = await service.order(actor, input.orderId);
      data = { mode: 'wechat', parameters: await pay.createPayment(order, actor.id) };
    } else if (action === 'payment.query' && service.mode === 'wechat') {
      const order = await service.order(actor, input.orderId); const result = await pay.queryPayment(order.id);
      check(result.appid === process.env.WX_APPID && result.mchid === process.env.WX_MCHID && result.out_trade_no === order.id, 'PAYMENT_MISMATCH', '查询主体不匹配');
      data = result.trade_state === 'SUCCESS' ? await service.settlePayment({ orderId: order.id, amount: result.amount.total,
        currency: result.amount.currency, transactionId: result.transaction_id, mode: 'wechat' }) : order;
    } else if (action === 'refund.execute' && service.mode === 'wechat') {
      const order = await service.startRefund(actor, input.orderId); data = order;
      if (order.refund.status !== 'success') await pay.refund(order); // 接口受理不代表成功，等可信通知或查询。
    } else if (action === 'refund.query' && service.mode === 'wechat') {
      service.admin(actor); const order = await service.order(actor, input.orderId);
      check(order.refund, 'INVALID_STATE', '没有退款事项');
      const result = await pay.queryRefund(order.refund.id);
      check(result.out_trade_no === order.id && result.out_refund_no === order.refund.id && result.amount.currency === 'CNY', 'REFUND_MISMATCH', '退款查询不匹配');
      data = ['SUCCESS', 'ABNORMAL', 'CLOSED'].includes(result.status) ? await service.settleRefund({ orderId: order.id,
        refundId: result.out_refund_no, amount: result.amount.refund, mode: 'wechat', status: result.status === 'SUCCESS' ? 'success' : 'failed' }) : order;
    } else data = await service.dispatch(actor, action, input);
    // 传输响应由Access在返回前统一核验，避免无I/O间隔的重复查询。
    if (!action.startsWith('photo.') && !action.startsWith('avatar.')) await verify(); return data;
    });
    return { ok: true, data: result, ...(performance.enabled ? { performance: performance.result() } : {}) };
  } catch (error) {
    if (event.httpMethod) return { statusCode: 400, body: JSON.stringify({ code: 'FAIL', message: '通知未通过验证或尚未处理' }) };
    const source = error.code ?? error.errCode;
    const sourceCode = typeof source === 'number' ? source : typeof source === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(source) ? source : 'UNCLASSIFIED';
    const raw = String(error.errMsg || error.message || '');
    const reason = /database transaction conflict/i.test(raw) ? 'TRANSACTION_CONFLICT'
      : /quota|frequency|rate.?limit|too many|throttl/i.test(raw) ? 'RATE_LIMIT'
      : /secret.*expir|credential.*expir/i.test(raw) ? 'TEMP_CREDENTIAL_EXPIRED'
      : /timeout|socket|ECONN|network/i.test(raw) ? 'NETWORK' : 'UNCLASSIFIED';
    const phase = /uploadFile/i.test(raw) ? 'storage.upload' : /downloadFile/i.test(raw) ? 'storage.download'
      : /transaction|database/i.test(raw) ? 'database' : 'unknown';
    const diagnostic = { action: /^[a-z.]{1,40}$/.test(event.action) ? event.action : 'unknown', sourceCode, reason, phase };
    if (!(error instanceof BusinessError)) console.warn('shop.operation.failed', diagnostic);
    return { ok: false, ...(performance.enabled ? { performance: performance.result() } : {}), error: error instanceof BusinessError ? { code: error.code, message: error.message, details: error.details }
      : { code: 'SERVICE_ERROR', message: '服务暂不可用，请稍后重试',
        ...(process.env.APP_ENV === 'development' ? { details: diagnostic } : {}) } };
  }
};
