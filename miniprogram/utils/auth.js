const transport = require('./transport');
const config = require('../config');
// 模式/环境分别存会话，避免本地凭证进入真实云请求。
const storageKey = () => `account.session.v1:${config.mode}:${config.cloudEnv}:${config.mode === 'local' ? config.developmentUser : ''}`;
let epoch = 0; let state = { scope: 'guest', profile: null }; let loginBusy = false;
let statusFlight;
const clearListeners = new Set();
function token() { return wx.getStorageSync(storageKey()) || ''; }
function stamp() { return { epoch, key: storageKey(), token: token() }; }
function current(value) { return value.epoch === epoch && value.key === storageKey() && value.token === token(); }
function staleError() { const e = new Error('登录状态已变化，请重新打开页面'); e.code = 'SESSION_CHANGED'; return e; }
function clear() {
  epoch++; state = { scope: 'guest', profile: null }; wx.removeStorageSync(storageKey());
  require('./private-files').cleanup();
  for (const listener of clearListeners) listener();
  if (typeof getApp === 'function') getApp().globalData.meta = null;
  if (typeof getCurrentPages === 'function') for (const page of getCurrentPages()) {
    if (page.accountPrivate) page.setData({ order: null, orders: [], photos: [], urls: {}, photoStates: {}, activePhoto: '', photoProgress: 0, photoMessage: '', albumPermission: false, meta: null, profile: null,
      scope: 'guest', avatarPath: '', draftAvatarPath: '', draftAvatarId: null, nicknameDraft: '', editing: false, saving: false, avatarBusy: false, profileMessage: '', profileProgress: 0, isAdmin: false, ready: false, recipient: '', contact: '', detail: '', reason: '', quote: null,
      unitPrice: '', deliveryFee: '', threshold: '', reduction: '', previews: [], loading: false, busy: false,
      financeRows: [], financeSummary: null, appliedStart: '', appliedEnd: '', hasMore: false,
      batchBusy: false, batchDone: 0, batchFailed: 0, batchTotal: 0, photoPhase: '', keepScreen: false, wechat: '', contactBusy: false, contactMessage: '', codePath: '', codeId: '', codeVersion: 0, codeEnabled: false, codeBusy: false, codeMessage: '', codeProgress: 0, paymentMode: '', paymentCodePath: '', paymentCodeBusy: false, paymentCodeError: '', receiptNumber: '', receivedAmount: '', refundNumber: '', returnedAmount: '' });
  }
  wx.setKeepScreenOn?.({ keepScreenOn: false });
}
async function flushLogout(forLogin = false) {
  const key = storageKey() + ':pendingLogout'; const pending = wx.getStorageSync(key) || [];
  const done = new Set(); const otherIdentity = new Set();
  for (const old of pending) {
    try { await transport.request('auth.logout', {}, old); done.add(old); }
    catch (e) {
      if (e.code === 'FORBIDDEN') otherIdentity.add(old); // 当前微信不能代另一微信撤销，保留待其返回。
      if (e.code === 'LOGIN_REQUIRED') done.add(old); // 非法本地凭证不是有效会话。
    }
  }
  const remaining = (wx.getStorageSync(key) || []).filter(old => !done.has(old));
  if (remaining.length) wx.setStorageSync(key, remaining); else wx.removeStorageSync(key);
  return remaining.length === 0 || (forLogin && remaining.every(old => otherIdentity.has(old)));
}
function status() {
  if (statusFlight && current(statusFlight.before)) return statusFlight.promise;
  const before = stamp();
  const promise = (async () => {
  await flushLogout(); if (!current(before)) throw staleError();
  if (!before.token) { state = { scope: 'guest', profile: null }; return state; }
  const result = await transport.request('auth.status', {}, before.token);
  if (!current(before)) throw staleError();
  if (!['customer', 'merchant'].includes(result.scope)) clear(); else state = result;
  return state;
  })();
  const flight = statusFlight = { before, promise };
  const done = () => { if (statusFlight === flight) statusFlight = null; };
  promise.then(done, done); return promise;
}
async function login(scope) {
  if (loginBusy) throw new Error('登录正在进行，请稍候');
  loginBusy = true; const before = stamp();
  try {
    if (!await flushLogout(true)) throw new Error('上次退出尚未完成，请联网后重试');
    const result = await transport.request(scope === 'merchant' ? 'auth.merchantLogin' : 'auth.login', {}, before.token);
    if (!current(before)) {
      const pendingKey = storageKey() + ':pendingLogout'; const pending = wx.getStorageSync(pendingKey) || [];
      wx.setStorageSync(pendingKey, pending.concat(result.token)); await flushLogout(); throw staleError();
    }
    clear(); wx.setStorageSync(storageKey(), result.token); state = { scope: result.scope, profile: result.profile }; return state;
  } finally { loginBusy = false; }
}
async function logout() {
  const old = token(); const pendingKey = storageKey() + ':pendingLogout';
  if (old) wx.setStorageSync(pendingKey, (wx.getStorageSync(pendingKey) || []).concat(old));
  clear(); const complete = await flushLogout(); wx.reLaunch({ url: '/pages/home/index' });
  if (!complete) wx.showModal({ title: '本机已退出', content: '服务端退出待联网完成。联网打开小程序后会重试。', showCancel: false });
  return complete;
}
function safeTarget(scope, target) {
  const fallback = scope === 'merchant' ? '/pages/admin/index' : '/pages/account/index';
  if (typeof target !== 'string') return fallback;
  const fixed = scope === 'merchant' ? ['/pages/admin/index', '/pages/settings/index', '/pages/finance/index'] : ['/pages/account/index', '/pages/orders/index'];
  if (fixed.includes(target)) return target;
  if (scope === 'customer' && /^\/pages\/compose\/index\?n=[1-9]\d{0,14}$/.test(target)) return target;
  const prefix = scope === 'merchant' ? 'merchant-detail' : 'detail';
  if (new RegExp(`^/pages/${prefix}/index\\?id=[a-f0-9]{24,28}$`).test(target)) return target;
  return fallback;
}
function loginUrl(scope, target) {
  return `/pages/${scope === 'merchant' ? 'merchant-login' : 'login'}/index?next=${encodeURIComponent(safeTarget(scope, target))}`;
}
async function guard(page, scope, target) {
  page.accountPrivate = true;
  try {
    const session = await status();
    if (session.scope === scope) return true;
    // 重建页面栈，避免未授权私有页残留，也避免进入页面动画中再次redirect导致视图未切换。
    wx.reLaunch({ url: loginUrl(scope, target) }); return false;
  } catch (e) { page.setData({ error: e.message || '无法确认登录状态，请联网重试' }); return false; }
}
function invalid(error, before) {
  if (current(before) && ['LOGIN_REQUIRED', 'SESSION_INVALID', 'UNAUTHENTICATED'].includes(error.code)) {
    clear(); wx.reLaunch({ url: '/pages/home/index' });
  }
}
function cancelLogin() { epoch++; }
module.exports = { token, stamp, current, staleError, clear, status, login, logout, guard, safeTarget, loginUrl, invalid, flushLogout, cancelLogin,
  onClear: listener => clearListeners.add(listener) };
