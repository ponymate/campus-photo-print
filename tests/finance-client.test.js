'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
function pending() { let resolve, reject; const promise = new Promise((a,b) => {resolve=a;reject=b;}); return {promise,resolve,reject}; }
function fixture() {
  let definition, epoch = 0; const calls = [];
  const api = { auth: { stamp: () => epoch, current: s => s === epoch, guard: async () => true },
    errorMessage: e => e.message, call: (action,input) => {const p=pending();calls.push({action,input,...p});return p.promise;} };
  vm.runInNewContext(fs.readFileSync('miniprogram/pages/finance/index.js','utf8'), {
    Page: p => {definition=p;}, require: name => name.endsWith('/api') ? api : require('../miniprogram/utils/finance-view'), wx: {} });
  const page = {...definition,data:structuredClone(definition.data),setData:p=>Object.assign(page.data,p)}; page.onLoad();
  return {page,calls,exit:()=>{epoch++;page.setData({financeRows:[],financeSummary:null});}};
}
function result(id='a') { const summary={income:200,refund:50,net:150}; return {start:'2026-10-17',end:'2026-10-17',asOf:123,
  rows:[{orderId:id,kind:'income',at:Date.parse('2026-10-17T01:00:00Z'),amount:200,orderTotal:200}],
  hasMore:true,nextCursor:{at:1,orderId:id,kind:'income'},summary:{today:summary,month:summary,selected:summary}}; }
test('账本Page：快速查询、离开或退出后迟到响应均不恢复旧记录', async () => {
  const f=fixture(),a=f.page.query(),b=f.page.query();
  f.calls[1].resolve(result('new'));await b;f.calls[0].resolve(result('old'));await a;
  assert.equal(f.page.data.financeRows[0].orderId,'new');assert.equal(f.page.data.financeSummary.today.netText,'1.50');
  for(const leave of [()=>f.page.onHide(),()=>f.exit()]) {
    f.page.hidden=false;const work=f.page.query();leave();f.calls.at(-1).resolve(result('late'));await work;
    assert.equal(f.page.data.financeRows.length,0);
  }
});
test('账本Page：分页绑定已查询日期，重复加载去重；失败可重试，倒置日期不发请求', async () => {
  const f=fixture(),first=f.page.query();f.calls[0].resolve(result('first'));await first;
  f.page.date({currentTarget:{dataset:{field:'start'}},detail:{value:'2026-10-01'}});
  const more=f.page.more();await f.page.more();assert.equal(f.calls.length,2);
  assert.equal(f.calls[1].input.start,'2026-10-17');assert.equal(f.calls[1].input.asOf,123);
  f.calls[1].reject(Error('网络暂不可用'));await more;assert.equal(f.page.data.financeRows.length,1);assert.equal(f.page.data.loading,false);
  const retry=f.page.more(),r=result('second');delete r.summary;r.hasMore=false;f.calls[2].resolve(r);await retry;
  assert.equal(f.page.data.financeRows.length,2);assert.equal(f.page.data.financeSummary.today.incomeText,'2.00');
  f.page.setData({start:'2026-10-18',end:'2026-10-17'});await f.page.query();assert.equal(f.calls.length,3);assert.match(f.page.data.error,/开始日期/);
});
