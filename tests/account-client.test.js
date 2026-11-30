'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const vm = require('node:vm');
const { Access } = require('../cloudfunctions/shop/lib/access'); const { MemoryStore } = require('../cloudfunctions/shop/lib/store');
function client() {
  const access = new Access(new MemoryStore(), { appId: 'test', admins: ['merchant'] });
  const identity = { id: 'alice', appId: 'test' }; const storage = new Map(); const pages = []; const navigation = [];
  const app = { globalData: {} }; let offlineLogout = false; let intercept = null;
  const transport = { async request(action, input, authToken) {
    if (action === 'auth.logout' && offlineLogout) throw new Error('offline');
    const result = await access.invoke(identity, { action, input, authToken });
    return intercept ? intercept(action, result) : result;
  } };
  const wx = { getStorageSync: k => storage.get(k), setStorageSync: (k, v) => storage.set(k, v), removeStorageSync: k => storage.delete(k),
    redirectTo: o => navigation.push(o.url), reLaunch: o => navigation.push(o.url), showModal: o => navigation.push(o.title) };
  const config = { mode: 'local', developmentUser: 'alice', cloudEnv: 'test' };
  function load(file, deps) {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), { module, require: name => {
      if (!(name in deps)) throw new Error(`Unexpected dependency ${name}`); return deps[name];
    }, wx, getApp: () => app, getCurrentPages: () => pages }); return module.exports;
  }
  const auth = load('miniprogram/utils/auth.js', { './transport': transport, '../config': config, './private-files': { cleanup() {} } });
  const api = load('miniprogram/utils/api.js', { './transfer-protocol': require('../miniprogram/utils/transfer-protocol'), './transfer-errors': require('../miniprogram/utils/transfer-errors'), './transport': transport, './auth': auth, '../config': config, './private-files': { cleanup() {} } });
  return { access, identity, auth, api, storage, pages, navigation, setOffline: v => { offlineLogout = v; }, intercept: fn => { intercept = fn; } };
}
test('ACC02/12：游客守卫回到专用登录；回跳只接受对应角色内置路由，N合法保留', async () => {
  const { auth, navigation, access } = client(); const page = { setData() {} };
  assert.equal(await auth.guard(page, 'customer', '/pages/compose/index?n=10'), false);
  assert.match(navigation[0], /pages\/login\/index\?next=/);
  assert.equal(auth.safeTarget('customer', '/pages/compose/index?n=10'), '/pages/compose/index?n=10');
  assert.equal(auth.safeTarget('merchant', '/pages/finance/index'), '/pages/finance/index');
  assert.equal(auth.safeTarget('customer', '/pages/finance/index'), '/pages/account/index');
  for (const target of ['https://example.com', '/pages/admin/index', '/pages/compose/index?n=-1', '/pages/detail/index?id=abc&role=admin']) {
    assert.equal(auth.safeTarget('customer', target), '/pages/account/index');
  }
  assert.deepEqual(access.store.data, {});
});

