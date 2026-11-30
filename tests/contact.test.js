const test=require('node:test'),assert=require('node:assert/strict');
const {MemoryStore}=require('../cloudfunctions/shop/lib/store'),{Access}=require('../cloudfunctions/shop/lib/access');
test('联系微信：游客只读、商家持久保存/清空与版本冲突，不修改价格或账号权限',async()=>{
 const store=new MemoryStore(),access=new Access(store,{appId:'app',admins:['staff']}),identity={id:'staff',appId:'app'};
 const invoke=(action,input,token)=>access.invoke(identity,{action,input,authToken:token});
 assert.deepEqual((await invoke('public.meta')).contact,{wechat:'',version:0});assert.equal(Object.keys(store.data.users||{}).length,0);
 await assert.rejects(invoke('contact.save',{wechat:'shop_example',version:0}),e=>e.code==='LOGIN_REQUIRED');
 let session=await access.accounts.login(identity,'customer');await assert.rejects(invoke('contact.save',{wechat:'shop_example',version:0},session.token),e=>e.code==='FORBIDDEN');
 session=await access.accounts.login(identity,'merchant',session.token);const input={wechat:'shop_example',version:0};
 const results=await Promise.allSettled([invoke('contact.save',input,session.token),invoke('contact.save',input,session.token)]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.code,'CONTACT_CHANGED');
 assert.deepEqual((await invoke('public.meta')).contact,{wechat:'shop_example',version:1});assert.equal(await store.get('settings','price'),null);
 for(const extra of [{role:'admin'},{ownerId:'another'},{wechat:'https://private.example/'},{wechat:'号\n码'}])await assert.rejects(invoke('contact.save',{...input,version:1,...extra},session.token),e=>e.code==='INVALID_INPUT');
 await invoke('contact.save',{wechat:'',version:1},session.token);assert.deepEqual((await invoke('public.meta')).contact,{wechat:'',version:2});
 await access.accounts.logout(identity,session.token);await assert.rejects(invoke('contact.save',{wechat:'new',version:2},session.token),e=>e.code==='SESSION_INVALID');
});
