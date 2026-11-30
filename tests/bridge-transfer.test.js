'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto');
const sharp=require('../cloudfunctions/shop/node_modules/sharp');const {MemoryStore}=require('../cloudfunctions/shop/lib/store');const {Access}=require('../cloudfunctions/shop/lib/access');
const {PhotoTransfer}=require('../cloudfunctions/shop/lib/transfer');const {AvatarTransfer}=require('../cloudfunctions/shop/lib/avatars');const {CHUNK_SIZE,LEGACY_CHUNK_SIZE,MAX_JSON_BYTES,jsonBytes}=require('../cloudfunctions/shop/lib/transfer-protocol');
const denied=(promise,code)=>assert.rejects(promise,e=>e.code===code);
async function fixture(){
 const store=new MemoryStore(),objects=new Map(),local=new Map(),storage=new Map(),handles=new Map(),requests=[],responses=[],diagnostics=[];const access=new Access(store,{appId:'test',admins:['alice']});const identity={id:'alice',appId:'test'};
 const io={put:async(key,bytes)=>{objects.set(key,Buffer.from(bytes));return key;},get:async key=>Buffer.from(objects.get(key))};
 const invoke=(action,input={},token=api.auth.token())=>access.invoke(identity,{action,input,authToken:token},ctx=>/^(avatar|photo)\./.test(ctx.action)?new(ctx.action.startsWith('avatar.')?AvatarTransfer:PhotoTransfer)(ctx,io).invoke(ctx.action,ctx.input):ctx.service.dispatch(ctx.actor,ctx.action,ctx.input));
 const hooks={};let nextFd=0,readFileCalls=0;
 const manager={stat(o){o.success({stats:{size:local.get(o.path).length}});},async open(o){if(hooks.beforeOpen)await hooks.beforeOpen();if(o.flag==='w')local.set(o.filePath,Buffer.alloc(0));const fd=String(++nextFd);handles.set(fd,o.filePath);o.success({fd});},close(o){handles.delete(o.fd);o.success({});},
  async write(o){if(hooks.shortWrite)return o.success({bytesWritten:o.length-1});const name=handles.get(o.fd),old=local.get(name);if(hooks.beforeWrite)await hooks.beforeWrite();const out=Buffer.alloc(Math.max(old.length,o.position+o.length));old.copy(out);Buffer.from(o.data).copy(out,o.position,o.offset,o.offset+o.length);local.set(name,out);o.success({bytesWritten:o.length});},
  async read(o){if(hooks.beforeRead)await hooks.beforeRead();const all=local.get(handles.get(o.fd));const part=all.subarray(o.position,o.position+o.length);if(hooks.read==='whole')return o.success({bytesRead:all.length,arrayBuffer:Uint8Array.from(all).buffer});if(hooks.read==='short')return o.success({bytesRead:part.length-1,arrayBuffer:o.arrayBuffer});new Uint8Array(o.arrayBuffer).set(part);o.success({bytesRead:part.length,arrayBuffer:o.arrayBuffer});},
  readFile(o){readFileCalls++;const all=local.get(o.filePath);o.success({data:o.encoding?all.toString('base64'):Uint8Array.from(all.subarray(o.position,o.position+o.length)).buffer});},
  writeFile(o){local.set(o.filePath,Buffer.from(o.data,o.encoding).subarray(0,o.data.byteLength-(hooks.shortWrite?1:0)));o.success({});},appendFile(o){local.set(o.filePath,Buffer.concat([local.get(o.filePath),Buffer.from(o.data).subarray(0,o.data.byteLength-(hooks.shortWrite?1:0))]));o.success({});},readdirSync(){return[...local.keys()].map(p=>p.split('/').pop());},unlinkSync(p){local.delete(p);}};
 const wx={env:{USER_DATA_PATH:'/mini'},getFileSystemManager:()=>manager,arrayBufferToBase64:b=>hooks.badEncoding?local.get('/mini/a.png').toString('base64'):Buffer.from(b).toString('base64'),base64ToArrayBuffer:s=>Uint8Array.from(Buffer.from(s,'base64')).buffer,
 getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,v),removeStorageSync:k=>storage.delete(k),reLaunch(){},showModal(){},
 cloud:{async callFunction(payload){const {action,input,authToken}=payload.data;const length=Buffer.byteLength(JSON.stringify(payload));requests.push({action,length,index:input.index});if(length>100*1024)throw{errMsg:'cloud.callFunction:fail data exceed max size (callId:secret-call) trace: secret'};
 if(hooks.bridge)await hooks.bridge(action,input);let result;try{let data=await invoke(action,input,authToken);if(hooks.result)data=await hooks.result(action,data);result={ok:true,data};}catch(e){result={ok:false,error:{code:e.code,message:e.message}};}responses.push({action,length:Buffer.byteLength(JSON.stringify(result))});return{result};}}};
 const config={mode:'cloud',cloudEnv:'test'};const cache=new Map();const app={globalData:{}};let page;
 function load(file){file=path.resolve(file);if(file.endsWith('binary-download.js')&&hooks.binaryFailure)return{download:async()=>{throw Object.assign(new Error('transport'),{code:hooks.binaryFailure});}};if(cache.has(file))return cache.get(file).exports;const module={exports:{}};cache.set(file,module);vm.runInNewContext(fs.readFileSync(file,'utf8'),{module,wx,setTimeout,clearTimeout,setInterval,clearInterval,console:{warn:(...values)=>diagnostics.push(values)},getApp:()=>app,getCurrentPages:()=>page?[page]:[],Page:value=>{page=value;page.setData=patch=>require('./helpers/set-data')(page.data,patch);},require:name=>name==='../config'?config:load(path.resolve(path.dirname(file),name+'.js'))});return module.exports;}
 const api=load('miniprogram/utils/api.js');await api.auth.login('customer');const png=await sharp(crypto.randomBytes(700*540*3),{raw:{width:700,height:540,channels:3}}).png().toBuffer();local.set('/mini/a.png',png);local.set('/mini/b.png',png);
 const prepareLegacy=async(purpose='photo',status='uploading')=>{const key=purpose+'Id',collection=purpose==='photo'?'photos':'avatars';const p=await invoke(purpose+'.prepare',{name:'legacy.png',size:png.length});await store.atomic(async tx=>{const old=await tx.get(collection,p[key]);await tx.set(collection,p[key],{...old,chunkSize:LEGACY_CHUNK_SIZE,status});});return{...p,chunkSize:LEGACY_CHUNK_SIZE,chunkCount:Math.ceil(png.length/LEGACY_CHUNK_SIZE)};};
 return{api,store,objects,local,handles,requests,responses,diagnostics,hooks,invoke,png,load,getPage:()=>page,prepareLegacy,readFileCalls:()=>readFileCalls};
}
test('TRF01：模拟100KiB真机桥，照片/头像并行传输与下载逐字节一致，UTF8完整封装在预算内',async()=>{
 const f=await fixture(),progress=[];const[photo,avatar]=await Promise.all([f.api.upload({tempFilePath:'/mini/a.png'},p=>progress.push(p)),f.api.uploadAvatar({tempFilePath:'/mini/b.png'})]);
 assert.equal(f.readFileCalls(),0,'上传仍使用fd准确读取原始字节，不使用有编码的范围读取');
 for(const [id,download]of[[photo.photoId,()=>f.api.download(photo.photoId,'customer')],[avatar.avatarId,()=>f.api.downloadAvatar(avatar.avatarId)]]){assert(id);assert.deepEqual(f.local.get(await download()),f.png);}
 assert(f.requests.filter(r=>r.action.endsWith('.chunk')).length>20);assert(f.requests.every(r=>r.length<=MAX_JSON_BYTES));assert(f.responses.filter(r=>r.action.endsWith('.read')).every(r=>r.length<=MAX_JSON_BYTES));assert(progress.every((p,i)=>!i||p>=progress[i-1]));assert.equal(progress.at(-1),100);assert.equal(f.handles.size,0);
 const unicode={data:{name:'照片🌿'.repeat(100)},token:'a'.repeat(64)};assert.equal(jsonBytes(unicode),Buffer.byteLength(JSON.stringify(unicode)));
});
test('TRF02：旧512KiB已完成照片/头像及旧fileId原件按小段读取，不改既有记录',async()=>{
 const f=await fixture();for(const purpose of['photo','avatar']){const p=await f.prepareLegacy(purpose);const key=purpose+'Id';for(let i=0;i<p.chunkCount;i++)await f.invoke(purpose+'.chunk',{[key]:p[key],index:i,data:f.png.subarray(i*LEGACY_CHUNK_SIZE,(i+1)*LEGACY_CHUNK_SIZE).toString('base64')});await f.invoke(purpose+'.confirm',{[key]:p[key]});const collection=purpose==='photo'?'photos':'avatars';const old=await f.store.get(collection,p[key]);const file=purpose==='photo'?await f.api.download(p[key],'customer'):await f.api.downloadAvatar(p[key]);assert.deepEqual(f.local.get(file),f.png);assert.deepEqual(await f.store.get(collection,p[key]),old);}
 const id='0123456789abcdef01234567';f.objects.set('old-file',f.png);await f.store.atomic(tx=>tx.set('photos',id,{id,ownerId:'alice',status:'ready',fileId:'old-file',hash:crypto.createHash('sha256').update(f.png).digest('hex'),format:'png'}));assert.deepEqual(f.local.get(await f.api.download(id,'customer')),f.png);
 assert(f.responses.filter(r=>r.action.endsWith('.read')).every(r=>r.length<=MAX_JSON_BYTES));
});
test('TRF03：旧未完成512KiB记录原ID续传，已收整块和部分小段重试幂等、冲突拒绝',async()=>{
 const f=await fixture();for(const purpose of['photo','avatar']){const p=await f.prepareLegacy(purpose),key=purpose+'Id',collection=purpose==='photo'?'photos':'avatars';await f.invoke(purpose+'.chunk',{[key]:p[key],index:0,data:f.png.subarray(0,LEGACY_CHUNK_SIZE).toString('base64')});const segment={ [key]:p[key],index:1,offset:0,data:f.png.subarray(LEGACY_CHUNK_SIZE,LEGACY_CHUNK_SIZE+CHUNK_SIZE).toString('base64')};await f.invoke(purpose+'.chunk',segment);await f.invoke(purpose+'.chunk',segment);assert.equal((await f.store.get(collection,p[key])).received,1);
 const changed=Buffer.from(f.png.subarray(LEGACY_CHUNK_SIZE,LEGACY_CHUNK_SIZE+CHUNK_SIZE));changed[0]^=1;await denied(f.invoke(purpose+'.chunk',{...segment,data:changed.toString('base64')}),'CHUNK_CONFLICT');
 f.hooks.result=(action,result)=>action===purpose+'.prepare'?p:result;const ready=purpose==='photo'?await f.api.upload({tempFilePath:'/mini/a.png'}):await f.api.uploadAvatar({tempFilePath:'/mini/b.png'});f.hooks.result=null;assert.equal(ready[key],p[key]);const final=await f.store.get(collection,p[key]);assert.equal(final.chunkSize,LEGACY_CHUNK_SIZE);assert.equal(final.received,p.chunkCount);assert.equal(final.hash,crypto.createHash('sha256').update(f.png).digest('hex'));const file=purpose==='photo'?await f.api.download(p[key],'customer'):await f.api.downloadAvatar(p[key]);assert.deepEqual(f.local.get(file),f.png);}
});
test('TRF04：整文件/短读/错误编码返回在发块前停止，所有文件句柄关闭',async()=>{
 for(const mode of['whole','short','encoded']){const f=await fixture();if(mode==='encoded')f.hooks.badEncoding=true;else f.hooks.read=mode;await denied(f.api.upload({tempFilePath:'/mini/a.png'}),'FILE_RANGE');assert.equal(f.requests.filter(r=>r.action==='photo.chunk').length,0);assert.equal(f.handles.size,0);assert.equal(f.readFileCalls(),0);assert(!JSON.stringify(f.diagnostics).includes('base64'));}
});
test('TRF05：完整请求超预算发送前拒绝；SDK确定超限不重试且页面/诊断不泄露callId和trace',async()=>{
 const f=await fixture();const before=f.requests.length;await denied(f.api.call('photo.chunk',{data:'中'.repeat(MAX_JSON_BYTES/3)}),'TRANSFER_LIMIT');assert.equal(f.requests.length,before);
 f.hooks.bridge=action=>{if(action==='photo.chunk')throw{errMsg:'cloud.callFunction:fail Error: data exceed max size (callId:fixture-private) trace: PRIVATE_PHOTO_TOKEN'};};
 f.load('miniprogram/pages/compose/index.js');const page=f.getPage();page.setData({n:1,photos:[{localKey:'a',quantity:1,status:'uploading'}]});await page.uploadOne('a',{tempFilePath:'/mini/a.png'});
 const sent=f.requests.filter(r=>r.action==='photo.chunk');assert(sent.length>0&&sent.length<=2);assert.equal(new Set(sent.map(r=>r.index)).size,sent.length,'已发出的不同块可结束，但确定超限不能重试同块或继续启动新块');assert.equal(page.data.photos[0].status,'failed');assert.match(page.data.photos[0].failure,/无需压缩/);assert(!/callId|trace|PRIVATE|178957553|cloud.callFunction/.test(JSON.stringify([page.data,f.diagnostics])));assert.equal(f.handles.size,0);
});
test('TRF06：部分成功保留，单图重试可继续；退出期间迟到读取不再发块且关闭句柄',async()=>{
 const f=await fixture();let fail=true;f.hooks.bridge=(action,input)=>{if(action==='photo.chunk'&&fail){fail=false;throw{errMsg:'data exceed max size'};}};const outcomes=await Promise.allSettled([f.api.upload({tempFilePath:'/mini/a.png'}),f.api.upload({tempFilePath:'/mini/b.png'})]);assert.equal(outcomes.filter(r=>r.status==='fulfilled').length,1);f.hooks.bridge=null;const failed=outcomes[0].status==='rejected'?'/mini/a.png':'/mini/b.png';const retried=await f.api.upload({tempFilePath:failed});assert.equal(retried.status,'ready');
 const g=await fixture();let entered,release;const started=new Promise(r=>{entered=r;}),pending=new Promise(r=>{release=r;});g.hooks.beforeRead=()=>{entered();return pending;};const uploading=g.api.uploadAvatar({tempFilePath:'/mini/a.png'});await started;await g.api.auth.logout();release();await denied(uploading,'SESSION_CHANGED');assert.equal(g.handles.size,0);assert.equal(g.requests.filter(r=>r.action==='avatar.chunk').length,0);
});
test('TRF07：下载响应超预算或索引/长度损坏拒绝并清理半成品，确定错误不重试',async()=>{
 for(const mode of['oversize','short','index']){const f=await fixture();const p=await f.api.uploadAvatar({tempFilePath:'/mini/a.png'});f.hooks.result=(action,data)=>action==='avatar.read'?{...data,...(mode==='oversize'?{data:'A'.repeat(MAX_JSON_BYTES)}:mode==='short'?{data:'AAAA'}:{index:99})}:data;
 await denied(f.api.downloadAvatar(p.avatarId),mode==='oversize'?'TRANSFER_LIMIT':'DOWNLOAD_INTEGRITY');const sent=f.requests.filter(r=>r.action==='avatar.read');assert(sent.length<=2);assert.equal(new Set(sent.map(r=>r.index)).size,sent.length,'确定损坏不重试，同步在途两段可结束');assert.equal([...f.local.keys()].filter(k=>k.includes('campus_private_')).length,0);}
});
test('TRF08：多个文件共享最多两个在途写操作；失败不阻断其他文件',async()=>{
 const f=await fixture();let active=0,max=0,fail=true;
 f.hooks.bridge=async action=>{if(!/\.(prepare|chunk|confirm)$/.test(action))return;active++;max=Math.max(max,active);await new Promise(r=>setTimeout(r,2));active--;if(fail&&action==='photo.chunk'){fail=false;throw{errMsg:'data exceed max size'};}};
 const result=await Promise.allSettled([f.api.upload({tempFilePath:'/mini/a.png'}),f.api.uploadAvatar({tempFilePath:'/mini/b.png'})]);
 assert.equal(max,2);assert.equal(result[0].status,'rejected');assert.equal(result[1].status,'fulfilled');assert.equal(f.handles.size,0);
});

