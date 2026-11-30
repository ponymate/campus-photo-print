'use strict';
// 有限开发实验：仅生成固定字节，不访问真实照片；不作为业务下载接口。
const crypto = require('node:crypto');
const SIZE = 8554487, MAX_SEGMENT = 1024 * 1024;
function createProbe({ accounts, identity, secret, clock = Date.now }) {
  const signature = text => crypto.createHmac('sha256', secret).update(text).digest('hex');
  const denied = () => Object.assign(new Error('验证未通过'), { code: 'PROBE_DENIED' });
  const verify = async key => {
    const session = await accounts.store.get('sessions', key);
    if (!session || session.revokedAt || session.appId !== accounts.appId || session.scope !== 'merchant' || !accounts.admins.has(session.ownerId)) throw denied();
  };
  return async event => {
    if (!event.httpMethod) {
      if (event.action !== 'prepare') throw denied();
      const { key } = await accounts.readSession(identity(), event.authToken, 'merchant');
      const payload = Buffer.from(JSON.stringify({ key, expires: clock() + 90000 })).toString('base64url');
      return { ticket: payload + '.' + signature(payload), size: SIZE, maxSegment: MAX_SEGMENT };
    }
    const headers = { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    try {
      if (event.httpMethod !== 'GET') throw denied();
      const input = Object.fromEntries(Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
      const match = /^Bearer ([A-Za-z0-9_-]{1,300})\.([a-f0-9]{64})$/.exec(input.authorization || '');
      if (!match || !crypto.timingSafeEqual(Buffer.from(match[2], 'hex'), Buffer.from(signature(match[1]), 'hex'))) throw denied();
      const data = JSON.parse(Buffer.from(match[1], 'base64url').toString());
      if (!/^[a-f0-9]{64}$/.test(data.key) || !Number.isSafeInteger(data.expires) || data.expires <= clock() || data.expires > clock() + 90000) throw denied();
      await verify(data.key);
      const range = /^bytes=(\d{1,10})-(\d{1,10})$/.exec(input.range || '');
      const start = range && Number(range[1]), end = range && Number(range[2]);
      if (!range || start > end || end >= SIZE || end - start + 1 > MAX_SEGMENT) return { statusCode: 416, headers, body: '' };
      const bytes = Buffer.alloc(end - start + 1);
      for (let i = 0; i < bytes.length; i++) bytes[i] = (start + i) % 251;
      await verify(data.key); if (data.expires <= clock()) throw denied();
      return { statusCode: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${SIZE}`,
        'X-Content-SHA256': crypto.createHash('sha256').update(bytes).digest('hex') }, isBase64Encoded: true, body: bytes.toString('base64') };
    } catch (_) { return { statusCode: 403, headers, body: '' }; }
  };
}
exports.createProbe = createProbe;
exports.main = async event => {
  const cloud = require('wx-server-sdk');
  const { Accounts } = require('./lib/accounts');
  const { CloudStore } = require('./lib/store');
  cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
  const secret = process.env.PROBE_SECRET;
  if (!/^[a-f0-9]{64}$/.test(secret || '')) return { statusCode: 503, body: '' };
  const accounts = new Accounts(new CloudStore(cloud.database()), { appId: process.env.ACCOUNT_APPID, admins: (process.env.ADMIN_OPENIDS || '').split(',').filter(Boolean) });
  return createProbe({ accounts, secret, identity: () => { const c = cloud.getWXContext(); return { id: c.OPENID, appId: c.APPID }; } })(event);
};
