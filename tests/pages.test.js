'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const sharp = require('../cloudfunctions/shop/node_modules/sharp');
const { createDevServer } = require('../scripts/dev-server');

test('原生Page逻辑集成：选择原图、逐图上传、4/3/3分配、自填地址、提交即模拟支付', async t => {
  const { server, service } = await createDevServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = require('../miniprogram/config'); const original = { ...config };
  Object.assign(config, { mode: 'local', localBaseUrl: `http://127.0.0.1:${server.address().port}`, developmentUser: 'demo_user' });
  t.after(() => Object.assign(config, original));
  const png = await sharp({ create: { width: 60, height: 40, channels: 3, background: '#345678' } }).png().toBuffer();
  let definition; let redirected; let originalRequested = false;
  global.Page = spec => { definition = spec; }; global.getApp = () => ({ globalData: {} });
  const storage = new Map(); const localFiles = new Map();
  global.wx = {
    env: { USER_DATA_PATH: '/tmp/mini' },
    arrayBufferToBase64: data => Buffer.from(data).toString('base64'), base64ToArrayBuffer: data => Uint8Array.from(Buffer.from(data, 'base64')).buffer,
    getStorageSync: key => storage.get(key), setStorageSync: (key, value) => storage.set(key, value), removeStorageSync: key => storage.delete(key),
    request(options) { fetch(options.url, { method: options.method, headers: { ...options.header, 'Content-Type': 'application/json' }, body: JSON.stringify(options.data) })
      .then(async r => options.success({ data: await r.json() })).catch(options.fail); },
    chooseMedia(options) { originalRequested = options.sizeType[0] === 'original'; options.success({ tempFiles: [0, 1, 2].map(i => ({ tempFilePath: `fixture${i}.png` })) }); },
    getFileSystemManager() { return {
      open(o) { if (o.flag === 'w') localFiles.set(o.filePath, Buffer.alloc(0)); o.success({ fd: o.filePath }); }, close(o) { o.success({}); },
      write(o) { const old = localFiles.get(o.fd); const out = Buffer.alloc(Math.max(old.length, o.position + o.length)); old.copy(out); Buffer.from(o.data).copy(out, o.position, o.offset, o.offset + o.length); localFiles.set(o.fd, out); o.success({ bytesWritten: o.length }); },
      read(o) { const bytes = (localFiles.get(o.fd) || png).subarray(o.position, o.position + o.length); new Uint8Array(o.arrayBuffer).set(bytes); o.success({ bytesRead: bytes.length, arrayBuffer: o.arrayBuffer }); },
      stat(o) { o.success({ stats: { size: (localFiles.get(o.path) || png).length } }); },
      writeFile(o) { localFiles.set(o.filePath, Buffer.from(o.data, o.encoding)); o.success({}); },
      appendFile(o) { localFiles.set(o.filePath, Buffer.concat([localFiles.get(o.filePath), Buffer.from(o.data)])); o.success({}); },
      readdirSync() { return [...localFiles.keys()].map(p => p.split('/').pop()); },
      unlinkSync(path) { localFiles.delete(path); },
      readFile(o) { const bytes=(localFiles.get(o.filePath)||png).subarray(o.position,o.position+o.length);o.success({data:o.encoding?bytes.toString('base64'):Uint8Array.from(bytes).buffer}); }
    }; },
    showModal(options) { options.success?.({ confirm: true }); }, redirectTo(options) { redirected = options.url; }, reLaunch(options) { redirected = options.url; }
  };
  t.after(() => { delete global.Page; delete global.wx; delete global.getApp; });
  await require('../miniprogram/utils/auth').login('customer');
  require('../miniprogram/pages/compose/index');
  const page = { ...definition, data: structuredClone(definition.data), setData(update) { require('./helpers/set-data')(this.data, update); } };
  page.onLoad({ n: '10' }); await page.loadQuote(); page.setData({ consent: true }); await page.choose();
  assert.equal(originalRequested, true); assert.equal(page.data.photos.length, 3); assert.equal(page.data.allocated, 3); assert.equal(page.data.valid, false);
  [4, 3, 3].forEach((value, index) => page.quantity({ currentTarget: { dataset: { index } }, detail: { value: String(value) } }));
  assert.equal(page.data.valid, true); assert.equal(page.data.remaining, 0);
  for (const [field, value] of Object.entries({ recipient: '同学', contact: '测试联系方式', detail: '测试校区宿舍' })) page.field({ currentTarget: { dataset: { field } }, detail: { value } });
  await page.submit(); assert.match(redirected, /pages\/detail\/index\?id=/);
  const orders = await service.orders({ id: 'demo_user', role: 'user' });
  assert.equal(orders.length, 1); assert.equal(orders[0].payment.status, 'paid'); assert.equal(orders[0].payment.mode, 'mock');
  assert.equal(orders[0].fulfillment, 'awaiting_review'); assert.deepEqual(orders[0].photos.map(p => p.quantity), [4, 3, 3]);
  const api = require('../miniprogram/utils/api');
  const downloaded = await api.download(orders[0].photos[0].photoId, 'customer');
  assert.deepEqual(localFiles.get(downloaded), png, '客户端分块写回保持原图字节');
  await api.auth.logout(); assert.equal(localFiles.size, 0, '退出清理应用下载缓存');
});
