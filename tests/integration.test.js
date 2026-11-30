'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const sharp = require('../cloudfunctions/shop/node_modules/sharp');
const { createDevServer } = require('../scripts/dev-server'); const { inspectPhoto } = require('../cloudfunctions/shop/lib/photos');
test('HTTP整条链路：上传→报价→订单→模拟付款→拒单→退款，照片访问隔离', async t => {
  const { server } = await createDevServer({ policy: { merchantRejectFullRefund: true, pauseOnRefundRequest: true, userFullRefund: true } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const tokens = {};
  async function call(action, input = {}, user = 'demo_user') { return (await fetch(base + '/api', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-dev-user': user }, body: JSON.stringify({ action, input, authToken: tokens[user] }) })).json(); }
  assert.equal((await call('orders')).error.code, 'LOGIN_REQUIRED');
  for (const user of ['demo_user', 'other_user', 'demo_admin']) tokens[user] = (await call(user === 'demo_admin' ? 'auth.merchantLogin' : 'auth.login', {}, user)).data.token;
  const png = await sharp({ create: { width: 50, height: 76, channels: 3, background: '#235b45' } }).png().toBuffer();
  const photos = [];
  for (const quantity of [4, 3, 3]) {
    const p = (await call('photo.prepare', { name: 'test.unknown-extension', size: png.length })).data;
    await call('photo.chunk', { photoId: p.photoId, index: 0, data: png.toString('base64') });
    const upload = await call('photo.confirm', { photoId: p.photoId });
    assert.equal(upload.ok, true); photos.push({ photoId: p.photoId, quantity });
  }
  const read = (await call('photo.read', { photoId: photos[0].photoId, index: 0 })).data;
  assert.deepEqual(Buffer.from(read.data, 'base64'), png, '原始字节不压缩不裁切');
  assert.equal((await call('photo.read', { photoId: photos[0].photoId, index: 0 }, 'other_user')).ok, false);
  assert.equal((await call('photo.url', { photoId: photos[0].photoId })).error.code, 'UNKNOWN_ACTION');
  assert.equal((await fetch(base + '/file?token=fake.bad')).status, 400);
  const q = (await call('quote', { n: 10 })).data;
  const payload = { n: 10, photos, key: 'http-1', priceVersion: q.version, quotedTotal: q.total, address: { recipient: '测试同学', contact: '测试电话', detail: '很远的校区' } };
  const created = await call('order.create', payload); assert.equal(created.ok, true); const orderId = created.data.id;
  assert.equal((await call('order.create', payload)).data.id, orderId);
  assert.equal((await call('order', { orderId }, 'other_user')).ok, false);
  assert.equal((await call('payment.mock', { orderId, result: 'success' })).data.order.fulfillment, 'awaiting_review');
  const rejected = await call('order.decide', { orderId, accept: false, reason: '测试：配送距离太远' }, 'demo_admin');
  assert.equal(rejected.data.refund.amount, q.total); assert.equal(rejected.data.refund.status, 'pending');
  const failed = await call('refund.mock', { orderId, status: 'failed' }, 'demo_admin'); assert.equal(failed.data.refund.status, 'failed');
  const refunded = await call('refund.mock', { orderId, status: 'success' }, 'demo_admin'); assert.equal(refunded.data.refund.status, 'success');
  assert.equal(refunded.data.payment.status, 'paid');
  assert.equal((await call('merchant.orders', {}, 'demo_admin')).data[0].id, orderId);
  await call('auth.logout');
  assert.equal((await call('order', { orderId })).error.code, 'SESSION_INVALID');
});
test('A25/A26: 不按扩展名白名单；真实解码拒绝文本与截断图', async () => {
  const image = await sharp({ create: { width: 4, height: 6, channels: 3, background: '#fff' } }).png().toBuffer();
  assert.equal((await inspectPhoto(image)).readable, true); await assert.rejects(inspectPhoto(Buffer.from('not a photo'))); await assert.rejects(inspectPhoto(image.subarray(0, 30)));
});
