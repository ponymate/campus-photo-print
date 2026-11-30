'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const path = require('node:path');

test('CloudBase实际解析到安全set适配器；嵌套/数组更新兼容且拒绝原型污染', () => {
  const sdkRequire = createRequire(path.resolve(__dirname, '../cloudfunctions/shop/node_modules/@cloudbase/database/package.json'));
  const set = sdkRequire('lodash.set'); const pkg = sdkRequire('lodash.set/package.json');
  assert.equal(pkg.name, '@campus-photo-print/safe-set');
  const doc = {}; assert.equal(set(doc, 'photos[0].quantity', 4), doc);
  set(doc, ['address', 'detail'], '测试');
  assert.deepEqual(doc, { photos: [{ quantity: 4 }], address: { detail: '测试' } });
  for (const key of ['__proto__.polluted', 'constructor.prototype.polluted', ['__proto__', 'polluted'], ['constructor', 'prototype', 'polluted']]) {
    set({}, key, true); assert.equal({}.polluted, undefined); assert.equal(Object.prototype.polluted, undefined);
  }
  assert.doesNotThrow(() => require('../cloudfunctions/shop/node_modules/wx-server-sdk'));
});
