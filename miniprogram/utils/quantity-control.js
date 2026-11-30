// 保留输入过程中的空值；只有步进或提交才要求完整的正整数。
function inputQuantity(value) {
  if (String(value).trim() === '') return '';
  const number = Number(value); return Number.isFinite(number) ? number : '';
}
function stepQuantity(value, delta) {
  if (!Number.isSafeInteger(value) || value < 1) return 1;
  const next = value + delta;
  return Number.isSafeInteger(next) ? Math.max(1, next) : value;
}
module.exports = { inputQuantity, stepQuantity };
