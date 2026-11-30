'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), vm = require('node:vm'), fs = require('node:fs');
function fixture(scope = 'merchant') {
  let epoch = 0; const calls = [], removed = [], existing = new Set();
  const order = { id: 'a'.repeat(28), n: 2, photos: [{ photoId: 'one', quantity: 1, sequence: 1 }, { photoId: 'two', quantity: 1, sequence: 2 }], price: { total: 200 } };
  const api = { auth: { stamp: () => epoch, current: s => s === epoch, staleError: () => Object.assign(new Error('changed'), { code: 'SESSION_CHANGED' }), guard: async () => true },
    money: x => x, errorMessage: e => e.message, error: (p,e) => p.setData({error:e.message}),
    call: async () => ({ order, meta: { user: { role: scope === 'merchant' ? 'admin' : 'user' } } }),
    previewPhoto: async id => { calls.push('thumb:'+id); existing.add('thumb-'+id); return 'thumb-'+id; },
    photoInfo: async id => { calls.push('info:'+id); return {}; },
    download: async (id, s, options) => { calls.push('download:'+id); options.progress(50); existing.add('original-'+id); return 'original-'+id; }
  };
  const wx = { getFileSystemManager: () => ({ accessSync: file => { if (!existing.has(file)) throw Error('missing'); } }),
    getSetting: o => o.success({authSetting:{'scope.writePhotosAlbum':true}}), authorize: o => o.success({}),
    saveImageToPhotosAlbum: o => { calls.push('save:'+o.filePath); o.success({}); },
    previewImage: o => { calls.push('view:'+o.current); o.success({}); }, showToast: o => calls.push('toast:'+o.title),
    openSetting: o => o.success({authSetting:{'scope.writePhotosAlbum':true}})
  };
  const module = {exports:{}};
  vm.runInNewContext(fs.readFileSync('miniprogram/utils/detail-page.js','utf8'), {module, wx, require: name => name === './api' ? api : name === './view' ? {orderView:x=>x} : name === './batch-download' ? require('../miniprogram/utils/batch-download') : {remove:file=>{removed.push(file);existing.delete(file);}}});
  const page = module.exports(scope); page.setData = patch => Object.assign(page.data,patch); page.onLoad({id:order.id});
  return {page,api,wx,calls,removed,existing,order,changeSession:()=>epoch++};
}
const click = id => ({currentTarget:{dataset:{id}}});

test('BDL1：批量统一检查/申请相册一次；两张并行下载，落盘前逐张重新鉴权',async()=>{
 const f=fixture();await f.page.load();let settings=0,authorizations=0;
 f.wx.getSetting=o=>{settings++;o.success({authSetting:{}});};f.wx.authorize=o=>{authorizations++;o.success({});};
 await f.page.saveAll();assert.equal(settings,1);assert.equal(authorizations,1);assert.equal(f.page.data.batchDone,2);
 assert(f.calls.indexOf('download:two')<f.calls.indexOf('save:original-one'));
 for(const id of ['one','two'])assert(f.calls.indexOf('info:'+id)<f.calls.indexOf('save:original-'+id));
 assert(f.removed.includes('original-one'));assert(f.removed.includes('original-two'));
 const g=fixture();await g.page.load();g.wx.getSetting=o=>o.success({authSetting:{}});g.wx.authorize=o=>o.fail({});await g.page.saveAll();
 assert(!g.calls.some(x=>x.startsWith('download:')));assert(g.page.data.albumPermission);
});
test('BDL1：预取完成后服务器拒绝读取，不能写入相册',async()=>{
 const f=fixture();await f.page.load();f.api.photoInfo=async()=>{throw Object.assign(Error('登录已失效'),{code:'SESSION_INVALID'});};
 await f.page.saveAll();assert(!f.calls.some(x=>x.startsWith('save:')));assert(f.removed.includes('original-one'));assert(f.removed.includes('original-two'));
 assert.equal(f.page.data.batchDone,0);assert.equal(f.page.data.batchFailed,1);
});