test('PERF：单图两块流水线可乱序完成，进度单调且等待全部块才确认，失败重试仍幂等',async()=>{
 const f=await fixture(),completed=[],progress=[];let active=0,max=0;
 f.hooks.bridge=async(action,input)=>{if(action!=='photo.chunk')return;active++;max=Math.max(max,active);await new Promise(r=>setTimeout(r,input.index===0?18:2));completed.push(input.index);active--;};
 const done=await f.api.upload({tempFilePath:'/mini/a.png'},p=>progress.push(p));assert.equal(max,2);assert.equal(completed[0],1);assert.equal(new Set(completed).size,done.chunkCount);assert.equal(done.status,'ready');
 assert(progress.every((p,i)=>!i||p>=progress[i-1]));assert.equal(progress.at(-1),100);assert.deepEqual(f.local.get(await f.api.download(done.photoId,'customer')),f.png);
 const before=f.requests.filter(r=>r.action==='photo.chunk').length;await f.api.upload({tempFilePath:'/mini/a.png'});assert.equal(f.requests.filter(r=>r.action==='photo.chunk').length,before,'确认响应可复用且不重传已确认文件');
});

test('TRF09：下载定长写入检查短写，关闭句柄并清理半成品',async()=>{const f=await fixture();const p=await f.api.uploadAvatar({tempFilePath:'/mini/a.png'});f.hooks.shortWrite=true;await denied(f.api.downloadAvatar(p.avatarId),'DOWNLOAD_INTEGRITY');assert.equal(f.handles.size,0);assert.equal([...f.local.keys()].filter(k=>k.includes('campus_private_')).length,0);});

