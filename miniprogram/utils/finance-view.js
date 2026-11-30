const offset = 8 * 3600000;
function dateText(time = Date.now()) { return new Date(time + offset).toISOString().slice(0, 10); }
function timeText(time) { return new Date(time + offset).toISOString().slice(0, 19).replace('T', ' '); }
function money(value) { return (value / 100).toFixed(2); }
function summaryView(value) { return Object.fromEntries(Object.entries(value).map(([key, row]) => [key, {
  ...row, incomeText: money(row.income), refundText: money(row.refund), netText: money(row.net)
}])); }
function rowView(row) { return { ...row, shortId: row.orderId.slice(-8).toUpperCase(), timeText: timeText(row.at),
  amountText: money(row.amount), orderTotalText: money(row.orderTotal), typeText: row.kind === 'income' ? '收款' : '退款' }; }
module.exports = { dateText, timeText, summaryView, rowView };
