const api = require('./api'); const { orderView } = require('./view');
const privateFiles = require('./private-files');
module.exports = scope => ({
  data: { paymentCodePath: '', paymentCodeBusy: false, paymentCodeError: '', receivedAmount: '', returnedAmount: '', order: null, error: '', busy: false, urls: {}, photoStates: {}, activePhoto: '', photoProgress: 0, photoPhase: '', photoAction: '', photoMessage: '', albumPermission: false, reason: '', refundAmount: '', refundKind: 'ordinary', batchBusy: false, batchDone: 0, batchFailed: 0, batchTotal: 0, keepScreen: false },
  onLoad(query) { this.orderId = query.id; this.unloaded = false; this.previewLimit = 4; },
  onShow() { this.hidden = false; this.screen(); if (!this.data.activePhoto && !this.data.batchBusy) return this.load(); },
  clearPreviews() { if (this.data.paymentCodePath) privateFiles.remove(this.data.paymentCodePath); this.setData({ paymentCodePath: '', paymentCodeBusy: false, paymentCodeError: '', receivedAmount: '', returnedAmount: '' }); for (const file of [...Object.values(this.data.urls), ...Object.values(this.originals || {})]) if (file) privateFiles.remove(file); this.originals = {}; this.setData({ urls: {}, photoStates: {}, activePhoto: '', photoMessage: '' }); },
  onHide() {
    this.hidden = true; this.loadGeneration = (this.loadGeneration || 0) + 1;
    this.setData({ previewLoading: false, photoStates: Object.fromEntries(Object.entries(this.data.photoStates).map(([id, state]) => [id, { ...state, loading: false }])) });
  },
  onUnload() { this.unloaded = true; this.stopPhoto(); this.loadGeneration = (this.loadGeneration || 0) + 1; this.clearPreviews(); },
  screen() { wx.setKeepScreenOn?.({ keepScreenOn: Boolean(!this.unloaded && this.data.keepScreen && (this.data.activePhoto || this.data.batchBusy)), fail: () => { if (!this.unloaded) this.setData({ keepScreen: false }); } }); },
  keepScreen(e) { this.setData({ keepScreen: e.detail.value }); this.screen(); },
  async load() {
    if (this.unloaded) return;
    const generation = this.loadGeneration = (this.loadGeneration || 0) + 1;
    try {
      const merchant = scope === 'merchant';
      if (!await api.auth.guard(this, scope, `/pages/${merchant ? 'merchant-detail' : 'detail'}/index?id=${this.orderId}`)) return;
      if (generation !== this.loadGeneration) return;
      const before = api.auth.stamp();
      if (!this.previewStamp || !api.auth.current(this.previewStamp)) this.clearPreviews();
      this.previewStamp = before;
      const { order, meta } = await api.call(merchant ? 'merchant.order.view' : 'order.view', { orderId: this.orderId });
      if (!api.auth.current(before) || generation !== this.loadGeneration) return;
      this.setData({ order: orderView(order), meta, error: '', refundAmount: api.money(order.price.total), previewLoading: false, previewRemaining: Math.max(0, order.photos.length - this.previewLimit) });
      if (!merchant && order.payment.mode === 'manual' && order.payment.status === 'unpaid') this.loadPaymentCode();
      await this.loadPreviews();
    } catch (e) { if (generation === this.loadGeneration) api.error(this, e); }
  },
  async loadPreviews(more = false) {
    if (this.unloaded || this.hidden || this.data.previewLoading || !this.data.order || this.data.activePhoto || this.data.batchBusy) return;
    if (more) this.previewLimit += 4;
    const generation = this.loadGeneration, before = api.auth.stamp(), photos = this.data.order.photos.slice(0, this.previewLimit);
    const current = () => !this.unloaded && !this.hidden && generation === this.loadGeneration && api.auth.current(before);
    this.setData({ previewLoading: true, previewRemaining: Math.max(0, this.data.order.photos.length - this.previewLimit) });
    let next = 0;
    const worker = async () => { while (next < photos.length && current() && !this.data.activePhoto && !this.data.batchBusy) {
      const p = photos[next++]; if (!this.data.urls[p.photoId] && !this.data.photoStates[p.photoId]?.loading) await this.loadPhoto(p.photoId, generation, before);
    } };
    try { await Promise.all([worker(), worker()]); } finally { if (current()) this.setData({ previewLoading: false }); }
  },
  morePreviews() { return this.loadPreviews(true); },
  photoState(id, patch) { this.setData({ photoStates: { ...this.data.photoStates, [id]: { ...this.data.photoStates[id], ...patch } } }); },
  async loadPhoto(id, generation = this.loadGeneration, before = api.auth.stamp()) {
    if (this.unloaded || this.hidden) return;
    this.photoState(id, { loading: true, error: '' });
    try {
      const file = await api.previewPhoto(id, scope);
      if (!api.auth.current(before) || generation !== this.loadGeneration) { privateFiles.remove(file); return; }
      this.setData({ urls: { ...this.data.urls, [id]: file } }); this.photoState(id, { loading: false });
    } catch (e) { if (api.auth.current(before) && generation === this.loadGeneration) this.photoState(id, { loading: false, error: api.errorMessage(e) }); }
  },
  retryPhoto(e) { const id = e.currentTarget.dataset.id; if (!this.data.photoStates[id]?.loading && this.data.order?.photos.some(p => p.photoId === id)) return this.loadPhoto(id); },
  imageError(e) { const id = e.currentTarget.dataset.id; privateFiles.remove(this.data.urls[id]); this.setData({ urls: { ...this.data.urls, [id]: '' } }); this.photoState(id, { loading: false, error: '预览未显示，请重试或直接保存原图。' }); },
  stopPhoto() { this.operationVersion = (this.operationVersion || 0) + 1; this.batchVersion = (this.batchVersion || 0) + 1; this.setData({ activePhoto: '', photoProgress: 0, batchBusy: false, photoPhase: '' }); this.screen(); },
  async original(id, current) {
    this.originals ||= {};
    if (this.originals[id]) {
      await api.photoInfo(id, scope); if (!current()) throw api.auth.staleError();
      try { wx.getFileSystemManager().accessSync(this.originals[id]); return this.originals[id]; } catch (_) { delete this.originals[id]; }
    }
    const file = await api.download(id, scope, { cancelled: () => !current(),
      phase: photoPhase => { if (current() && this.data.photoPhase !== photoPhase) this.setData({ photoPhase }); },
      progress: photoProgress => { if (current() && this.data.photoProgress !== photoProgress) this.setData({ photoProgress }); } });
    if (!current()) { privateFiles.remove(file); throw api.auth.staleError(); }
    this.originals[id] = file; return file;
  },
  async photoOperation(e, saving, batch = false) {
    if (this.unloaded || this.data.activePhoto || (this.data.batchBusy && !batch)) return;
    const id = e.currentTarget.dataset.id;
    if (!this.data.order?.photos.some(p => p.photoId === id) || (saving && this.data.meta?.user.role !== 'admin')) return;
    const before = api.auth.stamp(), version = this.operationVersion = (this.operationVersion || 0) + 1;
    const current = () => !this.unloaded && api.auth.current(before) && version === this.operationVersion;
    this.setData({ activePhoto: id, photoProgress: 0, photoPhase: saving ? '确认相册权限…' : '确认读取权限…', photoAction: saving ? '保存' : '查看', photoMessage: '', albumPermission: false }); this.screen();
    try {
      if (saving) {
        const setting = await new Promise((resolve, reject) => wx.getSetting({ success: resolve, fail: reject }));
        if (!current()) return;
        if (setting.authSetting['scope.writePhotosAlbum'] !== true) {
          try { await new Promise((resolve, reject) => wx.authorize({ scope: 'scope.writePhotosAlbum', success: resolve, fail: reject })); }
          catch (_) { throw Object.assign(new Error('尚未获得相册权限，请在设置中允许保存到相册后重试。'), { code: 'ALBUM_PERMISSION' }); }
        }
      }
      if (!current()) return;
      const filePath = await this.original(id, current); if (!current()) return;
      await api.waitTransfer?.(() => { if (!current()) throw api.auth.staleError(); }, photoPhase => { if (current()) this.setData({ photoPhase }); });
      if (!current()) return;
      if (!saving) {
        await new Promise((resolve, reject) => wx.previewImage({ current: filePath, urls: [filePath], showmenu: false, success: resolve, fail: reject }));
      } else {
        this.setData({ photoPhase: '正在保存到相册…' });
        await new Promise((resolve, reject) => wx.saveImageToPhotosAlbum({ filePath, success: resolve, fail: error => {
          const denied = /auth|denied|permission/i.test(String(error.errMsg || ''));
          reject(Object.assign(new Error(denied ? '相册权限未开启，请打开设置后重试。' : '未能保存到相册，请检查手机空间及图片格式后重试。'), { code: denied ? 'ALBUM_PERMISSION' : 'ALBUM_SAVE_FAILED' }));
        } }));
        if (current()) { this.photoState(id, { saved: true, saveError: '' }); this.setData({ photoMessage: '原图已保存，请按照片序号核对打印份数。' }); if (!batch) wx.showToast({ title: '原图已保存', icon: 'success' }); }
      }
      return true;
    } catch (error) { if (current()) { this.photoState(id, { saveError: api.errorMessage(error) }); this.setData({ photoMessage: error.code === 'DOWNLOAD_CANCELLED' ? '' : api.errorMessage(error), albumPermission: error.code === 'ALBUM_PERMISSION' }); } return false; }
    finally { if (batch && this.originals?.[id]) { privateFiles.remove(this.originals[id]); delete this.originals[id]; } if (version === this.operationVersion) this.setData({ activePhoto: '' }); this.screen(); }
  },
  async saveAll() {
    if (scope !== 'merchant' || this.data.meta?.user.role !== 'admin' || this.unloaded || this.data.activePhoto || this.data.batchBusy) return;
    const items = this.data.order.photos.filter(p => !this.data.photoStates[p.photoId]?.saved), before = api.auth.stamp(), version = this.batchVersion = (this.batchVersion || 0) + 1;
    this.setData({ batchBusy: true, batchTotal: items.length, batchDone: 0, batchFailed: 0, photoMessage: '', albumPermission: false, photoAction: '保存' }); this.screen();
    const current = () => !this.unloaded && api.auth.current(before) && version === this.batchVersion;
    const guard = () => { if (!current()) throw api.auth.staleError(); };
    try {
      if (!items.length) return;
      const setting = await new Promise((resolve, reject) => wx.getSetting({ success: resolve, fail: reject })); guard();
      if (setting.authSetting['scope.writePhotosAlbum'] !== true) {
        try { await new Promise((resolve, reject) => wx.authorize({ scope: 'scope.writePhotosAlbum', success: resolve, fail: reject })); }
        catch (_) { throw Object.assign(new Error('尚未获得相册权限，请在设置中允许保存到相册后重试。'), { code: 'ALBUM_PERMISSION' }); }
      }
      guard();
      await require('./batch-download').run({ items, current,
        active: (p, state) => {
          if (!current()) return;
          const patch = { activePhoto: p.photoId, photoProgress: state.progress, photoPhase: state.phase };
          for (const k of Object.keys(patch)) if (this.data[k] === patch[k]) delete patch[k];
          if (Object.keys(patch).length) this.setData(patch);
        },
        download: (p, valid, update) => api.download(p.photoId, scope, { cancelled: () => !valid(),
          phase: phase => update({ phase }), progress: progress => update({ progress }) }),
        save: async (p, filePath, valid) => {
          const ready = () => { guard(); if (!valid()) throw api.auth.staleError(); };
          await api.waitTransfer?.(ready, photoPhase => { if (current()) this.setData({ photoPhase }); }); ready();
          // 原图可能提前读完，落相册前重新核对当前会话和照片权限。
          await api.photoInfo(p.photoId, scope); ready();
          this.setData({ photoPhase: '正在保存到相册…' });
          await new Promise((resolve, reject) => wx.saveImageToPhotosAlbum({ filePath, success: resolve, fail: error => {
            const denied = /auth|denied|permission/i.test(String(error.errMsg || ''));
            reject(Object.assign(new Error(denied ? '相册权限未开启，请打开设置后重试。' : '未能保存到相册，请检查手机空间及图片格式后重试。'), { code: denied ? 'ALBUM_PERMISSION' : 'ALBUM_SAVE_FAILED' }));
          } }));
        },
        cleanup: file => privateFiles.remove(file),
        result: (p, error) => {
          if (!current()) return;
          this.photoState(p.photoId, error ? { saveError: api.errorMessage(error) } : { saved: true, saveError: '' });
          this.setData(error ? { batchFailed: this.data.batchFailed + 1, albumPermission: error.code === 'ALBUM_PERMISSION' } : { batchDone: this.data.batchDone + 1 });
        },
      });
    } catch (e) { if (current()) this.setData({ photoMessage: api.errorMessage(e), albumPermission: e.code === 'ALBUM_PERMISSION' }); }
    finally { if (current()) this.setData({ activePhoto: '', batchBusy: false, photoMessage: this.data.photoMessage || (this.data.albumPermission ? '相册权限已关闭，请允许后重试。' : `本次已保存 ${this.data.batchDone} 张，失败 ${this.data.batchFailed} 张。再次批量保存会跳过本页已成功的照片。`) }); this.screen(); }
  },
  contactShop() { return api.contactShop(); },
  preview(e) { return this.photoOperation(e, false); },
  save(e) { return this.photoOperation(e, true); },
  openAlbumSettings() { const before = api.auth.stamp(); wx.openSetting({ success: result => { if (api.auth.current(before)) this.setData({ albumPermission: !result.authSetting['scope.writePhotosAlbum'], photoMessage: result.authSetting['scope.writePhotosAlbum'] ? '已开启相册权限，请再次点击保存原图。' : '相册权限尚未开启，可稍后再试。' }); } }); },
  field(e) { this.setData({ [e.currentTarget.dataset.field]: e.detail.value }); },
  async run(operation) { if (this.data.busy) return; const before = api.auth.stamp(); const current = () => !this.unloaded && api.auth.current(before); this.setData({ busy: true, error: '' }); try { await operation(); if (current()) await this.load(); } catch (e) { if (current()) api.error(this, e); } finally { if (current()) this.setData({ busy: false }); } },
  async loadPaymentCode() {
    if (this.data.paymentCodeBusy || this.unloaded) return; const before = api.auth.stamp();
    const current = () => !this.unloaded && api.auth.current(before);
    if (this.data.paymentCodePath) privateFiles.remove(this.data.paymentCodePath);
    this.setData({ paymentCodeBusy: true, paymentCodePath: '', paymentCodeError: '' });
    try { const intent = await api.call('payment.intent', { orderId: this.orderId });
      if (!current() || intent.mode !== 'manual') return;
      const path = await api.downloadPaymentCode(intent.codeId, 'customer', this.orderId);
      if (!current() || this.data.order?.payment.status !== 'unpaid') { privateFiles.remove(path); return; } this.setData({ paymentCodePath: path });
    } catch (e) { if (current()) this.setData({ paymentCodeError: api.errorMessage(e) }); }
    finally { if (current()) this.setData({ paymentCodeBusy: false }); }
  },
  viewPaymentCode() { if (this.data.paymentCodePath) wx.previewImage({ current: this.data.paymentCodePath, urls: [this.data.paymentCodePath] }); },
  reportPayment() { return this.run(async () => {
    const before = api.auth.stamp();
    if (!await api.confirm('提交到账核实', '请确认已完成付款。提交后店铺会核对账单，不会自动标记付款成功。')) return;
    if (this.unloaded || !api.auth.current(before)) return;
    await api.call('payment.report', { orderId: this.orderId });
  }); },
  confirmManualPayment() { return this.recordManual(false); },
  confirmManualRefund() { return this.recordManual(true); },
  fillReceivedAmount() { if (!this.data.busy && this.data.order) this.setData({ receivedAmount: api.money(this.data.order.price.total) }); },
  fillReturnedAmount() { if (!this.data.busy && this.data.order?.refund) this.setData({ returnedAmount: api.money(this.data.order.refund.amount) }); },
  recordManual(refund) { return this.run(async () => {
    const before = api.auth.stamp();
    const amount = require('./domain').amountFromYuan(refund ? this.data.returnedAmount : this.data.receivedAmount);
    if (!await api.confirm(refund ? '记录实际退款' : '确认实际到账', refund ? '请确认已在原收款渠道实际退回款项，并核对退款金额。确认后保存退款记录。' : '请核对微信账单中的付款人、时间和金额，确认这笔款项对应当前订单。确认后保存收款记录。')) return;
    if (this.unloaded || !api.auth.current(before)) return;
    await api.call(refund ? 'refund.manualConfirm' : 'payment.manualConfirm', { orderId: this.orderId, amount, verified: true });
    if (!this.unloaded && api.auth.current(before)) this.setData({ receivedAmount: '', returnedAmount: '' });
  }); },
  pay() { this.run(() => api.pay(this.orderId)); },
  queryPayment() { this.run(() => api.call('payment.query', { orderId: this.orderId })); },
  decide(e) { const accept = e.currentTarget.dataset.accept === 'yes'; this.run(async () => {
    if (!accept && !(await api.confirm('确认不接单', '拒单原因会给顾客看到，同时建立退款待办。'))) return;
    await api.call('order.decide', { orderId: this.orderId, accept, reason: this.data.reason });
  }); },
  progress(e) { const next = e.currentTarget.dataset.next; this.run(async () => {
    if (!(await api.confirm('确认更新进度', next === 'ready' ? '请核对所有照片、份数及实物；确认后记为打印完成。' : '请按实际操作更新，状态不会触发自动打印。'))) return;
    await api.call('order.progress', { orderId: this.orderId, next });
  }); },
  requestRefund(e) { this.run(() => api.call('refund.request', { orderId: this.orderId, reason: this.data.reason, kind: e.currentTarget.dataset.kind || 'ordinary' })); },
  review(e) { this.run(async () => {
    const approve = e.currentTarget.dataset.approve === 'yes';
    await api.call('refund.review', { orderId: this.orderId, approve, reason: this.data.reason, amount: approve ? this.data.order.price.total : undefined });
  }); },
  refundAction(e) { this.run(async () => {
    const status = e.currentTarget.dataset.status;
    await api.call(this.data.meta.mode === 'mock' ? 'refund.mock' : status === 'query' ? 'refund.query' : 'refund.execute', { orderId: this.orderId, status });
  }); },
});
