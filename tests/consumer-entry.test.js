'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
function home() {
  let page, now = 1000;
  const navigation = [], calls = [];
  vm.runInNewContext(fs.readFileSync('miniprogram/pages/home/index.js', 'utf8'), {
    Page: definition => { page = definition; }, Date: { now: () => now },
    wx: { navigateTo: options => navigation.push(options) },
    require: name => name.endsWith('quantity-control') ? require('../miniprogram/utils/quantity-control') : {
      call: async action => { calls.push(action); return { price: null }; }, money: () => '', error() {}
    }
  });
  page.setData = patch => Object.assign(page.data, patch);
  return { page, navigation, calls, advance: ms => { now += ms; }, tap: n => { for (let i = 0; i < n; i++) page.brandTap(); } };
}
test('UI11：五次短时标语点击仅导航一次，不自动登录；访客仍只读公开价格', async () => {
  const f = home(); f.page.onShow(); await Promise.resolve();
  assert.deepEqual(f.calls, ['public.meta']); f.tap(4); assert.equal(f.navigation.length, 0);
  f.tap(1); assert.equal(f.navigation[0].url, '/pages/merchant-login/index');
  f.tap(10); assert.equal(f.navigation.length, 1); assert.deepEqual(f.calls, ['public.meta']);
});
test('UI11：超过时窗、离页、返回以及导航失败均能正确重置手势', () => {
  const f = home(); f.tap(4); f.advance(3001); f.tap(1); assert.equal(f.navigation.length, 0);
  f.page.onHide(); f.tap(4); assert.equal(f.navigation.length, 0);
  f.page.onUnload(); f.tap(1); assert.equal(f.navigation.length, 0);
  f.tap(4); assert.equal(f.navigation.length, 1); f.navigation[0].fail();
  assert.match(f.page.data.error, /重试/); f.tap(5); assert.equal(f.navigation.length, 2);
  f.page.onShow(); f.tap(4); assert.equal(f.navigation.length, 2); f.tap(1); assert.equal(f.navigation.length, 3);
});
test('UI11：工作台登录被拒绝时解释访问权限，仍只请求专用认证', async () => {
  const module = { exports: {} }; const calls = [];
  vm.runInNewContext(fs.readFileSync('miniprogram/utils/login-page.js', 'utf8'), { module,
    require: () => ({ login: async scope => { calls.push(scope); throw Object.assign(new Error('当前微信账号没有商家资格'), { code: 'FORBIDDEN' }); } }),
    wx: { reLaunch: () => { throw Error('未授权不能导航'); } }
  });
  const page = module.exports('merchant'); page.setData = patch => Object.assign(page.data, patch);
  await page.login(); assert.deepEqual(calls, ['merchant']); assert.match(page.data.error, /工作台访问权限/);
  assert.doesNotMatch(page.data.error, /普通用户|商家/); assert.equal(page.data.busy, false);
});