test('UI10：原图下载双段乱序写入仍逐字节一致，进度单调且取消停止新请求并清理',async()=>{
 const f=await fixture(),p=await f.api.upload({tempFilePath:'/mini/a.png'});let active=0,max=0;const ended=[],progress=[];
 f.hooks.bridge=async(action,input)=>{if(action!=='photo.read')return;active++;max=Math.max(max,active);await new Promise(r=>setTimeout(r,input.index===0?12:1));active--;ended.push(input.index);};
 const file=await f.api.download(p.photoId,'customer',{progress:n=>progress.push(n)});assert.equal(max,2);assert.equal(ended[0],1);assert.deepEqual(f.local.get(file),f.png);assert.equal(progress.at(-1),100);assert(progress.every((p,i)=>!i||p>=progress[i-1]));
 let cancelled=false,atCancel;const before=f.requests.length;
 await denied(f.api.download(p.photoId,'customer',{cancelled:()=>cancelled,progress:()=>{cancelled=true;atCancel=f.requests.length;}}),'DOWNLOAD_CANCELLED');
 assert(f.requests.slice(before).filter(r=>r.action==='photo.read').length<=3);assert.equal(f.requests.length,atCancel,'取消后不得发起新的预取');assert.equal(f.handles.size,0);assert.equal([...f.local.keys()].filter(k=>k.includes('campus_private_')).length,1);
});

