'use strict';

class BusinessError extends Error {
  constructor(code, message, details) { super(message); this.code = code; this.details = details; }
}
function requireThat(ok, code, message, details) {
  if (!ok) throw new BusinessError(code, message, details);
}
function integer(value, label, minimum = 0) {
  requireThat(Number.isSafeInteger(value) && value >= minimum, 'INVALID_INPUT', `${label}必须为不小于${minimum}的整数`);
  return value;
}
function amountFromYuan(value) {
  const input = String(value).trim();
  requireThat(/^\d+(\.\d{1,2})?$/.test(input), 'INVALID_INPUT', '金额最多两位小数');
  const [yuan, cents = ''] = input.split('.');
  return integer(Number(yuan) * 100 + Number(cents.padEnd(2, '0')), '金额');
}
function allocation(n, photos) {
  const total = photos.reduce((sum, photo) => sum + Number(photo.quantity), 0);
  return { allocated: total, remaining: n - total,
    valid: Number.isSafeInteger(n) && n > 0 && photos.length > 0 && photos.length <= n &&
      photos.every(p => Number.isSafeInteger(p.quantity) && p.quantity >= 1 && p.status !== 'failed' && p.status !== 'uploading') && total === n };
}
function validateAllocation(n, photos) {
  integer(n, '购买张数', 1);
  requireThat(Array.isArray(photos) && photos.length > 0 && photos.length <= n, 'INVALID_ALLOCATION', '请上传1至N张照片');
  photos.forEach(p => { requireThat(typeof p.photoId === 'string' && p.photoId.length > 0, 'INVALID_INPUT', '照片标识缺失'); integer(p.quantity, '每张照片份数', 1); });
  requireThat(new Set(photos.map(p => p.photoId)).size === photos.length, 'INVALID_ALLOCATION', '同一照片请调整份数，不要重复引用');
  requireThat(allocation(n, photos).valid, 'INVALID_ALLOCATION', '照片份数合计必须等于购买张数');
}
function validatePrice(input) {
  const p = { unitPrice: integer(input.unitPrice, '单价（分）', 1), deliveryFee: integer(input.deliveryFee, '配送费（分）'),
    threshold: integer(input.threshold, '满减门槛（分）', 1), reduction: integer(input.reduction, '减免金额（分）'), enabled: input.enabled === true };
  requireThat(p.reduction < p.threshold, 'INVALID_PRICE', '减免金额须小于门槛，避免出现零元或负数订单');
  return p;
}
function quote(n, price) {
  integer(n, '购买张数', 1);
  requireThat(price, 'PRICE_NOT_CONFIGURED', '商家尚未设置价格');
  const subtotal = integer(n * price.unitPrice, '打印金额', 1);
  const discount = price.enabled && subtotal >= price.threshold ? price.reduction : 0;
  return { version: price.version, n, unitPrice: price.unitPrice, threshold: price.threshold, reduction: price.reduction,
    enabled: price.enabled, subtotal, discount, printing: subtotal - discount, deliveryFee: price.deliveryFee,
    total: integer(subtotal - discount + price.deliveryFee, '应付金额', 1), rule: 'PHOTO_SUBTOTAL_SINGLE_REDUCTION' };
}
const labels = { unpaid: '待支付', awaiting_review: '待商家审核', accepted: '已接单', printing: '打印中', ready: '待交付',
  completed: '已完成', rejected: '未接单', cancelled: '已取消', paid: '支付成功', pending: '待处理', processing: '处理中',
  success: '已退款', failed: '失败，需处理', requested: '申请待审核', approved: '审核通过', denied: '审核不通过', exception: '特殊情况，待人工处理' };
module.exports = { BusinessError, requireThat, integer, amountFromYuan, allocation, validateAllocation, validatePrice, quote, labels };
