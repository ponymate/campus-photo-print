'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const vm = require('node:vm');
const { createRequire } = require('node:module'); const { MemoryStore } = require('../cloudfunctions/shop/lib/store');
const sharp = require('../cloudfunctions/shop/node_modules/sharp');

test('云入口适配测试：可信OPENID、禁止事件提权、服务端分块与确认重试（SDK替身）', async () => {
  const store = new MemoryStore(); let openid = 'alice'; let downloads = 0; let failUpload = false; const files = new Map(); const diagnostics = [];
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#abcdef' } }).png().toBuffer();
  const cloud = { init() {}, DYNAMIC_CURRENT_ENV: 'test', database() { return store; }, getWXContext() { return { OPENID: openid, APPID: 'wx0000000000000000' }; },
    async downloadFile({ fileID }) { downloads++; return { fileContent: files.get(fileID) }; },
    async uploadFile({ cloudPath, fileContent }) { if (failUpload) { const e = new Error('PRIVATE token filePath base64 callId trace'); e.code = 'DATABASE_TRANSACTION_CONFLICT'; throw e; } const fileID = 'cloud://test/' + cloudPath; files.set(fileID, fileContent); return { fileID }; }, async deleteFile() {} };
  const file = path.resolve(__dirname, '../cloudfunctions/shop/index.js'); const realRequire = createRequire(file); const exports = {};
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { exports, Buffer, console: { warn: (...args) => diagnostics.push(args) }, process: { env: { ADMIN_OPENIDS: 'merchant', APP_ENV: 'development' } },
    require(name) { return name === 'wx-server-sdk' ? cloud : name === './lib/store' ? { CloudStore: class { constructor() { return store; } } } : realRequire(name); } });
  const main = exports.main;
  assert.equal((await main({ action: 'session', input: { role: 'admin' } })).data.scope, 'guest');
  assert.equal((await main({ action: 'orders' })).error.code, 'LOGIN_REQUIRED');
  const logged = await main({ action: 'auth.login', input: { OPENID: 'merchant', role: 'admin' } });
  assert.equal(logged.data.scope, 'customer'); const authToken = logged.data.token;
  const call = (action, input = {}) => main({ action, input, authToken });
  const userMeta = await call('meta'); assert.equal(userMeta.data.user.role, 'user'); assert.equal(userMeta.data.user.id, undefined);
  assert.equal(userMeta.data.mode, 'disabled');
  assert.deepEqual(userMeta.data.policy, { merchantRejectFullRefund: true, pauseOnRefundRequest: true, userFullRefund: true });
  assert.equal((await call('price.save', { role: 'admin' })).error.code, 'FORBIDDEN');
  const p = (await call('photo.prepare', { name: 'fixture.png', size: png.length })).data;
  assert.equal((await call('photo.confirm', { photoId: p.photoId, fileId: 'cloud://test/other' })).error.code, 'UPLOAD_INCOMPLETE');
  assert.equal((await call('photo.chunk', { photoId: p.photoId, index: 0, data: png.toString('base64') })).ok, true);
  const input = { photoId: p.photoId };
  assert.equal((await call('photo.confirm', input)).data.status, 'ready');
  assert.equal((await call('photo.confirm', input)).data.status, 'ready'); assert.equal(downloads, 0, '已上传不可变块在函数内存中复用，确认不再逐块回源');
  assert.deepEqual(Buffer.from((await call('photo.read', { ...input, index: 0 })).data.data, 'base64'), png);
  const failed = (await call('photo.prepare', { name: 'diagnostic.png', size: png.length })).data; failUpload = true;
  const safe = await call('photo.chunk', { photoId: failed.photoId, index: 0, data: png.toString('base64') }); failUpload = false;
  assert.equal(safe.error.code, 'SERVICE_ERROR'); assert.equal(safe.error.details.sourceCode, 'DATABASE_TRANSACTION_CONFLICT');
  assert.equal(/PRIVATE|token|filePath|base64|callId|trace/.test(JSON.stringify([safe, diagnostics])), false);
  openid = 'bob'; assert.equal((await call('photo.confirm', input)).error.code, 'SESSION_INVALID');
  openid = ''; assert.equal((await call('meta')).error.code, 'UNAUTHENTICATED');
  openid = 'merchant'; const normal = (await main({ action: 'auth.login' })).data;
  assert.equal((await main({ action: 'meta', authToken: normal.token })).data.user.role, 'user');
  const admin = (await main({ action: 'auth.merchantLogin', authToken: normal.token })).data;
  assert.equal((await main({ action: 'meta', authToken: admin.token })).data.user.role, 'admin');
  assert.equal((await main({ action: 'meta', authToken: normal.token })).error.code, 'SESSION_INVALID');
  await main({ action: 'auth.logout', authToken: admin.token });
  assert.equal((await main({ action: 'merchant.orders', authToken: admin.token })).error.code, 'SESSION_INVALID');
});
