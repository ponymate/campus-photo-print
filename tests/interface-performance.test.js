'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {Access}=require('../cloudfunctions/shop/lib/access'),{MemoryStore}=require('../cloudfunctions/shop/lib/store');
async function fixture(){
 const store=new MemoryStore(),now=Date.parse('2026-10-17T12:00:00+08:00');
 const access=new Access(store,{appId:'test',admins:['shop'],mode:'manual',clock:()=>now});
 const actors={a:{id:'a',appId:'test'},shop:{id:'shop',appId:'test'}},tokens={};
 for(const who of ['a','shop'])tokens[who]=(await access.accounts.login(actors[who],who==='shop'?'merchant':'customer')).token;
 const call=(action,input={},who='shop')=>access.invoke(actors[who],{action,input,authToken:tokens[who]});
 store.data.orders={};for(let i=1;i<=120;i++){const id=i.toString(16).padStart(24,'0');store.data.orders[id]={id,ownerId:i%2?'a':'b',createdAt:i,n:20,fulfillment:'awaiting_review',price:{total:500,subtotal:400,discount:0,deliveryFee:100},
  payment:{mode:'manual',status:'paid',sourceType:'merchant_verified',verifiedAt:now-1,amount:500,transactionId:'private-tx'},address:{recipient:'生成样本',contact:'private-contact',detail:'测试地址'},photos:Array.from({length:20},(_,i)=>({photoId:'photo'+i,quantity:1})),events:Array.from({length:10},()=>({actor:'private-actor',type:'test'}))};}
 return{store,access,actors,tokens,call};
}
test('PERF2：摘要保留全店/本人顺序与分页，20张照片和审计记录不进入列表响应',async()=>{
 const f=await fixture(),full=await f.call('merchant.orders'),rows=await f.call('merchant.orders.summary');
 assert.deepEqual(rows.map(o=>o.id),full.map(o=>o.id));assert.equal(rows[0].photoCount,20);assert.equal(rows[0].price.total,500);
 for(const forbidden of ['private-contact','private-actor','private-tx','photoId','events','ownerId'])assert(!JSON.stringify(rows).includes(forbidden));
 assert(Buffer.byteLength(JSON.stringify(rows))<Buffer.byteLength(JSON.stringify(full))/2);
 const page=await f.call('merchant.orders.summary',{offset:50});assert.equal(new Set([...rows,...page].map(o=>o.id)).size,100);
 const own=await f.call('orders.summary',{},'a');assert(own.every(o=>Number.parseInt(o.id,16)%2===1));
 await assert.rejects(f.call('merchant.orders.summary',{},'a'),e=>e.code==='FORBIDDEN');
 await assert.rejects(f.call('order.view',{orderId:full[0].id},'a'),e=>e.code==='NOT_FOUND');
 const view=await f.call('merchant.order.view',{orderId:full[0].id});assert.equal(view.order.photos.length,20);assert.equal(view.meta.user.role,'admin');
});
test('PERF2：只读接口入口/返回恰好两次会话查询，财务同区间复用；读中撤销不返回结果',async()=>{
 const f=await fixture(),get=f.store.get.bind(f.store);let sessions=0,aggregates=0;
 f.store.get=async(c,id)=>{if(c==='sessions')sessions++;return get(c,id);};
 const summary=f.store.financeSummary.bind(f.store);f.store.financeSummary=async(...a)=>{aggregates++;return summary(...a);};
 await f.call('finance.query');assert.equal(sessions,2);assert.equal(aggregates,4);
 sessions=0;await f.call('merchant.orders.summary');assert.equal(sessions,2);
 const list=f.store.orderSummaries.bind(f.store);f.store.orderSummaries=async(...args)=>{const rows=await list(...args);await f.access.accounts.logout(f.actors.shop,f.tokens.shop);return rows;};
 await assert.rejects(f.call('merchant.orders.summary'),e=>e.code==='SESSION_INVALID');
});
test('PERF2：分页渲染仅追加新行，重叠订单原位更新，保持稳定顺序',()=>{
 const update=require('../miniprogram/utils/list-updates');const first=Array.from({length:100},(_,i)=>({id:String(i),n:1}));
 const result=update(first,[{id:'99',n:2},{id:'100',n:3}],true);
 assert.equal(result.rows.length,101);assert.equal(result.rows[99].n,2);assert.equal(result.rows[100].n,3);assert.equal(Object.keys(result.patch).length,2);assert.equal(result.patch.orders,undefined);
 assert.equal(first[99].n,1);
});