test('PERF2：同会话并发状态请求只发一次，完成后再次查询不缓存授权', async () => {
  const c=client();await c.auth.login('customer');let calls=0,release,entered;
  const gate=new Promise(r=>release=r),started=new Promise(r=>entered=r);
  c.intercept(async(action,result)=>{if(action==='auth.status'){calls++;entered();await gate;}return result;});
  const first=c.auth.status(),second=c.auth.status();await started;assert.equal(calls,1);release();
  assert.equal((await first).scope,'customer');assert.equal((await second).scope,'customer');
  await c.auth.status();assert.equal(calls,2);
});
test('ACC09/11：退出清空敏感页面和token，迟到的私有请求结果不能恢复', async () => {
  const c = client(); await c.auth.login('customer');
  const old = c.auth.token(); const page = { accountPrivate: true, data: { orders: ['secret'], urls: { x: 'url' } }, setData(p) { Object.assign(this.data, p); } };
  c.pages.push(page); let release; const gate = new Promise(resolve => { release = resolve; });
  let readStarted; const started = new Promise(resolve => { readStarted = resolve; });
  c.intercept(async (action, result) => { if (action === 'orders') { readStarted(); await gate; } return result; });
  const result = c.api.call('orders'); await started; await c.auth.logout(); release();
  await assert.rejects(result, e => e.code === 'SESSION_CHANGED');
  assert.equal(c.auth.token(), ''); assert.equal(page.data.orders.length, 0); assert.equal(Object.keys(page.data.urls).length, 0);
  assert.equal((await c.access.accounts.status(c.identity, old)).scope, 'guest');
  assert.equal(page.data.financeRows.length, 0); assert.equal(page.data.financeSummary, null);
});
test('ACC11：断网退出保留撤销待办且不谎报成功，联网自动补撤销；禁止偷偷重新登录', async () => {
  const c = client(); await c.auth.login('customer'); const old = c.auth.token(); c.setOffline(true);
  assert.equal(await c.auth.logout(), false); assert.equal(c.auth.token(), '');
  assert.equal((await c.access.accounts.status(c.identity, old)).scope, 'customer');
  await assert.rejects(c.auth.login('customer'), /上次退出尚未完成/);
  c.setOffline(false); assert.equal((await c.auth.status()).scope, 'guest');
  assert.equal((await c.access.accounts.status(c.identity, old)).scope, 'guest');
});
test('ACC04/05/14：商家微信普通登录不进工作台，单独商家验证后普通页守卫也拒绝', async () => {
  const c = client(); c.identity.id = 'merchant'; const page = { setData() {} };
  await c.auth.login('customer'); assert.equal(await c.auth.guard(page, 'merchant', '/pages/admin/index'), false);
  assert.match(c.navigation.at(-1), /merchant-login/);
  await c.auth.login('merchant'); assert.equal(await c.auth.guard(page, 'merchant', '/pages/admin/index'), true);
  assert.equal(await c.auth.guard(page, 'customer', '/pages/orders/index'), false);
  assert.match(c.navigation.at(-1), /\/pages\/login\//);
});
test('ACC11：登录响应返回前取消，不接受迟到的新会话并补发撤销', async () => {
  const c = client(); let release; const gate = new Promise(resolve => { release = resolve; });
  let issued; const started = new Promise(resolve => { issued = resolve; });
  c.intercept(async (action, result) => { if (action === 'auth.login') { issued(result.token); await gate; } return result; });
  const request = c.auth.login('customer'); const token = await started; c.auth.cancelLogin(); release();
  await assert.rejects(request, e => e.code === 'SESSION_CHANGED'); assert.equal(c.auth.token(), '');
  assert.equal((await c.access.accounts.status(c.identity, token)).scope, 'guest');
});
test('ACC12：原生页面传入编码后的next，登录页解码后验证并正确回跳', async () => {
  const c = client(); const module = { exports: {} }; let destination;
  vm.runInNewContext(fs.readFileSync('miniprogram/utils/login-page.js', 'utf8'), { module,
    require: () => c.auth, wx: { reLaunch: o => { destination = o.url; } } });
  const page = module.exports('customer'); page.setData = patch => Object.assign(page.data, patch);
  page.onLoad({ next: encodeURIComponent('/pages/orders/index') }); await page.login();
  assert.equal(destination, '/pages/orders/index');
  page.onLoad({ next: '%not-encoding' }); assert.equal(page.target, '/pages/account/index');
  page.onLoad({ next: encodeURIComponent('/pages/admin/index') }); assert.equal(page.target, '/pages/account/index');
});
test('ACC10/11：换微信后不使用旧会话，旧账号撤销待办不阻止新账号登录', async () => {
  const c = client(); await c.auth.login('customer'); const old = c.auth.token();
  c.setOffline(true); await c.auth.logout(); c.setOffline(false);
  c.identity.id = 'bob'; await c.auth.login('customer');
  assert.equal((await c.auth.status()).scope, 'customer');
  assert.equal((await c.access.accounts.status({ id: 'alice', appId: 'test' }, old)).scope, 'customer', '不能用另一微信撤销旧账号会话');
  c.identity.id = 'alice'; await c.auth.status();
  assert.equal((await c.access.accounts.status(c.identity, old)).scope, 'guest', '原微信返回后补发撤销');
  assert.equal(c.auth.token(), '', '不会在原微信继续使用bob凭证');
});
