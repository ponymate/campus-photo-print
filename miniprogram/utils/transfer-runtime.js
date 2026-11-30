// 后台暂停不是退出登录；不依赖平台给予的后台网络存活时间。
const auth = require('./auth');
let foreground = true;
const listeners = new Set();
const emit = () => { for (const fn of [...listeners]) fn(foreground); };
function show() { foreground = true; emit(); }
function hide() { foreground = false; emit(); }
auth.onClear(emit);
function wait(guard, phase = () => {}) {
  guard(); if (foreground) return Promise.resolve();
  phase('已暂停，回到小程序后继续');
  return new Promise((resolve, reject) => {
    const check = () => { try { guard(); if (!foreground) return; listeners.delete(check); clearInterval(timer); resolve(); }
      catch (e) { listeners.delete(check); clearInterval(timer); reject(e); } };
    const timer = setInterval(check, 200); listeners.add(check); check();
  });
}
function watch(fn) { listeners.add(fn); return () => listeners.delete(fn); }
const paused = () => Object.assign(new Error('回到小程序后继续传输'), { code: 'TRANSFER_PAUSED' });
module.exports = { show, hide, wait, watch, paused, foreground: () => foreground };
