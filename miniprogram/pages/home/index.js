const api = require('../../utils/api');
const { inputQuantity, stepQuantity } = require('../../utils/quantity-control');
Page({
  data: { n: 10, ready: false, error: '' },
  onShow() { this.resetEntry(); this.load(); },
  onHide() { this.resetEntry(); },
  onUnload() { this.resetEntry(); },
  resetEntry() { this.entryStart = 0; this.entryTaps = 0; this.entryOpening = false; },
  brandTap() {
    if (this.entryOpening) return;
    const now = Date.now();
    if (!this.entryTaps || now - this.entryStart > 3000 || now < this.entryStart) { this.entryStart = now; this.entryTaps = 0; }
    this.entryTaps++;
    if (this.entryTaps < 5) return;
    // 仅打开独立验证入口；发现手势不授予任何业务权限。
    this.entryOpening = true;
    wx.navigateTo({ url: '/pages/merchant-login/index', fail: () => {
      this.resetEntry(); this.setData({ error: '页面未能打开，请稍后重试。' });
    } });
  },
  async load() {
    try { const meta = await api.call('public.meta');
      this.setData({ meta, ready: true, error: '', priceText: meta.price ? api.money(meta.price.unitPrice) : '—',
        deliveryText: meta.price ? api.money(meta.price.deliveryFee) : '—',
        offerText: meta.price?.enabled ? `照片满${api.money(meta.price.threshold)}元，减${api.money(meta.price.reduction)}元` : '当前无满减' });
    } catch (e) { api.error(this, e); }
  },
  changeN(e) { this.setData({ n: inputQuantity(e.detail.value), error: '' }); },
  stepN(e) { this.setData({ n: stepQuantity(this.data.n, Number(e.currentTarget.dataset.delta)), error: '' }); },
  start() { if (!Number.isSafeInteger(this.data.n) || this.data.n < 1) return this.setData({ error: '请输入正整数张数' }); wx.navigateTo({ url: `/pages/compose/index?n=${this.data.n}` }); },
  orders() { wx.navigateTo({ url: '/pages/orders/index' }); },
  contactShop() { return api.contactShop(); },
  account() { wx.navigateTo({ url: '/pages/account/index' }); }
});
