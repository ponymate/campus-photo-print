'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),vm=require('node:vm');
const {MemoryStore}=require('../cloudfunctions/shop/lib/store'),{Access}=require('../cloudfunctions/shop/lib/access');
const {BinaryDownload,SIZE}=require('../cloudfunctions/shop/lib/binary-download');
const {digest,SHA256}=require('../miniprogram/utils/sha256');
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const url='https://fixture.ap-shanghai.app.tcloudbase.com/photo-download-v1';
async function fixture(){
 const store=new MemoryStore(),objects=new Map(),options={appId:'app',admins:['staff']},access=new Access(store,options),identity={id:'alice',appId:'app'};
 let token=(await access.accounts.login(identity,'customer')).token,now=100000;const hooks={};
 const io={get:async id=>{if(hooks.get)await hooks.get();return Buffer.from(objects.get(id));}};
 const binary=new BinaryDownload(access,io,{secret:crypto.randomBytes(32).toString('hex'),url,clock:()=>now});
 async function add(kind='photo',layout='direct',owner='alice',size=SIZE+190783){
  const bytes=crypto.randomBytes(size),id=crypto.randomBytes(12).toString('hex'),collection=kind==='photo'?'photos':'avatars';
  const record={id,ownerId:owner,status:'ready',hash:hash(bytes),format:'png',size:bytes.length,storage:layout==='direct'?'direct-v1':'chunks-v1',chunkSize:layout===524288?524288:65536,fileId:'private/'+id};objects.set(record.fileId,bytes);
  await store.atomic(async tx=>{await tx.set(collection,id,record);if(layout!=='direct')for(let start=0,i=0;start<bytes.length;start+=layout,i++){
   const piece=bytes.subarray(start,start+layout),key=id+'/'+i;objects.set(key,piece);await tx.set(kind==='photo'?'photoParts':'avatarParts',id+'_'+i,{photoId:id,index:i,fileId:key,hash:hash(piece)});
  }});return{id,bytes,record};
 }
 const prepare=(id,prefix='photo',transferSize)=>access.invoke(identity,{action:prefix+'.downloadPrepare',input:{[prefix.endsWith('avatar')?'avatarId':'photoId']:id,transferSize},authToken:token},ctx=>binary.prepare(ctx,token));
 const http=(ticket,start,end)=>binary.http({httpMethod:'GET',headers:{Authorization:'Bearer '+ticket,Range:`bytes=${start}-${end}`}});
 const login=async(id,scope)=>{identity.id=id;token=(await access.accounts.login(identity,scope,token)).token;};
 return{store,objects,access,identity,binary,hooks,add,prepare,http,login,getToken:()=>token,expire:()=>{now+=120000;}};
}
test('SHA256：标准摘要、块边界及增量输入与Node加密实现一致',()=>{
 for(const b of [Buffer.alloc(0),Buffer.from('abc'),Buffer.alloc(1000000,97),... [55,56,63,64,65,4097].map(n=>crypto.randomBytes(n))]){
  assert.equal(digest(b),hash(b));const incremental=new SHA256();for(let i=0;i<b.length;i+=37)incremental.update(b.subarray(i,i+37));assert.equal(incremental.hex(),hash(b));assert.equal(incremental.hex(),hash(b));
 }
});
test('TRF11：照片/头像与64/512KiB旧布局、直传封存均按新范围返回原字节',async()=>{
 const f=await fixture();for(const kind of ['photo','avatar'])for(const layout of ['direct',65536,524288]){
  const p=await f.add(kind,layout),grant=await f.prepare(p.id,kind),pieces=[];assert.equal(grant.chunkSize,SIZE);assert.equal(grant.hash,hash(p.bytes));
  assert.equal(grant.fileId,undefined);assert(!JSON.stringify(grant).includes('alice'));assert(!JSON.stringify(grant).includes('private/'));
  for(let start=0;start<p.bytes.length;start+=SIZE){const end=Math.min(start+SIZE,p.bytes.length)-1,r=await f.http(grant.ticket,start,end);assert.equal(r.statusCode,206);assert.equal(r.headers['Content-Range'],`bytes ${start}-${end}/${p.bytes.length}`);const bytes=Buffer.from(r.body,'base64');assert.equal(hash(bytes),r.headers['X-Content-SHA256']);pieces.push(bytes);}
  assert.deepEqual(Buffer.concat(pieces),p.bytes);assert.deepEqual(await f.store.get(kind==='photo'?'photos':'avatars',p.id),p.record);
 }
});
test('TRF11：归属/专用权限、篡改、范围、过期、管理员撤权和登出均拒绝',async()=>{
 const f=await fixture(),p=await f.add(),other=await f.add('photo','direct','bob');
 await assert.rejects(f.prepare(other.id),e=>e.code==='NOT_FOUND');await assert.rejects(f.prepare(p.id,'merchant.photo'),e=>e.code==='FORBIDDEN');
 let g=await f.prepare(p.id);assert.equal((await f.http(g.ticket+'0',0,10)).statusCode,403);assert.equal((await f.http(g.ticket,0,SIZE)).statusCode,416);
 f.expire();assert.equal((await f.http(g.ticket,0,10)).statusCode,401);
 await f.login('staff','customer');await assert.rejects(f.prepare(p.id,'merchant.photo'),e=>e.code==='FORBIDDEN');
 await f.login('staff','merchant');g=await f.prepare(p.id,'merchant.photo');assert.equal((await f.http(g.ticket,0,10)).statusCode,206);
 f.access.accounts.admins.clear();assert.equal((await f.http(g.ticket,0,10)).statusCode,403);f.access.accounts.admins.add('staff');
 await f.access.accounts.logout(f.identity,f.getToken());assert.equal((await f.http(g.ticket,0,10)).statusCode,403);
});
test('TRF11：读取期间撤销、绑定照片状态/摘要变化及存储损坏不交付',async()=>{
 for(const mode of ['logout','metadata','bytes']){const f=await fixture(),p=await f.add(),g=await f.prepare(p.id);
  if(mode==='logout')f.hooks.get=()=>f.access.accounts.logout(f.identity,f.getToken());
  if(mode==='metadata')await f.store.atomic(tx=>tx.set('photos',p.id,{...p.record,hash:'0'.repeat(64)}));
  if(mode==='bytes')f.objects.get(p.record.fileId)[0]^=1;
  assert.equal((await f.http(g.ticket,0,100)).statusCode,403);
 }
});
async function client(large=false){
 const f=await fixture(),p=await f.add('photo','direct','alice',large?SIZE*3+17:SIZE+190783),files=new Map(),handles=new Map(),requests=[],progress=[],hooks={},listeners=[];let current=true,fdIndex=0,inFlight=0,max=0,closed=0,prepareCalls=0;
 const stamp={};const auth={stamp:()=>stamp,current:()=>current,staleError:()=>Object.assign(new Error('changed'),{code:'SESSION_CHANGED'}),onClear:fn=>listeners.push(fn),invalid(){}};
 const errors={failure:code=>Object.assign(new Error(code),{code})};
 const runtime=require('./helpers/transfer-runtime')(auth);
 const wx={request(o){assert.equal(o.dataType,'text');assert.equal(o.responseType,'arraybuffer');requests.push(o.header.Range);inFlight++;max=Math.max(max,inFlight);let done=false;
  const timer=setTimeout(async()=>{if(done||hooks.hang)return;done=true;inFlight--;const start=Number(o.header.Range.match(/=(\d+)/)[1]);if(hooks.network){hooks.network=false;return o.fail({errMsg:'timeout'});}
   if(hooks.expire){hooks.expire=false;f.expire();}const r=await f.binary.http({httpMethod:'GET',headers:o.header});const bytes=Buffer.from(r.body,r.isBase64Encoded?'base64':'utf8');if(hooks.corrupt&&r.statusCode===206)bytes[0]^=1;
   o.success({statusCode:r.statusCode,header:r.headers,data:Uint8Array.from(bytes).buffer});},hooks.slow?400:startFrom(o.header.Range)===0?15:1);
  return{abort(){if(!done){done=true;clearTimeout(timer);inFlight--;o.fail({errMsg:'abort'});}}};}};
 const fsCall=async(method,o)=>{
  if(method==='writeFile'||method==='appendFile'){
   assert.equal(o.encoding,undefined);assert(o.data.byteLength<=65536);const old=method==='writeFile'?Buffer.alloc(0):files.get(o.filePath);
   const part=Buffer.from(o.data).subarray(0,o.data.byteLength-(hooks.shortWrite?1:0));const bytes=Buffer.concat([old,part]);if(hooks.diskCorrupt)bytes[0]^=1;files.set(o.filePath,bytes);return{};
  }
  if(method==='readFile'){assert.equal(o.encoding,undefined);const bytes=files.get(o.filePath).subarray(o.position,o.position+o.length);return{data:Uint8Array.from(bytes).buffer};}
  if(method==='open'){if(o.flag==='w')files.set(o.filePath,Buffer.alloc(0));const fd=++fdIndex;handles.set(fd,o.filePath);return{fd};}
  if(method==='close'){handles.delete(o.fd);closed++;return{};}
  if(method==='stat')return{stats:{size:files.get(o.path).length}};
  if(method==='write'){
   const path=handles.get(o.fd),old=files.get(path);assert.equal(o.position,old.length);assert(o.length<=65536);
   const part=Buffer.from(o.data).subarray(o.offset,o.offset+o.length-(hooks.shortWrite?1:0));const bytes=Buffer.concat([old,part]);if(hooks.diskCorrupt)bytes[0]^=1;files.set(path,bytes);return{bytesWritten:part.length};
  }
  if(method==='read'){const b=files.get(handles.get(o.fd)).subarray(o.position,o.position+o.length);new Uint8Array(o.arrayBuffer).set(b);return{arrayBuffer:o.arrayBuffer,bytesRead:b.length};}throw Error(method);
 };
 const module={exports:{}};vm.runInNewContext(fs.readFileSync('miniprogram/utils/binary-download.js','utf8'),{module,wx,setInterval,clearInterval,setTimeout:(fn,ms)=>setTimeout(fn,hooks.hang&&ms===15000?40:ms),clearTimeout,require:name=>({'./download-file':require('../miniprogram/utils/download-file'),'./auth':auth,'./transfer-runtime':runtime,'../config':{binaryDownloadUrl:url},'./private-files':{path:()=>'/out',remove:p=>files.delete(p)},'./transfer-errors':errors,'./sha256':{SHA256,digest}}[name])});
 const options={progress:n=>progress.push(n),cancelled:()=>Boolean(hooks.cancelled)};
 const run=()=>module.exports.download(p.id,'photo','photoId',options,{call:async(action,input)=>{prepareCalls++;return f.prepare(p.id,'photo',large?input.transferSize:undefined);},fsCall});
 return{f,p,files,handles,requests,progress,hooks,run,runtime,logout:()=>{current=false;listeners.forEach(fn=>fn());},max:()=>max,prepareCalls:()=>prepareCalls,closed:()=>closed};
}
const startFrom=r=>Number(r.match(/=(\d+)/)[1]);

