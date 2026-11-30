const api = require('../../utils/api');
const files = require('../../utils/private-files');
Page({
  data: { scope: 'guest', profile: null, error: '', loading: false, avatarPath: '', editing: false, saving: false,
    nicknameDraft: '', draftAvatarPath: '', draftAvatarId: null, avatarBusy: false, profileProgress: 0, profileMessage: '' },
  onShow() { this.accountPrivate = true; return this.load(); },
  active(stamp, generation) { return api.auth.current(stamp) && generation === this.generation; },
  clearFiles() {
    for (const file of new Set([this.data.avatarPath, this.data.draftAvatarPath])) if (file) files.remove(file);
  },
  onUnload() { this.generation = (this.generation || 0) + 1; this.selection = (this.selection || 0) + 1; this.clearFiles(); },
  async load() {
    const before = api.auth.stamp(); const generation = this.generation = (this.generation || 0) + 1;
    this.setData({ loading: true, error: '' });
    try {
      const session = await api.auth.status(); if (!this.active(before, generation)) return;
      // 选择头像返回前台时保留尚未保存的草稿，身份仍须重新确认。
      if (this.data.editing && this.editStamp && api.auth.current(this.editStamp) && session.scope === 'customer') return;
      let reuse = this.data.avatarPath && this.data.scope === 'customer' && session.scope === 'customer'
        && this.avatarStamp && api.auth.current(this.avatarStamp) && this.data.profile?.avatarId === session.profile?.avatarId;
      if (reuse) { try { wx.getFileSystemManager().accessSync(this.data.avatarPath); } catch (_) { reuse = false; } }
      if (reuse) {
        try { await api.call('avatar.info', { avatarId: session.profile.avatarId }); }
        catch (e) { if (this.active(before, generation)) { this.clearFiles(); this.setData({ avatarPath: '', draftAvatarPath: '' }); } throw e; }
        if (!this.active(before, generation)) return;
      }
      if (!reuse) this.clearFiles();
      this.setData({ ...session, avatarPath: reuse ? this.data.avatarPath : '', draftAvatarPath: '' });
      if (reuse) return;
      if (session.scope === 'customer' && session.profile?.avatarId) {
        const file = await api.downloadAvatar(session.profile.avatarId);
        if (!this.active(before, generation)) { files.remove(file); return; }
        this.avatarStamp = before; this.setData({ avatarPath: file });
      }
    } catch (e) { if (this.active(before, generation)) api.error(this, e); }
    finally { if (this.active(before, generation)) this.setData({ loading: false }); }
  },
  edit() {
    if (this.data.scope !== 'customer' || !this.data.profile || this.data.loading) return;
    const version = (wx.getAppBaseInfo?.().SDKVersion || '0').split('.').map(Number);
    const supported = version[0] > 2 || (version[0] === 2 && (version[1] > 29 || (version[1] === 29 && version[2] >= 1)));
    if (!supported) return this.setData({ error: '请升级微信后使用头像昵称填写；当前默认资料仍可正常下单。' });
    this.editStamp = api.auth.stamp(); this.selection = (this.selection || 0) + 1; this.saveKey = api.key(); this.nicknameReview = 'pass';
    this.setData({ editing: true, nicknameDraft: this.data.profile.nickname, draftAvatarId: this.data.profile.avatarId,
      draftAvatarPath: this.data.avatarPath, error: '', profileMessage: '', profileProgress: 0 });
  },
  cancelEdit() {
    if (this.data.saving) return;
    this.selection = (this.selection || 0) + 1;
    if (this.data.draftAvatarPath && this.data.draftAvatarPath !== this.data.avatarPath) files.remove(this.data.draftAvatarPath);
    this.setData({ editing: false, draftAvatarPath: '', draftAvatarId: null, nicknameDraft: '', avatarBusy: false, profileMessage: '', profileProgress: 0 });
  },
  nicknameInput(e) {
    if (!this.data.editing || this.data.saving || !api.auth.current(this.editStamp)) return;
    this.nicknameReview = !e.detail.value.trim() || e.detail.value === this.data.profile.nickname ? 'pass' : 'pending'; this.saveKey = api.key();
    this.setData({ nicknameDraft: e.detail.value, error: '', profileMessage: '' });
  },
  nicknameReviewed(e) {
    if (!this.data.editing || !api.auth.current(this.editStamp)) return;
    this.nicknameReview = e.detail.timeout ? 'timeout' : e.detail.pass ? 'pass' : 'reject';
    if (this.nicknameReview !== 'pass') this.setData({ error: e.detail.timeout ? '昵称检测暂未完成，请重新填写后再保存。' : '昵称未通过微信检测，请重新填写。' });
  },
  async chooseAvatar(e) {
    if (!this.data.editing || this.data.saving || !api.auth.current(this.editStamp) || !e.detail?.avatarUrl) return;
    const before = this.editStamp; const selection = this.selection = (this.selection || 0) + 1;
    const extension = e.detail.avatarUrl.match(/\.([a-zA-Z0-9]+)$/)?.[1]?.toLowerCase() || 'png'; const dest = files.path(extension);
    this.setData({ avatarBusy: true, error: '' });
    try {
      await new Promise((resolve, reject) => wx.getFileSystemManager().copyFile({ srcPath: e.detail.avatarUrl, destPath: dest, success: resolve, fail: reject }));
      if (!api.auth.current(before) || !this.data.editing || selection !== this.selection) { files.remove(dest); return; }
      if (this.data.draftAvatarPath && this.data.draftAvatarPath !== this.data.avatarPath) files.remove(this.data.draftAvatarPath);
      this.saveKey = api.key(); this.setData({ draftAvatarPath: dest, draftAvatarId: null, profileMessage: '头像已选择，保存后生效。' });
    } catch (e) { files.remove(dest); if (api.auth.current(before) && selection === this.selection) this.setData({ error: '头像读取失败，请重新选择。' }); }
    finally { if (api.auth.current(before) && selection === this.selection) this.setData({ avatarBusy: false }); }
  },
  defaultAvatar() {
    if (!this.data.editing || this.data.saving || !api.auth.current(this.editStamp)) return;
    this.selection = (this.selection || 0) + 1;
    if (this.data.draftAvatarPath && this.data.draftAvatarPath !== this.data.avatarPath) files.remove(this.data.draftAvatarPath);
    this.saveKey = api.key(); this.setData({ draftAvatarPath: '', draftAvatarId: null, avatarBusy: false, profileMessage: '保存后恢复默认头像。' });
  },
  async saveProfile(e) {
    if (!this.data.editing || this.data.saving || this.data.avatarBusy || !api.auth.current(this.editStamp)) return;
    const nickname = e.detail?.value?.nickname;
    if (typeof nickname !== 'string') return this.setData({ error: '未读取到昵称，请重试。' });
    if (nickname.trim() && this.nicknameReview !== 'pass' && nickname !== this.data.profile.nickname) return this.setData({ error: '请等待昵称检测通过后再保存；也可取消，继续使用原资料。' });
    const before = this.editStamp; const selection = this.selection;
    this.setData({ saving: true, error: '', profileMessage: '' });
    const current = () => api.auth.current(before) && this.data.editing && selection === this.selection;
    try {
      let avatarId = this.data.draftAvatarId;
      if (this.data.draftAvatarPath && this.data.draftAvatarPath !== this.data.avatarPath) {
        const ready = await api.uploadAvatar({ tempFilePath: this.data.draftAvatarPath, name: 'avatar' }, progress => { if (current()) this.setData({ profileProgress: progress }); });
        if (!current()) return; avatarId = ready.avatarId;
      }
      const profile = await api.call('profile.update', { version: this.data.profile.version, key: this.saveKey, nickname, avatarId });
      if (!current()) return;
      const avatarPath = avatarId ? this.data.draftAvatarPath : '';
      this.avatarStamp = before;
      if (this.data.avatarPath && this.data.avatarPath !== avatarPath) files.remove(this.data.avatarPath);
      this.setData({ profile, avatarPath, editing: false, nicknameDraft: '', draftAvatarPath: '', draftAvatarId: null,
        profileProgress: 0, profileMessage: '资料已保存' });
    } catch (e) { if (current()) api.error(this, e); }
    finally { if (api.auth.current(before)) this.setData({ saving: false }); }
  },
  refresh() { if (this.data.saving) return; this.cancelEdit(); return this.load(); },
  avatarError() {
    if (this.data.scope !== 'customer' || !this.data.avatarPath) return;
    this.setData({ avatarPath: '', error: '头像暂时无法显示，可刷新资料重试；不影响下单。' });
  },
  login() { wx.navigateTo({ url: api.auth.loginUrl('customer', '/pages/account/index') }); },
  orders() { wx.navigateTo({ url: '/pages/orders/index' }); },
  contactShop() { return api.contactShop(); },
  logout() { api.auth.logout(); }
});
