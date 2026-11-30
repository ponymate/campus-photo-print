const api = require('../../utils/api');
const view = require('../../utils/finance-view');
Page({
  data: { start: '', end: '', appliedStart: '', appliedEnd: '', financeRows: [], financeSummary: null, loading: false, error: '', hasMore: false },
  onLoad() { const today = view.dateText(); this.setData({ start: today, end: today }); this.generation = 0; },
  async onShow() {
    this.hidden = false;
    if (await api.auth.guard(this, 'merchant', '/pages/finance/index')) return this.load();
  },
  onHide() { this.hidden = true; this.generation++; },
  onUnload() { this.hidden = true; this.generation++; },
  date(e) { this.setData({ [e.currentTarget.dataset.field]: e.detail.value }); },
  period(e) { const today = view.dateText(); this.setData({ start: e.currentTarget.dataset.period === 'month' ? today.slice(0, 7) + '-01' : today, end: today }); return this.load(); },
  query() { return this.load(); },
  more() { if (!this.data.loading && this.data.hasMore) return this.load(true); },
  async load(more = false) {
    if (more && this.data.loading) return;
    const start = more ? this.data.appliedStart : this.data.start, end = more ? this.data.appliedEnd : this.data.end;
    const generation = ++this.generation, before = api.auth.stamp();
    const current = () => !this.hidden && generation === this.generation && api.auth.current(before);
    if (start > end) { this.setData({ error: '开始日期不能晚于结束日期', loading: false }); return; }
    this.setData({ loading: true, error: '', ...(!more ? { financeRows: [], financeSummary: null, hasMore: false, appliedStart: '', appliedEnd: '' } : {}) });
    try {
      const result = await api.call('finance.query', { start, end, ...(more ? { asOf: this.asOf, cursor: this.cursor } : {}) });
      if (!current()) return;
      this.asOf = result.asOf; this.cursor = result.nextCursor;
      this.setData({ financeRows: (more ? this.data.financeRows : []).concat(result.rows.map(view.rowView)),
        ...(result.summary ? { financeSummary: view.summaryView(result.summary) } : {}),
        hasMore: result.hasMore, appliedStart: result.start, appliedEnd: result.end });
    } catch (e) { if (current()) this.setData({ error: api.errorMessage(e) }); }
    finally { if (current()) this.setData({ loading: false }); }
  },
  open(e) { wx.navigateTo({ url: '/pages/merchant-detail/index?id=' + e.currentTarget.dataset.id }); }
});
