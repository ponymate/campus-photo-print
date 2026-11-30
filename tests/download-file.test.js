const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {save,LOCAL_SIZE,VERIFY_SIZE}=require('../miniprogram/utils/download-file'),errors=require('../miniprogram/utils/transfer-errors');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
function fixture(size=3*1048576+17){
 const original=crypto.randomBytes(size),requests=[],writes=[],buffers=new Set(),hooks={};let disk=Buffer.alloc(0),net=0,peak=0,writing=false,opened=false;
 const info={size,chunkSize:1048576,chunkCount:Math.ceil(size/1048576),hash:crypto.createHash('sha256').update(original).digest('hex')};
 const fetchPart=async index=>{assert(index<=Math.floor(disk.length/info.chunkSize)+2,'prefetch exceeds two queued parts plus current writer');net++;peak=Math.max(peak,net);requests.push(index);if(hooks.fetch)await hooks.fetch(index);await delay(index%2===0?12:1);net--;if(hooks.failIndex===index)throw Object.assign(Error('network'),{code:'NETWORK_ERROR'});
  const b=Uint8Array.from(original.subarray(index*info.chunkSize,Math.min((index+1)*info.chunkSize,size))).buffer;buffers.add(b);return b;};
 const fsCall=async(method,o)=>{
  if(method==='open'){assert(!opened);opened=true;return{fd:'test'};}
  if(method==='close'){assert(opened);opened=false;return{};}
  if(method==='write'){
   assert(opened);assert(!writing,'same-file concurrent write');assert.equal(o.position,disk.length,'must only write at the current end');writing=true;assert(!buffers.has(o.data),'must pass an independent buffer');assert(o.data.byteLength<=LOCAL_SIZE);assert.equal(o.encoding,undefined);
   if(hooks.write)await hooks.write();await delay(1);if(hooks.io){writing=false;throw errors.failure('FILE_IO',method,{platformCode:1300009});}
   const bytes=Buffer.from(o.data);disk=Buffer.concat([disk,bytes.subarray(0,bytes.length-(hooks.short?1:0))]);writes.push({method,length:bytes.length});writing=false;return{bytesWritten:bytes.length-(hooks.short?1:0)};
  }
  if(method==='stat')return{stats:{size:disk.length}};
  if(method==='readFile'){assert.equal(o.encoding,undefined);assert(o.length<=VERIFY_SIZE);const b=Buffer.from(disk.subarray(o.position,o.position+o.length));if(hooks.corrupt)b[0]^=1;return{data:hooks.string?b.toString('base64'):Uint8Array.from(hooks.whole?disk:b).buffer};}
  throw Error(method);
 };
 const progress=[],phases=[];let cancelled=false;
 const run=()=>save({info,filePath:'/private/test',fetchPart,fsCall,guard:()=>{if(cancelled)throw Object.assign(Error('changed'),{code:'SESSION_CHANGED'});},wait:async()=>{},progress:n=>progress.push(n),phase:s=>phases.push(s)});
 return{run,hooks,requests,writes,progress,phases,original,info,fsCall,opened:()=>opened,peak:()=>peak,disk:()=>disk,cancel:()=>cancelled=true};
}
test('TRF13：禁止空洞和并发写，后段先到仍有界双路下载、单句柄顺序落盘与回读摘要相同',async()=>{
 const f=fixture();
 assert.equal(await f.run(),'/private/test');assert.deepEqual(f.disk(),f.original);assert.equal(f.peak(),2);
 assert(f.writes.every(x=>x.method==='write'));assert(!f.opened());
 assert(f.progress.every((n,i)=>!i||n>=f.progress[i-1]));assert.equal(f.progress.at(-1),100);
});
test('TRF13：本地短写、落盘损坏、忽略范围返回整图、有编码的错误响应均不能交付',async()=>{
 for(const mode of ['short','corrupt','whole','string']){const f=fixture(VERIFY_SIZE+150000);f.hooks[mode]=true;await assert.rejects(f.run(),e=>e.code==='DOWNLOAD_INTEGRITY');assert(!f.progress.includes(100));assert(!f.opened());}
});
test('TRF13：真实IO错误保留安全步骤码，未知IO不误称空间不足，不暴露路径或SDK原文',async()=>{
 const f=fixture(6000);f.hooks.io=true;let error;try{await f.run();}catch(e){error=e;}
 const message=errors.message(error);assert.match(message,/W3/);assert.match(message,/1300009/);assert(!/空间|重新选择|\/private/.test(message));assert(!f.opened());
 assert.match(errors.message(errors.failure('FILE_STORAGE','appendFile',{platformCode:1300202})),/空间.*W2/);
 assert.match(errors.message(errors.failure('FILE_TIMEOUT','readFile')),/超时.*R1/);
});
test('TRF13：平台空间错误无errCode或为字符串码仍正确归类，其他IO不猜空间，原文不外露',()=>{
 for(const error of [{errMsg:'fs_writeFile:fail the maximum size of the file storage limit is exceeded /private/secret'}, {errCode:'1300202',errMsg:'private'}, {message:'no space left on device /private/secret'}]){
  const result=errors.fileFailure(error,'write');assert.equal(result.code,'FILE_STORAGE');assert(!JSON.stringify(result).includes('secret'));assert.match(errors.message(result),/W3/);
 }
 assert.equal(errors.fileFailure({errMsg:'write:fail invalid position'},'write').code,'FILE_IO');
});
test('TRF13：第一批下载中退出，不能继续落盘或启动下一批',async()=>{
 const f=fixture();const running=f.run();await delay(3);f.cancel();await assert.rejects(running,e=>e.code==='SESSION_CHANGED');assert.equal(f.writes.length,0);assert.equal(f.requests.length,2);assert(!f.opened());
});
test('TRF14：前段写入阻塞时已开始后段预取，缓存窗口有界且字节顺序不变',async()=>{
 const f=fixture();let release,entered;const gate=new Promise(r=>{release=r;}),started=new Promise(r=>{entered=r;});
 f.hooks.write=()=>gate;f.hooks.fetch=index=>{if(index===2)entered();};const running=f.run();await started;await delay(20);
 assert.deepEqual(f.requests,[0,1,2]);assert.equal(f.disk().length,0);assert(f.peak()<=2);release();await running;assert.deepEqual(f.disk(),f.original);
});
test('TRF14：预取失败不继续启动新段，结束关闭写句柄、不交付半成品',async()=>{
 const f=fixture();f.hooks.failIndex=2;await assert.rejects(f.run(),e=>e.code==='NETWORK_ERROR');const count=f.requests.length;await delay(25);
 assert.equal(f.requests.length,count);assert(count<=3);assert(!f.opened());assert(!f.progress.includes(100));
});
