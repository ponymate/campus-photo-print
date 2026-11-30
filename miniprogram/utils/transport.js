const config = require('../config');
const { MAX_JSON_BYTES, jsonBytes } = require('./transfer-protocol');
const { failure, cloudFailure } = require('./transfer-errors');
async function request(action, input = {}, authToken) {
  if (config.mode === 'unconfigured') return Promise.reject(new Error('请先配置开发环境'));
  const data = { action, input }; if (authToken) data.authToken = authToken;
  const payload = { name: 'shop', data, config: { env: config.cloudEnv } }; const requestBytes = jsonBytes(payload);
  if (requestBytes > MAX_JSON_BYTES) throw failure('TRANSFER_LIMIT', action, { requestBytes });
  let result;
  try { result = await (config.mode === 'cloud'
    ? wx.cloud.callFunction(payload).then(r => r.result)
    : new Promise((resolve, reject) => wx.request({ url: `${config.localBaseUrl}/api`, method: 'POST', data,
      header: { 'x-dev-user': config.developmentUser }, success: r => resolve(r.data), fail: reject })));
  } catch (error) { throw cloudFailure(error, action, requestBytes); }
  if (/^(merchant\.)?(photo|avatar|paymentCode)\.read$/.test(action) && jsonBytes(result) > MAX_JSON_BYTES) throw failure('TRANSFER_LIMIT', action);
    if (!result?.ok) { const e = new Error(result?.error?.message || '服务暂不可用'); e.code = result?.error?.code; e.details = result?.error?.details; throw e; }
  return result.data;
}
module.exports = { request };
