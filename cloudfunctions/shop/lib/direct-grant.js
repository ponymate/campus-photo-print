'use strict';
const crypto = require('node:crypto');
const { requireThat: check } = require('./domain');
const TTL_SECONDS = 120;
// COS POST policy uses its own signature; it cannot authorize GET/DELETE/PUT.
// Only the signature/public key id/session token leave the server, never the signing key.
function postGrant({ metadata, cloudPath, size, credentials, now = Date.now() }) {
  const url = new URL(metadata.url);
  check(url.protocol === 'https:' && /^[a-z0-9-]+\.cos\.ap-[a-z]+-?\d*\.myqcloud\.com$/.test(url.hostname), 'DIRECT_UNAVAILABLE', '当前存储上传地址暂不可用');
  check(/^direct-staging\/(photos|avatars|paymentCodes)\/[a-f0-9]{24}\/[a-f0-9]{32}$/.test(cloudPath), 'DIRECT_UNAVAILABLE', '上传目标无效');
  check(Number.isSafeInteger(size) && size > 0, 'INVALID_INPUT', '无法确认原图字节数');
  const { secretId, secretKey, sessionToken } = credentials;
  check(secretId && secretKey && sessionToken && metadata.cosFileId && metadata.fileId?.endsWith('/' + cloudPath), 'DIRECT_UNAVAILABLE', '当前环境尚不支持受限直传');
  const start = Math.floor(now / 1000), end = start + TTL_SECONDS, keyTime = `${start};${end}`;
  const fields = { key: cloudPath, acl: 'private', 'x-cos-grant-read': '', 'x-cos-grant-read-acp': '', 'x-cos-grant-write-acp': '', 'x-cos-grant-full-control': '',
    'Content-Type': 'application/octet-stream', success_action_status: '204',
    'x-cos-meta-fileid': metadata.cosFileId, 'x-cos-security-token': sessionToken,
    'q-sign-algorithm': 'sha1', 'q-ak': secretId, 'q-sign-time': keyTime };
  const policy = JSON.stringify({ expiration: new Date(end * 1000).toISOString(), conditions: [
    { bucket: url.hostname.split('.')[0] }, ...Object.entries(fields).map(([key, value]) => ({ [key]: value })), ['content-length-range', size, size]
  ] });
  const signKey = crypto.createHmac('sha1', secretKey).update(keyTime).digest('hex');
  const signature = crypto.createHmac('sha1', signKey).update(crypto.createHash('sha1').update(policy).digest('hex')).digest('hex');
  return { url: url.origin + '/', expiresAt: end * 1000, formData: { ...fields, policy: Buffer.from(policy).toString('base64'),
    'q-key-time': keyTime, 'q-signature': signature } };
}
async function issueGrant(cloudPath, size) {
  const sdk = require('@cloudbase/node-sdk'); const app = sdk.init({ env: sdk.SYMBOL_CURRENT_ENV });
  const result = await app.getUploadMetadata({ cloudPath });
  check(!result.code && result.data, 'DIRECT_UNAVAILABLE', '暂时无法取得上传授权，请重试');
  const c = sdk.getCloudbaseContext();
  const grant = postGrant({ metadata: result.data, cloudPath, size,
    credentials: { secretId: c.TENCENTCLOUD_SECRETID, secretKey: c.TENCENTCLOUD_SECRETKEY, sessionToken: c.TENCENTCLOUD_SESSIONTOKEN } });
  return { fileId: result.data.fileId, grant };
}
module.exports = { postGrant, issueGrant, TTL_SECONDS };
