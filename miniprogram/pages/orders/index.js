const api = require('../../utils/api'); const { orderView } = require('../../utils/view');
Page({ data: { orders: [], error: '', loading: false, hasMore: false }, onShow() { this.load(); },
  async load(more = false) {
    if (this.data.loading) return; this.setData({ loading: true });
    try {
      if (!await api.auth.guard(this, 'customer', '/pages/orders/index')) return;
      const offset = more === true ? this.offset : 0;
      const rows = await api.call('orders.summary', { offset }); this.offset = offset + rows.length;
      const { patch } = require('../../utils/list-updates')(this.data.orders, rows.map(orderView), more === true);
      this.setData({ ...patch, hasMore: rows.length === 50, error: '' });
    } catch (e) { api.error(this, e); } finally { this.setData({ loading: false }); }
  },
  more() { this.load(true); },
  open(e) { wx.navigateTo({ url: `/pages/detail/index?id=${e.currentTarget.dataset.id}` }); },
  home() { wx.navigateBack(); }
});
