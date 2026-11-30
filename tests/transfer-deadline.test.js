const test=require('node:test'),assert=require('node:assert/strict'),deadline=require('../miniprogram/utils/transfer-deadline');
test('传输期限：未回调结束等待，迟到文件句柄走清理，取消不能被迟到成功覆盖',async()=>{
 let release;const late=[];const running=deadline(()=>new Promise(r=>release=r),()=>{},20,()=>Object.assign(Error('timeout'),{code:'NETWORK_ERROR'}),v=>late.push(v));
 await assert.rejects(running,e=>e.code==='NETWORK_ERROR');release({fd:'late'});await new Promise(r=>setImmediate(r));assert.deepEqual(late,[{fd:'late'}]);
 let cancelled=false,end;const p=deadline(()=>new Promise(r=>end=r),()=>{if(cancelled)throw Error('cancelled');},500,()=>Error('timeout'),v=>late.push(v));await new Promise(r=>setImmediate(r));cancelled=true;end('discard');await assert.rejects(p,/cancelled/);assert(late.includes('discard'));
});
test('TRF13：取消/超时后迟到的写入成功或失败都会触发临时文件清理',async()=>{
 for(const fail of [false,true]){let resolve,reject,exists=false,cleared=0;const task=deadline(()=>new Promise((a,b)=>{resolve=a;reject=b;}),()=>{},10,()=>Error('timeout'),()=>{exists=false;cleared++;});
 await assert.rejects(task,/timeout/);exists=true;if(fail)reject(Error('partial write failed'));else resolve({});await new Promise(r=>setImmediate(r));assert.equal(exists,false);assert.equal(cleared,1);}
});
