'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { run } = require('../miniprogram/utils/batch-download');
const tick = () => new Promise(r => setImmediate(r));
const gate = () => { let resolve; const promise = new Promise(r => resolve = r); return { promise, resolve }; };

test('BDL1：下载窗口包含正在保存/待保存文件，慢首图不造成无限预取，相册严格按序', async () => {
  const downloads = [], saves = [], cleaned = [], phases = [], wait = [gate(), gate(), gate(), gate()], saving = gate();
  const work = run({ items: [0,1,2,3], current: () => true,
    download: async (id, valid, update) => { downloads.push(id); update({progress:50}); await wait[id].promise; return 'file'+id; },
    active: (id,state) => phases.push([id,state.progress]),
    save: async id => { saves.push(id); if (id===0) await saving.promise; }, cleanup: p => cleaned.push(p) });
  await tick(); assert.deepEqual(downloads,[0,1]);wait[1].resolve();await tick();assert.deepEqual(downloads,[0,1]);assert.deepEqual(saves,[]);
  assert(phases.every(p=>p[0]===0));wait[0].resolve();await tick();assert.deepEqual(saves,[0]);assert.deepEqual(downloads,[0,1]);
  saving.resolve();await tick();assert.deepEqual(saves,[0,1]);assert.deepEqual(downloads,[0,1,2,3]);assert.deepEqual(cleaned,['file0','file1']);
  wait[3].resolve();await tick();assert.deepEqual(saves,[0,1]);wait[2].resolve();await work;
  assert.deepEqual(saves,[0,1,2,3]);assert.deepEqual(cleaned,['file0','file1','file2','file3']);
});
test('BDL1：单张下载/保存失败独立处理，不丢弃其他成功照片', async () => {
  const results=[],saves=[],clean=[];
  await run({items:[0,1,2,3],current:()=>true,download:async id=>{if(id===0)throw Error('network');return 'p'+id;},
    save:async id=>{if(id===2)throw Error('save');saves.push(id);},cleanup:p=>clean.push(p),result:(id,e)=>results.push([id,!!e])});
  assert.deepEqual(saves,[1,3]);assert.deepEqual(results,[[0,true],[1,false],[2,true],[3,false]]);assert.deepEqual(clean,['p1','p2','p3']);
});
test('BDL1：停止/撤销后不保存、不更新、不启动第三张，迟到文件全部释放', async () => {
  let current=true;const wait=gate(),started=[],cleaned=[];
  const work=run({items:[0,1,2,3],current:()=>current,download:async (id,valid)=>{started.push(id);await wait.promise;assert.equal(valid(),false);return 'p'+id;},
    save:()=>assert.fail('must not save'),cleanup:p=>cleaned.push(p),result:()=>assert.fail('must not report')});
  await tick();current=false;wait.resolve();await work;assert.deepEqual(started,[0,1]);assert.deepEqual(cleaned,['p0','p1']);
});
test('BDL1：相册撤销和服务端会话拒绝终止窗口且释放另一张，不无界排队', async () => {
  for(const code of ['ALBUM_PERMISSION','SESSION_INVALID']) {
    const started=[],clean=[],result=[];
    await run({items:[0,1,2,3],current:()=>true,download:async id=>{started.push(id);return 'p'+id;},
      save:async()=>{throw Object.assign(Error('revoked'),{code});},cleanup:p=>clean.push(p),result:(id,e)=>result.push([id,e.code])});
    assert.deepEqual(started,[0,1]);assert.deepEqual(clean,['p0','p1']);assert.deepEqual(result,[[0,code]]);
  }
});
test('BDL1：同步下载异常同样隔离，已停止的批次零请求', async () => {
  const results=[];
  await run({items:[0,1],current:()=>true,download:id=>{if(id===0)throw Error('sync');return Promise.resolve('p1');},save:async()=>{},cleanup:()=>{},result:(id,e)=>results.push([id,!!e])});
  assert.deepEqual(results,[[0,true],[1,false]]);
  await run({items:[0,1],current:()=>false,download:()=>assert.fail(),save:()=>assert.fail(),cleanup:()=>assert.fail()});
});