test('BDL1：协商2MiB段，旧客户端/旧无段大小票据仍限1MiB，旧存储布局不变',async()=>{
 const f=await fixture();
 for(const kind of ['photo','avatar'])for(const layout of ['direct',65536,524288]){
  const p=await f.add(kind,layout,'alice',SIZE*2+123),g=await f.prepare(p.id,kind,SIZE*2),parts=[];
  assert.equal(g.chunkSize,SIZE*2);assert.equal(g.chunkCount,2);
  for(let start=0;start<p.bytes.length;start+=g.chunkSize){const r=await f.http(g.ticket,start,Math.min(start+g.chunkSize,p.bytes.length)-1);assert.equal(r.statusCode,206);parts.push(Buffer.from(r.body,'base64'));}
  assert.deepEqual(Buffer.concat(parts),p.bytes);assert.deepEqual(await f.store.get(kind==='photo'?'photos':'avatars',p.id),p.record);
  assert.equal((await f.http(g.ticket,0,SIZE*2)).statusCode,416);
  const old=await f.prepare(p.id,kind);assert.equal(old.chunkSize,SIZE);assert.equal((await f.http(old.ticket,0,SIZE)).statusCode,416);
  const value=JSON.parse(Buffer.from(old.ticket.split('.')[0],'base64url'));delete value.chunkSize;const payload=Buffer.from(JSON.stringify(value)).toString('base64url'),ticket=payload+'.'+f.binary.sign(payload);
  assert.equal((await f.http(ticket,0,SIZE-1)).statusCode,206);assert.equal((await f.http(ticket,0,SIZE)).statusCode,416);
 }
});
test('BDL1：2MiB客户端完整字节与回读校验，续签固定布局，退出仍拒绝',async()=>{
 for(const mode of ['normal','expire','diskCorrupt']){const f=await client(true);if(mode!=='normal')f.hooks[mode]=true;
  if(mode==='diskCorrupt')await assert.rejects(f.run(),e=>e.code==='DOWNLOAD_INTEGRITY');else{await f.run();assert.deepEqual(f.files.get('/out'),f.p.bytes);assert(f.requests.includes('bytes=0-2097151'));assert.equal(f.progress.at(-1),100);}
 }
 const f=await client(true);f.hooks.slow=true;const work=f.run();await new Promise(r=>setTimeout(r,20));f.logout();await assert.rejects(work,e=>e.code==='SESSION_CHANGED');assert.equal(f.files.size,0);
});
test('TRF11客户端：二进制双并发乱序写入、整图校验、网络有限重试及到期重签',async()=>{
 for(const mode of ['normal','expire']){const f=await client();if(mode!=='normal')f.hooks[mode]=true;const path=await f.run();assert.deepEqual(f.files.get(path),f.p.bytes);assert.equal(f.max(),2);assert.equal(f.handles.size,0);assert.equal(f.progress.at(-1),100);assert(f.progress.every((p,i)=>!i||p>=f.progress[i-1]));if(mode==='expire')assert(f.prepareCalls()>=2);}
});
test('TRF11客户端：分段损坏/短写/落盘损坏全部拒绝并清理，确定错误不重试',async()=>{
 for(const mode of ['corrupt','shortWrite','diskCorrupt']){const f=await client();f.hooks[mode]=true;await assert.rejects(f.run(),e=>e.code==='DOWNLOAD_INTEGRITY');assert.equal(f.files.size,0);assert.equal(f.handles.size,0);assert.equal(f.requests.length,2);assert(!f.progress.includes(100));}
});
test('TRF11客户端：退出与页面取消中止在途HTTP，迟到内容不写回',async()=>{
 for(const mode of ['logout','cancel']){const f=await client();f.hooks.slow=true;const running=f.run();await new Promise(r=>setTimeout(r,20));if(mode==='logout')f.logout();else f.hooks.cancelled=true;
  await assert.rejects(running,e=>e.code===(mode==='logout'?'SESSION_CHANGED':'DOWNLOAD_CANCELLED'));assert.equal(f.files.size,0);assert.equal(f.handles.size,0);assert.equal(f.requests.length,2);}
});
test('TRF12：原生请求永不回调仍按期中止，清理句柄与半成品，不无限停0%',async()=>{
 const f=await client();f.hooks.hang=true;await assert.rejects(f.run(),e=>e.code==='NETWORK_ERROR');assert.equal(f.files.size,0);assert.equal(f.handles.size,0);assert.equal(f.requests.length,2);
});
test('TRF12：切后台中止在途请求、不发新段，回来后恢复完整字节；后台退出不恢复',async()=>{
 const f=await client();f.hooks.slow=true;const job=f.run();await new Promise(r=>setTimeout(r,20));f.runtime.hide();const count=f.requests.length;await new Promise(r=>setTimeout(r,30));assert.equal(f.requests.length,count);
 f.hooks.slow=false;f.runtime.show();const path=await job;assert.deepEqual(f.files.get(path),f.p.bytes);assert.equal(f.progress.at(-1),100);
 const g=await client();g.runtime.hide();const gone=g.run();const rejected=assert.rejects(gone,e=>e.code==='SESSION_CHANGED');g.logout();await rejected;g.runtime.show();assert.equal(g.requests.length,0);
});
