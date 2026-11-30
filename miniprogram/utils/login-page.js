const auth = require('./auth');
module.exports = function loginPage(scope) {
  return {
    data: { busy: false, error: '', switching: false },
    onLoad(query) {
      let next = '';
      try { next = decodeURIComponent(query.next || ''); } catch (_) { /* 非法编码按默认入口处理 */ }
      this.target = auth.safeTarget(scope, next);
      auth.status().then(s => this.setData({ switching: s.scope !== 'guest' && s.scope !== scope })).catch(() => {});
    },
    async login() {
      if (this.data.busy) return; this.setData({ busy: true, error: '' });
      try { await auth.login(scope); wx.reLaunch({ url: this.target }); }
      catch (e) { if (e.code !== 'SESSION_CHANGED') this.setData({ error: e.code === 'FORBIDDEN' && scope === 'merchant'
        ? '此微信暂未获得工作台访问权限，请联系店铺负责人。' : e.message || '登录未完成，请重试' }); }
      finally { this.setData({ busy: false }); }
    },
    browse() { auth.cancelLogin(); wx.reLaunch({ url: '/pages/home/index' }); }
  };
};
