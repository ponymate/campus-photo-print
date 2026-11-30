'use strict';
// 只绑定回环地址的开发替身，不是部署方案、不访问任何云资源。
const http = require('node:http');
const { MemoryStore } = require('../cloudfunctions/shop/lib/store');
const { ShopService } = require('../cloudfunctions/shop/lib/service');
const { Access } = require('../cloudfunctions/shop/lib/access');
const { PhotoTransfer } = require('../cloudfunctions/shop/lib/transfer');
const { AvatarTransfer } = require('../cloudfunctions/shop/lib/avatars');
const { PaymentCodeTransfer } = require('../cloudfunctions/shop/lib/payment-codes');
const { requireThat: check } = require('../cloudfunctions/shop/lib/domain');

async function createDevServer(options = {}) {
  const store = new MemoryStore(); const files = new Map();
  const serviceOptions = { appId: 'local', admins: ['demo_admin'], mode: options.mode || 'mock', mockUsers: ['demo_user', 'other_user', 'demo_admin'], policy: options.policy };
  const service = new ShopService(store, serviceOptions); const access = new Access(store, serviceOptions);
  const admin = { id: 'demo_admin', role: 'admin' };
  await service.savePrice(admin, { unitPrice: 100, deliveryFee: 100, threshold: 1000, reduction: 100, enabled: true });
  const send = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const server = http.createServer(async (req, res) => {
    try {
      check(['127.0.0.1', 'localhost'].includes((req.headers.host || '').split(':')[0]), 'FORBIDDEN', '仅限本机开发');
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (url.pathname === '/health') return send(res, 200, { ok: true, mode: 'local-simulation', persists: false });
      const user = req.headers['x-dev-user'];
      const identity = { id: ['demo_user', 'other_user', 'demo_admin'].includes(user) ? user : undefined, appId: 'local' };
      check(req.method === 'POST' && url.pathname === '/api', 'NOT_FOUND', '接口不存在');
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const event = JSON.parse(Buffer.concat(chunks).toString());
      const result = await access.invoke(identity, event, async context => {
        const Transfer = context.action.startsWith('paymentCode.') ? PaymentCodeTransfer : context.action.startsWith('avatar.') ? AvatarTransfer : PhotoTransfer;
        if (/^(photo|avatar|paymentCode)\./.test(context.action)) return new Transfer(context, {
          put: async (key, bytes) => { files.set(key, Buffer.from(bytes)); return key; },
          get: async key => { check(files.has(key), 'NOT_FOUND', '照片不存在'); return Buffer.from(files.get(key)); }
        }).invoke(context.action, context.input);
        return context.service.dispatch(context.actor, context.action, context.input);
      });
      send(res, 200, { ok: true, data: result });
    } catch (e) { send(res, 400, { ok: false, error: { code: e.code || 'SERVICE_ERROR', message: e.message, details: e.details } }); }
  });
  return { server, service, store, access };
}
if (require.main === module) createDevServer().then(({ server }) => server.listen(8787, '127.0.0.1', () => {
  process.stdout.write('本地模拟后端：http://127.0.0.1:8787（仅回环；内存数据重启即清空；无真实资金交易）\n');
}));
module.exports = { createDevServer };
