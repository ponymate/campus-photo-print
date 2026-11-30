const api = require('../../utils/api');
const { allocation } = require('../../utils/domain');
const { inputQuantity, stepQuantity } = require('../../utils/quantity-control');
Page({
  data: { n: 1, photos: [], allocated: 0, remaining: 1, canIncreasePhoto: true, quantityHint: '', valid: false, error: '', busy: false, consent: false, consentError: '', recipient: '', contact: '', detail: '', quote: null, keepScreen: false },
  onLoad(query) { this.unloaded = false; this.setData({ n: Number(query.n) || 1 }); this.submissionKey = api.key(); this.recalculate(); this.loadQuote(); },
  onShow() { this.screen(); return api.auth.guard(this, 'customer', `/pages/compose/index?n=${this.data.n}`); },
  onUnload() { this.unloaded = true; this.screen(); },
  screen() { wx.setKeepScreenOn?.({ keepScreenOn: Boolean(!this.unloaded && this.data.keepScreen && this.data.photos.some(p => p.status === 'uploading')), fail: () => { if (!this.unloaded) this.setData({ keepScreen: false }); } }); },
  keepScreen(e) { this.setData({ keepScreen: e.detail.value }); this.screen(); },
  recalculate() {
    const info = allocation(this.data.n, this.data.photos);
    const validN = Number.isSafeInteger(this.data.n) && this.data.n > 0;
    const editable = this.data.photos.every(p => p.quantity === '' || (Number.isSafeInteger(p.quantity) && p.quantity > 0));
    const canIncreasePhoto = validN && editable && Number.isSafeInteger(info.remaining) && info.remaining > 0;
    const quantityHint = !validN ? '请先填写有效的购买总张数。' : !editable ? '请将每张照片的份数填写为正整数。'
      : info.remaining < 0 ? `已超出${-info.remaining}张，请减少照片份数或增加购买总张数。`
      : info.remaining === 0 ? '份数已分配完，请先减少其他照片份数，或增加购买总张数。' : '';
    this.setData({ ...info, canIncreasePhoto, quantityHint, valid: info.valid && this.data.photos.every(p => p.status === 'ready') });
  },
  async loadQuote() { const generation = this.quoteGeneration = (this.quoteGeneration || 0) + 1; try { const q = await api.call('quote', { n: this.data.n }); if (generation !== this.quoteGeneration || q.n !== this.data.n) return; this.setData({ quote: q, totalText: api.money(q.total), subtotalText: api.money(q.subtotal), discountText: api.money(q.discount), deliveryText: api.money(q.deliveryFee) }); } catch (e) { if (generation === this.quoteGeneration) api.error(this, e); } },
  setN(n) { if (this.data.busy || n === this.data.n) return; this.setData({ n, quote: null, error: '' }); this.submissionKey = api.key(); this.recalculate(); if (Number.isSafeInteger(n) && n > 0) this.loadQuote(); },
  editN(e) { this.setN(inputQuantity(e.detail.value)); },
  stepN(e) { this.setN(stepQuantity(this.data.n, Number(e.currentTarget.dataset.delta))); },
  field(e) { this.setData({ [e.currentTarget.dataset.field]: e.detail.value }); this.submissionKey = api.key(); },
  consent(e) { const consent = e.detail.value.includes('yes'); const clearError = consent && this.data.error === this.data.consentError;
    this.setData({ consent, ...(consent ? { consentError: '' } : {}), ...(clearError ? { error: '' } : {}) }); },
  setQuantity(index, quantity) { if (this.data.busy || !this.data.photos[index]) return; const photos = this.data.photos.map((p, i) => i === index ? { ...p, quantity } : p); this.setData({ photos, error: '' }); this.submissionKey = api.key(); this.recalculate(); },
  quantity(e) { this.setQuantity(Number(e.currentTarget.dataset.index), inputQuantity(e.detail.value)); },
  stepPhoto(e) {
    if (this.data.busy) return;
    const index = Number(e.currentTarget.dataset.index), delta = Number(e.currentTarget.dataset.delta);
    const photo = this.data.photos[index]; if (!photo || ![-1, 1].includes(delta)) return;
    const quantity = stepQuantity(photo.quantity, delta);
    if (delta > 0) {
      this.recalculate();
      const next = allocation(this.data.n, this.data.photos.map((p, i) => i === index ? { ...p, quantity } : p));
      if (!this.data.canIncreasePhoto || !Number.isSafeInteger(next.remaining) || next.remaining < 0) return;
    }
    this.setQuantity(index, quantity);
  },
  feedback(message, consent = false) {
    this.setData({ error: message, ...(consent ? { consentError: message } : {}) });
    wx.showModal({ title: consent ? '请先阅读照片用途说明' : '请检查填写内容', content: message, showCancel: false });
  },
  remove(e) { this.setData({ photos: this.data.photos.filter((_, i) => i !== Number(e.currentTarget.dataset.index)) }); this.submissionKey = api.key(); this.recalculate(); },
  async choose() {
    if (this.data.busy) return;
    if (!await api.auth.guard(this, 'customer', `/pages/compose/index?n=${this.data.n}`)) return;
    const before = api.auth.stamp();
    if (!this.data.consent) return this.feedback('请阅读并勾选“我已阅读照片用途说明”，勾选后即可添加照片。', true);
    if (!Number.isSafeInteger(this.data.n) || this.data.n < 1) return this.feedback('购买总张数必须是大于0的整数，请先填写正确张数。');
    const remaining = Math.min(this.data.n - this.data.photos.length, this.data.remaining);
    if (!Number.isSafeInteger(remaining)) return this.feedback('请先将每张照片的打印份数填写为正整数。');
    if (remaining <= 0) return this.feedback('没有剩余额度，请先减少已有照片份数或删除照片。');
    this.setData({ error: '' });
    try {
      const result = await new Promise((resolve, reject) => wx.chooseMedia({ count: Math.min(9, remaining), mediaType: ['image'], sizeType: ['original'], sourceType: ['album', 'camera'], success: resolve, fail: reject }));
      const pending = [];
      for (const file of result.tempFiles) {
        if (!api.auth.current(before)) return;
        if (this.data.photos.length >= this.data.n || this.data.remaining <= 0) break;
        const item = { localKey: api.key(), localPath: file.tempFilePath, quantity: 1, status: 'uploading', progress: 0, sourceFile: file };
        this.setData({ photos: [...this.data.photos, item] }); this.recalculate(); pending.push(this.uploadOne(item.localKey, file));
      }
      await Promise.all(pending); // 上传器限制并发，单张失败由该行处理，不阻断其他原图。
    } catch (e) { if (!String(e.errMsg).includes('cancel')) api.error(this, e); }
  },
  updateItem(key, patch) {
    const index = this.data.photos.findIndex(p => p.localKey === key); if (index < 0) return;
    const changed = Object.entries(patch).filter(([field, value]) => this.data.photos[index][field] !== value);
    if (!changed.length) return;
    this.setData(Object.fromEntries(changed.map(([field, value]) => [`photos[${index}].${field}`, value])));
    if (changed.some(([field]) => ['status', 'quantity'].includes(field))) this.recalculate();
  },
  async uploadOne(key, file) {
    this.uploadingKeys ||= new Set(); if (this.uploadingKeys.has(key)) return; this.uploadingKeys.add(key);
    const before = api.auth.stamp();
    const current = () => !this.unloaded && api.auth.current(before) && this.data.photos.some(p => p.localKey === key);
    this.updateItem(key, { status: 'uploading', progress: 0 });
    this.screen();
    try { const result = await api.upload(file, progress => { if (current()) this.updateItem(key, { progress }); }, 'photo', { cancelled: () => !current(), phase: phase => { if (current()) this.updateItem(key, { phase }); } }); if (current()) this.updateItem(key, { photoId: result.photoId, status: 'ready', progress: 100, phase: '' }); }
    catch (e) { if (current() && e.code !== 'SESSION_CHANGED') this.updateItem(key, { status: 'failed', failure: api.errorMessage(e), phase: '' }); }
    finally { this.uploadingKeys.delete(key); this.screen(); }
  },
  retry(e) { const p = this.data.photos[Number(e.currentTarget.dataset.index)]; if (p?.status === 'failed') return this.uploadOne(p.localKey, p.sourceFile); },
  retryFailed() { return Promise.all(this.data.photos.filter(p => p.status === 'failed').map(p => this.uploadOne(p.localKey, p.sourceFile))); },
  async submit() {
    if (this.data.busy) return;
    const { n, photos, consent, quote } = this.data;
    if (!Number.isSafeInteger(n) || n < 1) return this.feedback('购买总张数必须是大于0的整数，请修改后再提交。');
    if (!consent) return this.feedback('请阅读并勾选“我已阅读照片用途说明”，勾选后即可继续。', true);
    if (!photos.length) return this.feedback('请先添加至少一张照片，并设置打印份数。');
    const invalidIndex = photos.findIndex(p => !Number.isSafeInteger(p.quantity) || p.quantity < 1);
    if (invalidIndex >= 0) return this.feedback(`照片${invalidIndex + 1}的打印份数必须是大于0的整数，请修改后再提交。`);
    const info = allocation(n, photos);
    if (info.remaining !== 0) return this.feedback(`购买了${n}张，当前分配${info.allocated}张，${info.remaining > 0 ? '还差' : '超出'}${Math.abs(info.remaining)}张。请调整照片份数后再提交。`);
    if (photos.some(p => p.status === 'failed')) return this.feedback('有照片上传失败，请重试上传或删除失败照片后重新分配份数。');
    if (!info.valid || photos.some(p => p.status !== 'ready')) return this.feedback('照片还未全部上传完成，请等待上传完成后再提交。');
    if (!quote || quote.n !== n) return this.feedback('当前价格尚未加载完成，请稍后重试；仍未显示时可重新进入页面。');
    this.setData({ busy: true, error: '' });
    try {
      const order = await api.call('order.create', { key: this.submissionKey, n: this.data.n, photos: this.data.photos.map(p => ({ photoId: p.photoId, quantity: p.quantity })),
        priceVersion: this.data.quote.version, quotedTotal: this.data.quote.total, address: { recipient: this.data.recipient, contact: this.data.contact, detail: this.data.detail } });
      try { await api.pay(order.id); } catch (e) { wx.showModal({ title: '订单已保存，付款未确认', content: e.message || e.errMsg, showCancel: false }); }
      wx.redirectTo({ url: `/pages/detail/index?id=${order.id}` });
    } catch (e) {
      if (e.code === 'PRICE_CHANGED') { await this.loadQuote(); this.submissionKey = api.key(); e.message = '价格已更新，请核对新明细，再点击提交确认'; }
      api.error(this, e);
    } finally { this.setData({ busy: false }); }
  }
});
