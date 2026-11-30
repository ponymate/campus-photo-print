const api = require('../../utils/api'); const { orderView } = require('../../utils/view');
Page({ data: { orders: [], error: '', isAdmin: false, loading: false, hasMore: false }, onShow() { this.load(); },
  async load(more = false) {
    if (this.data.loading) return; this.setData({ loading: true });
    try { if (!await api.auth.guard(this, 'merchant', '/pages/admin/index')) return;
    const offset = more === true ? this.offset : 0;
    const rows = await api.call('merchant.orders.summary', { offset }); this.offset = offset + rows.length;
    const { rows: orders, patch } = require('../../utils/list-updates')(this.data.orders, rows.map(orderView), more === true);
    this.setData({ isAdmin: true, ...patch, hasMore: rows.length === 50, error: '', waiting: orders.filter(o => o.fulfillment === 'awaiting_review').length,
      refunds: orders.filter(o => o.refundRequest?.status === 'requested' || (o.refund && o.refund.status !== 'success')).length });
  } catch (e) { api.error(this, e); } finally { this.setData({ loading: false }); } },
  more() { this.load(true); },
  settings() { wx.navigateTo({ url: '/pages/settings/index' }); },
  finance() { wx.navigateTo({ url: '/pages/finance/index' }); },
  open(e) { wx.navigateTo({ url: `/pages/merchant-detail/index?id=${e.currentTarget.dataset.id}` }); },
  logout() { api.auth.logout(); },
  cleanup() {
    if (!this.data.isAdmin || this.retentionDialogOpen) return;
    this.retentionDialogOpen = true;
    try {
      wx.showModal({ title: '照片保留说明',
        content: '目前未启用自动清理，照片不会因订单完成或存放一定天数而自动删除。顾客提出删除需求时，请联系沟通处理。\n\n已下载到手机相册的副本，需要你自行管理。',
        showCancel: false, confirmText: '知道了', complete: () => { this.retentionDialogOpen = false; }
      });
    } catch (e) { this.retentionDialogOpen = false; api.error(this, e); }
  }
});
