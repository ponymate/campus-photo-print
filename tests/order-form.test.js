'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const domain = require('../miniprogram/utils/domain');
const quantityControl = require('../miniprogram/utils/quantity-control');

function pageFixture(name = 'compose') {
  let page; let key = 0;
  const calls = [], modals = [], navigations = [];
  const api = {
    key: () => String(++key), money: n => (n / 100).toFixed(2),
    auth: { guard: async () => true, stamp: () => ({}), current: () => true },
    call: async (action, input) => { calls.push({ action, input });
      if (action === 'quote') return { n: input.n, version: 1, total: 100, subtotal: 100, discount: 0, deliveryFee: 0 };
      if (action === 'order.create') return { id: 'order-test' };
      throw new Error('Unexpected action');
    },
    pay: async id => calls.push({ action: 'pay', id }),
    error: (target, error) => target.setData({ error: error.message, busy: false })
  };
  const wx = {
    showModal: options => modals.push(options),
    chooseMedia: options => { calls.push({ action: 'chooseMedia' }); options.fail({ errMsg: 'chooseMedia:fail cancel' }); },
    navigateTo: options => navigations.push(options.url), redirectTo: options => navigations.push(options.url)
  };
  vm.runInNewContext(fs.readFileSync(`miniprogram/pages/${name}/index.js`, 'utf8'), {
    Page: value => { page = value; }, wx,
    require: name => {
      if (name === '../../utils/api') return api;
      if (name === '../../utils/domain') return domain;
      if (name === '../../utils/quantity-control') return quantityControl;
      throw new Error(`Unexpected dependency ${name}`);
    }
  });
  page.setData = values => require('./helpers/set-data')(page.data, values);
  page.submissionKey = 'first';
  if (name === 'compose') page.setData({ n: 10, consent: true,
    quote: { n: 10, total: 100, version: 1 }, photos: [{ localKey: 'one', photoId: 'photo-one', quantity: 10, status: 'ready' }] });
  return { page, api, calls, modals, navigations };
}
const event = (index, delta) => ({ currentTarget: { dataset: { index, delta } } });
const input = (index, value) => ({ currentTarget: { dataset: { index } }, detail: { value } });

test('PERF2：100张照片仅更新目标行进度、不重算份数；重复进度零setData，状态改变仍验证', () => {
  const f=pageFixture(),updates=[];f.page.data.n=100;f.page.data.photos=Array.from({length:100},(_,i)=>({localKey:String(i),quantity:1,status:'uploading',progress:0,sourceFile:{tempFilePath:'/original/'+i}}));
  f.page.recalculate();const set=f.page.setData;f.page.setData=p=>{updates.push(p);set(p);};let recalcs=0;const recalc=f.page.recalculate.bind(f.page);f.page.recalculate=()=>{recalcs++;recalc();};
  const priorBytes=Buffer.byteLength(JSON.stringify({photos:f.page.data.photos}));
  f.page.updateItem('50',{progress:30});assert.equal(f.page.data.photos[50].progress,30);assert.equal(f.page.data.photos[49].progress,0);assert.equal(recalcs,0);
  assert(Buffer.byteLength(JSON.stringify(updates[0]))<priorBytes/100);
  f.page.updateItem('50',{progress:30});assert.equal(updates.length,1);
  f.page.updateItem('50',{status:'ready',progress:100});assert.equal(recalcs,1);assert.equal(f.page.data.allocated,100);assert.equal(f.page.data.valid,false);
});

test('FORM：未勾选须知即刻弹窗，满额度也不静默；勾选后清除提示并可打开选择器', async () => {
  const f = pageFixture(); f.page.setData({ consent: false, remaining: 0 });
  await f.page.choose(); assert.equal(f.calls.length, 0);
  assert.match(f.modals[0].content, /勾选/); assert(f.page.data.consentError);
  f.page.consent({ detail: { value: ['yes'] } });
  assert.equal(f.page.data.consentError, ''); assert.equal(f.page.data.error, '');
  f.page.setData({ photos: [], remaining: 10 }); await f.page.choose();
  assert.equal(f.calls.filter(c => c.action === 'chooseMedia').length, 1);
});

