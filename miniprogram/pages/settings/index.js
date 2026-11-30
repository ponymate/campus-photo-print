const api = require('../../utils/api'); const { amountFromYuan } = require('../../utils/domain');
const files = require('../../utils/private-files');
Page({ data: { unitPrice: '', deliveryFee: '', threshold: '', reduction: '', enabled: false, version: null, error: '', busy: false, previews: [], wechat: '', contactVersion: 0, contactBusy: false, contactMessage: '', codePath: '', codeId: '', codeVersion: 0, codeEnabled: false, codeBusy: false, codeProgress: 0, codeMessage: '', paymentMode: '' },
  async onShow() {
    const before = api.auth.stamp(); const current = () => !this.codeClosed && api.auth.current(before);
    try {
      if (!await api.auth.guard(this, 'merchant', '/pages/settings/index') || !current()) return;
      const meta = await api.call('meta'); if (!current()) return;
      if (meta.user.role !== 'admin') throw new Error('请先验证工作台访问权限');
      this.setData({ wechat: meta.contact?.wechat || '', contactVersion: meta.contact?.version || 0 });
      const price = meta.price;
      if (price) this.setData({ unitPrice: api.money(price.unitPrice), deliveryFee: api.money(price.deliveryFee), threshold: api.money(price.threshold), reduction: api.money(price.reduction), enabled: price.enabled, version: price.version });
      await this.loadPaymentSettings(meta.mode);
    } catch (e) { if (current()) api.error(this, e); }
  },
  onUnload() { this.codeClosed = true; if (this.data.codePath) files.remove(this.data.codePath); },
  async loadPaymentSettings(mode) {
    const before = api.auth.stamp(); const value = await api.call('payment.settings');
    if (this.codeClosed || !api.auth.current(before)) return;
    this.setData({ codeId: value.codeId || '', codeVersion: value.version, codeEnabled: value.enabled, paymentMode: mode });
    if (value.codeId && !this.data.codeBusy) {
      const path = await api.downloadPaymentCode(value.codeId, 'merchant');
      if (this.codeClosed || !api.auth.current(before)) { files.remove(path); return; }
      if (this.data.codePath) files.remove(this.data.codePath); this.setData({ codePath: path });
    }
  },
  async choosePaymentCode() {
    if (this.data.codeBusy) return; const before = api.auth.stamp();
    const current = () => !this.codeClosed && api.auth.current(before);
    this.setData({ codeBusy: true, codeProgress: 0, codeMessage: '', error: '' });
    try {
      const picked = await new Promise((resolve, reject) => wx.chooseMedia({ count: 1, mediaType: ['image'], sizeType: ['original'], sourceType: ['album'], success: resolve, fail: reject }));
      if (!current() || !picked.tempFiles?.length) return;
      const result = await api.upload(picked.tempFiles[0], p => { if (current()) this.setData({ codeProgress: p }); }, 'paymentCode', { cancelled: () => !current() });
      if (!current()) return;
      const value = await api.call('payment.settingsSave', { codeId: result.paymentCodeId, version: this.data.codeVersion, enabled: true });
      if (!current()) return;
      this.setData({ codeId: value.codeId, codeVersion: value.version, codeEnabled: value.enabled, codeMessage: this.data.paymentMode === 'manual' ? '收款码已保存并启用，新订单可付款。请核对图片及收款人，并逐笔核实到账。' : '收款码已保存。人工收款模式尚未开启，顾客暂时不能付款。' });
      const path = await api.downloadPaymentCode(value.codeId, 'merchant');
      if (!current()) { files.remove(path); return; }
      if (this.data.codePath) files.remove(this.data.codePath); this.setData({ codePath: path });
    } catch (e) { if (current() && !/cancel/i.test(e.errMsg || '')) api.error(this, e); }
    finally { if (current()) this.setData({ codeBusy: false }); }
  },
  async togglePaymentCode() {
    if (this.data.codeBusy || !this.data.codeId) return; const before = api.auth.stamp(); this.setData({ codeBusy: true, error: '' });
    try { const value = await api.call('payment.settingsSave', { codeId: this.data.codeId, version: this.data.codeVersion, enabled: !this.data.codeEnabled });
      if (!this.codeClosed && api.auth.current(before)) this.setData({ codeEnabled: value.enabled, codeVersion: value.version, codeMessage: value.enabled ? '收款码已恢复，收款功能仍以实际开通状态为准。' : '已停止展示收款码；已经收到的款项仍需核对处理。' });
    } catch (e) { if (!this.codeClosed && api.auth.current(before)) api.error(this, e); }
    finally { if (!this.codeClosed && api.auth.current(before)) this.setData({ codeBusy: false }); }
  },
  field(e) { this.setData({ [e.currentTarget.dataset.field]: e.detail.value }); },
  toggle(e) { this.setData({ enabled: e.detail.value }); },
  async saveContact() {
    if (this.data.contactBusy) return; const before = api.auth.stamp();
    this.setData({ contactBusy: true, contactMessage: '', error: '' });
    try { const value = await api.call('contact.save', { wechat: this.data.wechat, version: this.data.contactVersion });
      if (api.auth.current(before)) this.setData({ wechat: value.wechat, contactVersion: value.version, contactMessage: value.wechat ? '联系微信已保存，顾客可查看并复制。' : '已隐藏联系微信。' });
    } catch (e) { if (api.auth.current(before)) api.error(this, e); }
    finally { if (api.auth.current(before)) this.setData({ contactBusy: false }); }
  },
  async save() { this.setData({ busy: true, error: '' }); try {
    const price = await api.call('price.save', { unitPrice: amountFromYuan(this.data.unitPrice), deliveryFee: amountFromYuan(this.data.deliveryFee),
      threshold: amountFromYuan(this.data.threshold), reduction: amountFromYuan(this.data.reduction), enabled: this.data.enabled, version: this.data.version });
    this.setData({ version: price.version }); wx.showToast({ title: '价格已保存' });
    const previews = await Promise.all([1, 9, 10, 12, 20].map(async n => { const q = await api.call('quote', { n }); return { n, total: api.money(q.total) }; })); this.setData({ previews });
  } catch (e) { api.error(this, e); } finally { this.setData({ busy: false }); } }
});
