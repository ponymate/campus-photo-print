'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), vm = require('node:vm'), fs = require('node:fs');
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function fixture(detail = false) {
  let epoch = 0, definition; const calls = [], removed = [], hooks = {};
  const api = { auth: { stamp: () => epoch, current: value => value === epoch, guard: async () => true },
    money: n => (n / 100).toFixed(2), error: (page, e) => page.setData({ error: e.message }), errorMessage: e => e.message,
    confirm: async () => true,
    async call(action, input) { calls.push({ action, input }); if (hooks.call) return hooks.call(action, input);
      if (action === 'payment.settingsSave') return { codeId: input.codeId, version: input.version + 1, enabled: input.enabled };
      if (action === 'payment.intent') return { mode: 'manual', codeId: 'code1' }; return {}; },
    upload: async (_file, progress, purpose) => { calls.push({ purpose }); progress(100); if (hooks.upload) await hooks.upload(); return { paymentCodeId: 'code1' }; },
    downloadPaymentCode: async (id, scope, orderId) => { calls.push({ id, scope, orderId }); if (hooks.download) await hooks.download(); return '/private/qr.png'; }
  };
  const files = { remove: p => removed.push(p) };
  const wx = { chooseMedia: options => { if (hooks.choose) hooks.choose(options); else options.success({ tempFiles: [{ tempFilePath: '/chosen.png' }] }); } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(detail ? 'miniprogram/utils/detail-page.js' : 'miniprogram/pages/settings/index.js', 'utf8'), {
    module, Page: value => { definition = value; }, wx,
    require: path => {
      if (path.endsWith('/api')) return api;
      if (path.endsWith('/private-files')) return files;
      if (path.endsWith('/domain')) return require('../miniprogram/utils/domain');
      if (path === './view') return { orderView: x => x };
      throw Error(path);
    }
  });
  if (detail) definition = module.exports('customer');
  const page = { ...definition, data: structuredClone(definition.data), setData: update => Object.assign(page.data, update) };
  if (detail) { page.onLoad({ id: 'test-order' }); page.data.order = { payment: { mode: 'manual', status: 'unpaid' } }; }
  return { api, page, calls, hooks, removed, clear: () => { epoch++; page.setData({ codePath: '', codeId: '', codeBusy: false, paymentCodePath: '', paymentCodeBusy: false }); } };
}
test('收款设置Page：选择取消不改设置，重复点击只上传一次，保存和停用与费用无关', async () => {
  const f = fixture(); f.hooks.choose = o => o.fail({ errMsg: 'chooseMedia:fail cancel' });
  await f.page.choosePaymentCode(); assert.equal(f.calls.length, 0); assert.equal(f.page.data.error, '');
  delete f.hooks.choose; const gate = deferred(); f.hooks.upload = () => gate.promise;
  const pending = f.page.choosePaymentCode(); await Promise.resolve(); await f.page.choosePaymentCode();
  gate.resolve(); await pending;
  assert.equal(f.calls.filter(c => c.purpose === 'paymentCode').length, 1);
  assert.equal(f.page.data.codePath, '/private/qr.png'); assert.equal(f.page.data.codeVersion, 1);
  assert.equal(f.calls.some(c => c.action === 'price.save'), false);
  await f.page.togglePaymentCode(); assert.equal(f.page.data.codeEnabled, false); assert.equal(f.page.data.codeVersion, 2);
});
test('收款设置Page：退出时迟到上传不保存设置，迟到下载清理私有文件', async () => {
  const f = fixture(), gate = deferred(); f.hooks.upload = () => gate.promise;
  const pending = f.page.choosePaymentCode(); await Promise.resolve(); f.clear(); gate.resolve(); await pending;
  assert.equal(f.calls.some(c => c.action === 'payment.settingsSave'), false); assert.equal(f.page.data.codeId, '');
  const g = fixture(), download = deferred(); g.hooks.download = () => download.promise;
  const work = g.page.choosePaymentCode(); for (let i = 0; i < 8; i++) await Promise.resolve();
  g.clear(); download.resolve(); await work;
  assert.equal(g.page.data.codePath, ''); assert.deepEqual(g.removed, ['/private/qr.png']);
});
test('订单Page：码请求携带本人订单，失败可重试，退出迟到不恢复码', async () => {
  const f = fixture(true); f.hooks.call = () => { throw Error('暂停收款'); };
  await f.page.loadPaymentCode(); assert.equal(f.page.data.paymentCodeError, '暂停收款'); assert.equal(f.page.data.paymentCodeBusy, false);
  delete f.hooks.call; await f.page.loadPaymentCode();
  assert(f.calls.some(c => c.scope === 'customer' && c.orderId === 'test-order'));
  const gate = deferred(); f.hooks.download = () => gate.promise;
  const work = f.page.loadPaymentCode(); await Promise.resolve(); await Promise.resolve(); f.clear(); gate.resolve(); await work;
  assert.equal(f.page.data.paymentCodePath, ''); assert(f.removed.includes('/private/qr.png'));
});

test('人工核款/退款及付款反馈：确认弹窗期间退出不以新会话提交旧操作', async () => {
  for (const method of ['confirmManualPayment', 'confirmManualRefund', 'reportPayment']) {
    const f = fixture(true), gate = deferred(); f.api.confirm = () => gate.promise;
    f.page.setData({ receivedAmount: '2.00', returnedAmount: '2.00', receiptNumber: 'test-receipt', refundNumber: 'test-refund' });
    const pending = f.page[method](); await Promise.resolve(); f.clear(); gate.resolve(true); await pending;
    assert.equal(f.calls.length, 0, method);
  }
});

test('应付款按钮只填金额；核款/退款不发送交易单号，重复点击只提交一次', async () => {
  for (const refund of [false, true]) {
    const f = fixture(true), gate = deferred(); f.api.confirm = () => gate.promise;
    f.page.data.order = { price: { total: 330 }, refund: { amount: 330 } }; f.page.load = async () => {};
    f.page[refund ? 'fillReturnedAmount' : 'fillReceivedAmount']();
    assert.equal(f.page.data[refund ? 'returnedAmount' : 'receivedAmount'], '3.30'); assert.equal(f.calls.length, 0);
    const method = refund ? 'confirmManualRefund' : 'confirmManualPayment';
    const work = f.page[method](); await f.page[method](); gate.resolve(true); await work;
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0].input.amount, 330);
    assert.equal(Object.hasOwn(f.calls[0].input, 'transactionId'), false);
    assert.equal(f.calls[0].input.verified, true);
  }
});