test('FORM：购买总张数与照片份数支持输入及步进，不自动裁掉超额分配', async () => {
  for (const name of ['home', 'compose']) {
    const f = pageFixture(name); f.page.data.n = 1;
    f.page.stepN(event(undefined, -1)); assert.equal(f.page.data.n, 1);
    f.page.stepN(event(undefined, 1)); assert.equal(f.page.data.n, 2);
    f.page[name === 'home' ? 'changeN' : 'editN'](input(undefined, '')); assert.equal(f.page.data.n, '');
    f.page.stepN(event(undefined, 1)); assert.equal(f.page.data.n, 1);
  }
  const f = pageFixture(); f.page.quantity(input(0, '9')); f.page.stepPhoto(event(0, 1));
  assert.equal(f.page.data.allocated, 10); assert.equal(f.page.data.valid, true);
  f.page.stepPhoto(event(0, 1)); assert.equal(f.page.data.allocated, 10); assert.equal(f.page.data.remaining, 0);
  assert.equal(f.page.data.canIncreasePhoto, false); assert.match(f.page.data.quantityHint, /份数已分配完/);
  f.page.quantity(input(0, '')); assert.equal(f.page.data.photos[0].quantity, '');
  f.page.stepPhoto(event(0, 1)); assert.equal(f.page.data.photos[0].quantity, 1);
  f.page.stepPhoto(event(0, -1)); assert.equal(f.page.data.photos[0].quantity, 1);
});

test('FORM1：多图共享额度，连点不能超额，减少/删除/增加总数后恢复，手输超额即时提示', () => {
  const { page } = pageFixture();
  page.setData({ photos: [{ localKey: 'one', quantity: 4, status: 'ready' }, { localKey: 'two', quantity: 5, status: 'ready' }] });
  page.recalculate(); assert.equal(page.data.canIncreasePhoto, true);
  page.stepPhoto(event(1, 1)); assert.equal(page.data.allocated, 10);
  for (let i = 0; i < 10; i++) page.stepPhoto(event(i % 2, 1));
  assert.equal(page.data.photos[0].quantity, 4); assert.equal(page.data.photos[1].quantity, 6);
  page.stepPhoto(event(0, -1)); assert.equal(page.data.canIncreasePhoto, true);
  page.stepPhoto(event(1, 1)); assert.equal(page.data.allocated, 10);
  page.setN(8); assert.equal(page.data.allocated, 10); assert.match(page.data.quantityHint, /超出2张/);
  page.stepPhoto(event(1, 1)); assert.equal(page.data.allocated, 10);
  page.setN(11); assert.equal(page.data.canIncreasePhoto, true); assert.equal(page.data.quantityHint, '');
  page.quantity(input(1, '12')); assert.equal(page.data.canIncreasePhoto, false); assert.match(page.data.quantityHint, /超出4张/);
  page.remove(event(1)); assert.equal(page.data.canIncreasePhoto, true); assert.equal(page.data.quantityHint, '');
  page.setData({ busy: true }); page.stepPhoto(event(0, 1)); assert.equal(page.data.photos[0].quantity, 3);
});

test('FORM：不足或超额点击提交给出具体差值，不创建订单或支付', async () => {
  for (const [quantity, message] of [[9, /购买了10张.*分配9张.*还差1张/], [11, /购买了10张.*分配11张.*超出1张/]]) {
    const f = pageFixture(); f.page.quantity(input(0, quantity)); await f.page.submit();
    assert.match(f.modals[0].content, message); assert.equal(f.calls.length, 0); assert.equal(f.page.data.busy, false);
  }
});

test('FORM：空值、无照片、失败、上传中及过时报价都阻止提交并提供可见原因', async () => {
  const cases = [
    [{ n: '' }, /购买总张数/], [{ consent: false }, /勾选/], [{ photos: [] }, /至少一张/],
    [{ photos: [{ quantity: '', status: 'ready' }] }, /照片1.*正|照片1.*整数/],
    [{ photos: [{ quantity: 1.5, status: 'ready' }] }, /整数/],
    [{ photos: [{ quantity: 10, status: 'failed' }] }, /上传失败/],
    [{ photos: [{ quantity: 10, status: 'uploading' }] }, /上传完成/],
    [{ quote: null }, /价格尚未加载/], [{ quote: { n: 9 } }, /价格尚未加载/]
  ];
  for (const [patch, expected] of cases) {
    const f = pageFixture(); f.page.setData(patch); await f.page.submit();
    assert.match(f.modals[0].content, expected); assert.equal(f.calls.length, 0);
  }
});

test('FORM：合法分配创建一次订单，处理期间重复点击及数量步进不改变订单', async () => {
  const f = pageFixture(); let release; const gate = new Promise(resolve => { release = resolve; });
  const original = f.api.call; f.api.call = async (...args) => { const result = await original(...args); await gate; return result; };
  const submitting = f.page.submit(); await f.page.submit(); f.page.stepPhoto(event(0, 1)); f.page.stepN(event(undefined, 1));
  assert.equal(f.page.data.n, 10); assert.equal(f.page.data.photos[0].quantity, 10);
  release(); await submitting;
  assert.equal(f.calls.filter(c => c.action === 'order.create').length, 1);
  assert.equal(f.calls.filter(c => c.action === 'pay').length, 1);
  assert.equal(f.page.data.busy, false); assert.match(f.navigations[0], /order-test/);
});