test('PERF2：详情首批最多4张，主动追加4张，原图操作和离页阻止后续缩略图排队', async () => {
  const f=fixture(); f.order.photos=Array.from({length:12},(_,i)=>({photoId:'p'+i,quantity:1,sequence:i+1}));
  await f.page.load();assert.equal(f.calls.filter(c=>c.startsWith('thumb:')).length,4);assert.equal(f.page.data.previewRemaining,8);
  await f.page.morePreviews();assert.equal(f.calls.filter(c=>c.startsWith('thumb:')).length,8);
  f.page.data.activePhoto='p0';await f.page.morePreviews();assert.equal(f.calls.filter(c=>c.startsWith('thumb:')).length,8);
  f.page.data.activePhoto='';f.page.onHide();await f.page.morePreviews();assert.equal(f.calls.filter(c=>c.startsWith('thumb:')).length,8);
});
test('PERF2：离页时在途小预览丢弃，不再启动剩余首批请求', async () => {
  const f=fixture();f.order.photos=Array.from({length:20},(_,i)=>({photoId:'p'+i,quantity:1,sequence:i+1}));
  const resolves=[];f.api.previewPhoto=id=>new Promise(r=>resolves.push(()=>r('late-'+id)));
  const work=f.page.load();await new Promise(r=>setImmediate(r));assert.equal(resolves.length,2);
  f.page.onHide();resolves.forEach(r=>r());await work;assert.equal(resolves.length,2);assert.equal(f.removed.filter(x=>x.startsWith('late-')).length,2);
  f.api.previewPhoto=async id=>'restored-'+id;await f.page.onShow();assert.equal(Object.keys(f.page.data.urls).length,4);assert.equal(f.page.data.photoStates.p0.loading,false);
});
test('UI10详情：离页后业务操作才结束，不重启订单加载或留下新私有副本',async()=>{
  const f=fixture();await f.page.load();let finish;const pending=f.page.run(()=>new Promise(r=>finish=r));
  f.page.onUnload();const calls=f.calls.length;finish();await pending;
  await f.page.loadPhoto('one');await f.page.preview(click('one'));assert.equal(f.calls.length,calls);assert.equal(Object.keys(f.page.data.urls).length,0);
});
test('UI10详情：列表仅取小预览，单图失败独立重试；保存复用原件前重新鉴权',async()=>{
  const f=fixture(); const thumb=f.api.previewPhoto; let fail=true;
  f.api.previewPhoto=async id=>{if(id==='two'&&fail)throw Error('请重试');return thumb(id);};
  await f.page.load();assert.equal(f.page.data.urls.one,'thumb-one');assert.equal(f.page.data.photoStates.two.error,'请重试');assert(!f.calls.some(x=>x.startsWith('download')));
  fail=false;await f.page.retryPhoto(click('two'));assert.equal(f.page.data.urls.two,'thumb-two');
  await f.page.save(click('one'));assert.equal(f.page.data.photoStates.one.saved,true);assert(f.calls.includes('save:original-one'));assert(!f.calls.includes('save:thumb-one'));
  await f.page.save(click('one'));assert.equal(f.calls.filter(x=>x==='download:one').length,1);assert.equal(f.calls.filter(x=>x==='info:one').length,1);
  f.page.onUnload();assert(f.removed.includes('original-one'));assert(f.removed.includes('thumb-one'));
});
test('UI10详情：拒绝相册授权不下载，设置恢复后可保存；保存失败不报成功',async()=>{
  const f=fixture();await f.page.load();f.wx.getSetting=o=>o.success({authSetting:{}});f.wx.authorize=o=>o.fail({});
  await f.page.save(click('one'));assert(f.page.data.albumPermission);assert(!f.calls.some(x=>x.startsWith('download')));
  f.page.openAlbumSettings();assert.equal(f.page.data.albumPermission,false);f.wx.getSetting=o=>o.success({authSetting:{'scope.writePhotosAlbum':true}});
  f.wx.saveImageToPhotosAlbum=o=>o.fail({errMsg:'saveImageToPhotosAlbum:fail disk full'});
  await f.page.save(click('one'));assert(!f.page.data.photoStates.one.saved);assert.match(f.page.data.photoMessage,/未能保存/);assert(!f.calls.some(x=>x.startsWith('toast')));
});
test('UI10详情：重复点击只读一次，退出迟到原件清理且不触发相册',async()=>{
  const f=fixture();await f.page.load();let resolve;let begun;const started=new Promise(r=>begun=r);
  f.api.download=async()=>{f.calls.push('download');begun();return new Promise(r=>resolve=r);};
  const saving=f.page.save(click('one'));await started;await f.page.save(click('one'));assert.equal(f.calls.filter(x=>x==='download').length,1);
  f.changeSession();resolve('late-original');await saving;assert(f.removed.includes('late-original'));assert(!f.calls.some(x=>x.startsWith('save:')));
});
test('UI10详情：订单载入或预览在离页/角色切换后到达不能恢复私有状态',async()=>{
  const f=fixture();let resolve;f.api.call=async action=>action==='meta'?{user:{role:'admin'}}:new Promise(r=>resolve=r);
  const load=f.page.load();await new Promise(r=>setImmediate(r));f.page.onUnload();f.changeSession();resolve(f.order);await load;assert.equal(f.page.data.order,null);
  const g=fixture();let thumb;g.api.previewPhoto=()=>new Promise(r=>thumb=r);const pending=g.page.loadPhoto('one',undefined);g.page.onHide();thumb('late-thumb');await pending;assert(g.removed.includes('late-thumb'));assert(!g.page.data.urls.one);
});
test('UI10详情：取消下载触发取消条件，普通详情不能调用商家保存动作',async()=>{
  const f=fixture();await f.page.load();let proceed,entered;const started=new Promise(r=>entered=r);
  f.api.download=async(id,scope,options)=>{entered();await new Promise(r=>proceed=r);assert(options.cancelled());throw Object.assign(Error('cancelled'),{code:'DOWNLOAD_CANCELLED'});};
  const job=f.page.preview(click('one'));await started;f.page.stopPhoto();proceed();await job;assert(!f.calls.some(x=>x.startsWith('view:')));assert.equal(f.page.data.activePhoto,'');
  const customer=fixture('customer');await customer.page.load();await customer.page.save(click('one'));assert(!customer.calls.some(x=>x.startsWith('save:')||x.startsWith('download:')));
});
test('UI12：系统相册授权hide/show不取消下载；批量失败独立，重试跳过成功且释放原图',async()=>{
 const f=fixture();await f.page.load();f.wx.getSetting=o=>o.success({authSetting:{}});
 f.wx.authorize=o=>{f.page.onHide();f.page.onShow();o.success({});};
 let fail=true;const saving=f.wx.saveImageToPhotosAlbum;f.wx.saveImageToPhotosAlbum=o=>{if(o.filePath==='original-two'&&fail)return o.fail({errMsg:'storage unavailable'});saving(o);};
 await f.page.saveAll();assert.equal(f.page.data.batchDone,1);assert.equal(f.page.data.batchFailed,1);assert(!Object.keys(f.page.originals || {}).length);assert(f.page.data.photoStates.one.saved);
 fail=false;await f.page.saveAll();assert.equal(f.page.data.batchDone,1);assert.equal(f.calls.filter(x=>x==='save:original-one').length,1);assert(f.page.data.photoStates.two.saved);
 const c=fixture('customer');await c.page.load();await c.page.saveAll();assert(!c.calls.some(x=>x.startsWith('download')));
});
test('UI12：批量取消/离页/退出不能启动下一张或恢复原件',async()=>{
 for(const mode of ['cancel','unload','logout']){const f=fixture();await f.page.load();let ready,release;const gate=new Promise(r=>ready=r);
 const releases=[];f.api.download=async()=>{ready();return new Promise(r=>releases.push(r));};const batch=f.page.saveAll();await gate;
 if(mode==='cancel')f.page.stopPhoto();else if(mode==='unload')f.page.onUnload();else f.changeSession();releases.forEach(r=>r('late'));await batch;assert(f.removed.includes('late'));assert(!f.calls.some(x=>x.startsWith('save:')));}
});
