'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const { allocation, validateAllocation, quote, validatePrice, amountFromYuan } = require('../cloudfunctions/shop/lib/domain');

test('A01/A02/A07: 份数计价与文件数量无关，4/3/3等于十份', () => {
  const three = [4, 3, 3].map((quantity, i) => ({ photoId: String(i), quantity }));
  const ten = Array.from({ length: 10 }, (_, i) => ({ photoId: String(i), quantity: 1 }));
  validateAllocation(10, three); validateAllocation(10, ten);
  assert.equal(allocation(10, three).remaining, 0);
});
test('A03/A04: 拒绝不足、超额、非法份数、重复照片和无照片', () => {
  for (const quantity of [0, -1, 1.5, 9, 11, NaN]) assert.throws(() => validateAllocation(10, [{ photoId: 'p', quantity }]));
  assert.throws(() => validateAllocation(10, []));
  assert.throws(() => validateAllocation(2, [{ photoId: 'p', quantity: 1 }, { photoId: 'p', quantity: 1 }]));
  assert.throws(() => validateAllocation(0, [{ photoId: 'p', quantity: 1 }]));
});
test('A05/A18: 删除重算；调小N不静默重分配', () => {
  const photos = [{ quantity: 4 }, { quantity: 3 }]; const state = allocation(10, photos);
  assert.deepEqual(state, { allocated: 7, remaining: 3, valid: false });
  assert.equal(allocation(2, photos).valid, false); assert.deepEqual(photos.map(p => p.quantity), [4, 3]);
});
test('A17: 900+配送200未达1000门槛，1000减100一次，2000仍只减100', () => {
  const price = { ...validatePrice({ unitPrice: 100, deliveryFee: 200, threshold: 1000, reduction: 100, enabled: true }), version: 1 };
  assert.equal(quote(9, price).total, 1100); assert.equal(quote(10, price).total, 1100);
  assert.equal(quote(20, price).total, 2100); assert.equal(quote(20, price).discount, 100);
  assert.equal(quote(10, { ...price, enabled: false }).total, 1200);
  assert.equal(amountFromYuan('10.80'), 1080); assert.throws(() => amountFromYuan('1.001'));
});