test('UI10：预览走业务鉴权并写本地派生副本，损坏响应不可保存',async()=>{
 const f=await fixture(),p=await f.api.upload({tempFilePath:'/mini/a.png'});const file=await f.api.previewPhoto(p.photoId,'customer');const preview=f.local.get(file);assert(preview.length<=40960);assert.equal((await sharp(preview).metadata()).format,'jpeg');assert(!preview.equals(f.png));
 f.hooks.result=(action,data)=>action==='photo.preview'?{...data,size:data.size+1}:data;
 await denied(f.api.previewPhoto(p.photoId,'customer'),'DOWNLOAD_INTEGRITY');
});
test('TRF12：快速连接失败回退鉴权小段，照片头像摘要一致；权限/完整性拒绝不回退',async()=>{
 for(const purpose of ['photo','avatar']){const f=await fixture(),p=purpose==='photo'?await f.api.upload({tempFilePath:'/mini/a.png'}):await f.api.uploadAvatar({tempFilePath:'/mini/a.png'});f.api.config.binaryDownload=true;f.hooks.binaryFailure='NETWORK_ERROR';const phases=[];
 const path=purpose==='photo'?await f.api.download(p.photoId,'customer',{phase:s=>phases.push(s)}):await f.api.downloadAvatar(p.avatarId);assert.deepEqual(f.local.get(path),f.png);if(purpose==='photo')assert(phases.some(s=>s.includes('兼容')));
 for(const code of ['SESSION_INVALID','DOWNLOAD_DENIED','DOWNLOAD_INTEGRITY']){f.hooks.binaryFailure=code;const before=f.requests.length;await denied(f.api.download(p.photoId,'customer'),code);assert.equal(f.requests.length,before);}}
});

test('TRF13：创建或写入未回调时取消仍结束；迟到打开关闭句柄、迟到写入清除自身半成品',async()=>{
 for(const method of ['Open','Write']){
  const f=await fixture(),photo=await f.api.upload({tempFilePath:'/mini/a.png'});let entered,release,cancelled=false;
  const started=new Promise(r=>{entered=r;}),pending=new Promise(r=>{release=r;});f.hooks['before'+method]=()=>{entered();return pending;};
  const operation=f.api.download(photo.photoId,'customer',{cancelled:()=>cancelled});await started;cancelled=true;
  await denied(operation,'DOWNLOAD_CANCELLED');release();await new Promise(r=>setTimeout(r,10));
  assert.equal(f.handles.size,0);assert.equal([...f.local.keys()].filter(k=>k.includes('campus_private_')).length,0);
 }
});
