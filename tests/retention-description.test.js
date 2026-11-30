'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('照片保留说明立即展示且不等待云扫描，连点去重，关闭/失败后可再开', () => {
  let definition, apiCalls = 0, throwModal = false, error;
  const modals = [];
  const api = { call: () => { apiCalls++; return new Promise(() => {}); }, error: (_page, e) => { error = e; } };
  vm.runInNewContext(fs.readFileSync('miniprogram/pages/admin/index.js', 'utf8'), {
    Page: value => { definition = value; },
    require: name => name.endsWith('/api') ? api : { orderView: value => value },
    wx: { showModal: options => { if (throwModal) throw Error('modal unavailable'); modals.push(options); } }
  });
  const page = { ...definition, data: { ...definition.data, isAdmin: true } };
  assert.equal(page.cleanup(), undefined);
  assert.equal(modals.length, 1); assert.equal(apiCalls, 0);
  assert.equal(modals[0].title, '照片保留说明');
  assert.match(modals[0].content, /未启用自动清理/);
  page.cleanup(); assert.equal(modals.length, 1);
  modals[0].complete(); page.cleanup(); assert.equal(modals.length, 2);
  modals[1].complete(); throwModal = true; page.cleanup(); assert.ok(error); assert.equal(page.retentionDialogOpen, false);
  throwModal = false; page.cleanup(); assert.equal(modals.length, 3);
  modals[2].complete(); page.data.isAdmin = false; page.cleanup(); assert.equal(modals.length, 3);
  assert.equal(apiCalls, 0);
});
