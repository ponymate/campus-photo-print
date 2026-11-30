'use strict';
const test = require('node:test'); const assert = require('node:assert/strict'); const fs = require('node:fs'); const vm = require('node:vm');
const { Access } = require('../cloudfunctions/shop/lib/access'); const { MemoryStore } = require('../cloudfunctions/shop/lib/store');
const { AvatarTransfer } = require('../cloudfunctions/shop/lib/avatars'); const sharp = require('../cloudfunctions/shop/node_modules/sharp');
function gate() { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; }
async function fixture() {
  const store = new MemoryStore(), cloudFiles = new Map(), localFiles = new Map(), storage = new Map(), pages = [];
  const access = new Access(store, { appId: 'test', admins: ['alice'] }); const identity = { id: 'alice', appId: 'test' };
  const io = { put: async (key, bytes) => { cloudFiles.set(key, Buffer.from(bytes)); return key; }, get: async key => Buffer.from(cloudFiles.get(key)) };
  const hooks = {}; const transport = { async request(action, input, authToken) {
    const result = await access.invoke(identity, { action, input, authToken }, ctx => new AvatarTransfer(ctx, io).invoke(ctx.action, ctx.input));
    if (hooks.response) await hooks.response(action, result); return result;
  } };
  const fileManager = {
    accessSync(path) { if(!localFiles.has(path)) throw Error('missing'); },
    open(o) { if (o.flag === 'w') localFiles.set(o.filePath, Buffer.alloc(0)); o.success({ fd: o.filePath }); }, close(o) { o.success({}); },
      write(o) { const old = localFiles.get(o.fd); const out = Buffer.alloc(Math.max(old.length, o.position + o.length)); old.copy(out); Buffer.from(o.data).copy(out, o.position, o.offset, o.offset + o.length); localFiles.set(o.fd, out); o.success({ bytesWritten: o.length }); },
    read(o) { const bytes = localFiles.get(o.fd).subarray(o.position, o.position + o.length); new Uint8Array(o.arrayBuffer).set(bytes); o.success({ bytesRead: bytes.length, arrayBuffer: o.arrayBuffer }); },
    stat(o) { o.success({ stats: { size: localFiles.get(o.path).length } }); },
    readFile(o) { const bytes=localFiles.get(o.filePath).subarray(o.position,o.position+o.length);o.success({data:o.encoding?bytes.toString('base64'):Uint8Array.from(bytes).buffer}); },
    writeFile(o) { localFiles.set(o.filePath, Buffer.from(o.data, o.encoding)); o.success({}); },
    appendFile(o) { localFiles.set(o.filePath, Buffer.concat([localFiles.get(o.filePath), Buffer.from(o.data)])); o.success({}); },
    async copyFile(o) { if (hooks.copy) await hooks.copy(); localFiles.set(o.destPath, Buffer.from(localFiles.get(o.srcPath))); o.success({}); },
    readdirSync() { return [...localFiles.keys()].map(s => s.split('/').pop()); }, unlinkSync(p) { localFiles.delete(p); }
  };
  const wx = { env: { USER_DATA_PATH: '/mini' }, getAppBaseInfo: () => ({ SDKVersion: '3.10.0' }), getFileSystemManager: () => fileManager,
    arrayBufferToBase64: data => Buffer.from(data).toString('base64'), base64ToArrayBuffer: data => Uint8Array.from(Buffer.from(data, 'base64')).buffer,
    getStorageSync: k => storage.get(k), setStorageSync: (k,v) => storage.set(k,v), removeStorageSync: k => storage.delete(k),
    reLaunch() {}, showModal() {} };
  const config = { mode: 'local', developmentUser: 'alice', cloudEnv: 'test' }, app = { globalData: {} };
  function load(file, dependencies, onPage) { const module = { exports: {} }; vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, require: key => { assert(key in dependencies, key); return dependencies[key]; }, wx, Page: onPage,
    getApp: () => app, getCurrentPages: () => pages }); return module.exports; }
  const files = load('miniprogram/utils/private-files.js', {});
  const auth = load('miniprogram/utils/auth.js', { './transport': transport, '../config': config, './private-files': files });
  const api = load('miniprogram/utils/api.js', { './download-file':require('../miniprogram/utils/download-file'), './transfer-deadline': require('../miniprogram/utils/transfer-deadline'), './transfer-runtime': require('./helpers/transfer-runtime')(auth), './sha256': require('../miniprogram/utils/sha256'), './transfer-protocol': require('../miniprogram/utils/transfer-protocol'), './transfer-errors': require('../miniprogram/utils/transfer-errors'), './transport': transport, '../config': config, './private-files': files, './auth': auth });
  let page; load('miniprogram/pages/account/index.js', { '../../utils/api': api, '../../utils/private-files': files }, value => { page = value; });
  page.setData = patch => Object.assign(page.data, patch); pages.push(page); await auth.login('customer'); await page.onShow();
  const png = await sharp({ create: { width: 80, height: 80, channels: 3, background: '#8fa58f' } }).png().toBuffer(); localFiles.set('/mini/chosen.png', png);
  const choose = () => page.chooseAvatar({ detail: { avatarUrl: '/mini/chosen.png' } });
  const save = nickname => page.saveProfile({ detail: { value: { nickname } } });
  return { page, auth, api, access, store, localFiles, cloudFiles, hooks, png, choose, save };
}
test('PRF06原生Page/API：选填保存、重复点击、重新登录头像恢复及清空默认', async () => {
  const f = await fixture(); f.page.edit(); await f.choose(); f.page.nicknameInput({ detail: { value: '林同学' } });
  await f.save('林同学'); assert.equal(f.page.data.editing, true); assert.match(f.page.data.error, /昵称检测/);
  f.page.nicknameReviewed({ detail: { pass: true, timeout: false } }); await Promise.all([f.save('林同学'), f.save('林同学')]);
  assert.equal(f.page.data.profile.nickname, '林同学'); assert.equal(f.page.data.profile.version, 2); assert.equal(f.page.data.editing, false);
  assert.deepEqual(f.localFiles.get(f.page.data.avatarPath), f.png); assert.equal(Object.keys(f.store.data.avatars).length, 1);
  const accountId = f.page.data.profile.accountId; await f.auth.logout(); assert.equal(f.page.data.profile, null); assert.equal(f.page.data.avatarPath, '');
  await f.auth.login('customer'); await f.page.onShow(); assert.equal(f.page.data.profile.accountId, accountId); assert.equal(f.page.data.profile.nickname, '林同学');
  assert.deepEqual(f.localFiles.get(f.page.data.avatarPath), f.png);
  f.page.edit(); f.page.defaultAvatar(); f.page.nicknameInput({ detail: { value: '' } }); await f.save('');
  assert.equal(f.page.data.profile.nickname, '校园同学'); assert.equal(f.page.data.profile.avatarId, null); assert.equal(f.page.data.avatarPath, '');
  assert.equal(Object.keys(f.store.data.avatars).length, 1);
});
test('PRF06：取消选择/取消编辑无服务端变更，头像复制迟到不能恢复草稿', async () => {
  const f = await fixture(); f.page.edit(); await f.page.chooseAvatar({ detail: {} }); assert.equal(f.cloudFiles.size, 0);
  const pending = gate(); f.hooks.copy = () => pending.promise; const choosing = f.choose(); f.page.cancelEdit(); pending.release(); await choosing;
  assert.equal(f.page.data.draftAvatarPath, ''); assert.equal(f.page.data.editing, false); assert.equal(f.cloudFiles.size, 0);
  assert.equal([...f.localFiles.keys()].filter(p => p.includes('campus_private_')).length, 0);
});
test('PRF06：资料响应丢失后重试幂等，失败保留草稿与明确错误', async () => {
  const f = await fixture(); f.page.edit(); await f.choose(); let lost = true;
  f.hooks.response = async action => { if (action === 'profile.update' && lost) { lost = false; throw new Error('网络中断，请重试保存'); } };
  await f.save('校园同学'); assert.equal(f.page.data.editing, true); assert.equal(f.page.data.saving, false); assert.match(f.page.data.error, /网络中断/);
  await f.save('校园同学'); assert.equal(f.page.data.profile.version, 2); assert.equal(f.page.data.error, ''); assert.equal(Object.keys(f.store.data.avatars).length, 1);
});
test('PRF06：退出和角色切换时，迟到保存/读取均不能恢复资料或头像缓存', async () => {
  for (const action of ['profile.update', 'avatar.read']) {
    const f = await fixture(); f.page.edit(); await f.choose(); if (action === 'avatar.read') { await f.save('校园同学'); f.localFiles.delete(f.page.data.avatarPath); }
    const pending = gate(), started = gate(); f.hooks.response = async a => { if (a === action) { started.release(); await pending.promise; } };
    const operation = action === 'profile.update' ? f.save('校园同学') : f.page.load(); await started.promise;
    if (action === 'profile.update') await f.auth.logout(); else await f.auth.login('merchant');
    pending.release(); await operation;
    assert.equal(f.page.data.profile, null); assert.equal(f.page.data.avatarPath, ''); assert.equal(f.page.data.draftAvatarPath, '');
    assert.equal([...f.localFiles.keys()].filter(p => p.includes('campus_private_')).length, 0);
  }
});

test('PERF2：头像返回页先检查会话后复用；文件丢失则重读，退出清理',async()=>{
 const f=await fixture();f.page.edit();await f.choose();await f.save('校园同学');
  let reads=0,status=0,info=0;f.hooks.response=async a=>{if(a==='avatar.read')reads++;if(a==='avatar.info')info++;if(a==='auth.status')status++;};
  const path=f.page.data.avatarPath;await f.page.onShow();assert.equal(status,1);assert.equal(info,1);assert.equal(reads,0);assert.equal(f.page.data.avatarPath,path);
 f.localFiles.delete(path);await f.page.onShow();assert.equal(status,2);assert(reads>0);assert(f.localFiles.has(f.page.data.avatarPath));
  f.store.data.avatars[f.page.data.profile.avatarId].status='unavailable';await f.page.onShow();assert.equal(f.page.data.avatarPath,'');assert(f.page.data.error);
 await f.auth.logout();assert.equal(f.page.data.avatarPath,'');
});
