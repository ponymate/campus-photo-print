'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
function fixture() {
  let epoch = 0, counter = 0, active = 0, peak = 0, mode = 'ok', hold;
  const listeners = [], requests = [], transfers = [], diagnostics = [], info = { size: 5000001, digest: 'a'.repeat(40) };
  const auth = { stamp: () => ({ epoch }), current: s => s.epoch === epoch, staleError: () => Object.assign(new Error('stale'), { code: 'SESSION_CHANGED' }), onClear: f => listeners.push(f) };
  const failure = (code, action) => { diagnostics.push({ code, action }); return Object.assign(new Error(code), { code }); };
  const wx = { uploadFile(o) {
    transfers.push(o); active++; peak = Math.max(peak, active); let finished = false, onProgress;
    const end = () => { if (finished) return; finished = true; active--;
      if (mode === 'ok') { onProgress?.({ progress: 55 }); o.success({ statusCode: 204 }); }
      else if (mode === '403') o.success({ statusCode: 403, data: 'PRIVATE_SECRET_SIGNATURE' });
      else o.fail({ errMsg: 'uploadFile:fail url not in domain list PRIVATE_SECRET_SIGNATURE trace callId' });
    };
    if (hold) hold.push(end); else queueMicrotask(end);
    return { onProgressUpdate(f) { onProgress = f; }, abort() { if (!finished) { finished = true; active--; o.fail({ errMsg: 'abort SECRET' }); } } };
  } };
  const module = { exports: {} };
  const runtime = require('./helpers/transfer-runtime')(auth);
  vm.runInNewContext(fs.readFileSync('miniprogram/utils/direct-upload.js', 'utf8'), { module, wx, Promise, Date, setInterval, clearInterval,
    require: n => n === './auth' ? auth : n === './transfer-runtime' ? runtime : { failure } });
  let expire = false, confirmFailures = 0, preparedHold;
  const call = async (action, input) => {
    requests.push({ action, input }); if (preparedHold) await preparedHold;
    const id = action.startsWith('avatar.') ? 'avatarId' : 'photoId';
    if (action.endsWith('directPrepare')) return { [id]: input[id] || String(++counter), status: 'uploading', upload: {
      url: 'https://test-123.cos.ap-shanghai.myqcloud.com/', expiresAt: Date.now() + (expire ? -1 : 120000), formData: { policy: 'restricted-policy' }
    } };
    if (confirmFailures-- > 0) throw Object.assign(new Error('temporary'), { code: 'SERVICE_ERROR' });
    return { [id]: input[id], status: 'ready' };
  };
  const fsCall = async (method, input) => { assert.equal(method, 'getFileInfo'); assert.equal(input.digestAlgorithm, 'sha1'); return { ...info }; };
  const upload = (path = 'photo.png', progress = () => {}, purpose = 'photo') => module.exports.upload({ tempFilePath: path }, progress, purpose, { call, fsCall });
  return { upload, requests, transfers, diagnostics, info, runtime, peak: () => peak, active: () => active,
    mode: value => { mode = value; }, hold: () => hold = [], release: () => { for (const end of hold.splice(0)) end(); },
    logout: () => { epoch++; for (const fn of listeners) fn(); }, expire: value => { expire = value; },
    confirmFailures: value => { confirmFailures = value; }, preparedHold: value => { preparedHold = value; } };
}
const tick = () => new Promise(r => setImmediate(r));
const denied = (promise, code) => assert.rejects(promise, e => e.code === code);
test('DIRECT客户端：原生文件直传只发授权/确认，无Base64；两并发和重复点击复用', async () => {
  const f = fixture(), progress = []; f.hold();
  const p = f.upload('a.png', n => progress.push(n)), duplicate = f.upload('a.png'), b = f.upload('b.png', () => {}, 'avatar'), queued = f.upload('c.png');
  await tick(); assert.equal(f.transfers.length, 2); assert.equal(f.peak(), 2); assert.equal(f.requests.filter(r => r.action.endsWith('directPrepare')).length, 2);
  f.release(); await tick(); f.release(); const values = await Promise.all([p, duplicate, b, queued]);
  assert.equal(values[0].photoId, values[1].photoId); assert.equal(f.transfers.length, 3); assert(progress.at(-1) === 100);
  assert(progress.every((n, i) => !i || n >= progress[i - 1])); assert(f.requests.every(r => !r.action.endsWith('.chunk')));
  assert(f.transfers.every(t => t.name === 'file' && !('data' in t))); assert.equal(f.active(), 0);
});
test('DIRECT客户端：403提示脱敏，重试重新签发同一暂存目标；确认失败不重传文件', async () => {
  const f = fixture(); f.mode('403'); await denied(f.upload(), 'DIRECT_AUTH');
  f.mode('ok'); f.confirmFailures(1); await f.upload();
  const prepares = f.requests.filter(r => r.action.endsWith('directPrepare')); assert.equal(prepares.length, 2); assert.equal(prepares[1].input.photoId, '1');
  assert.equal(f.transfers.length, 2); assert.equal(f.requests.filter(r => r.action.endsWith('directConfirm')).length, 2);
  assert(!JSON.stringify(f.diagnostics).includes('PRIVATE_SECRET'));
  await f.upload(); assert.equal(f.transfers.length, 2, '确认后再次调用复用，不重复上传');
  f.info.digest = 'b'.repeat(40); await f.upload(); assert.equal(f.transfers.length, 3, '同路径不同字节新登记');
});
test('DIRECT客户端：退出取消活动任务与排队，迟到授权/成功回调不能触发确认', async () => {
  const f = fixture(); f.hold(); const promises = ['a', 'b', 'c'].map(p => f.upload(p));
  const settled = Promise.allSettled(promises); await tick(); f.logout(); f.release();
  const results = await settled; assert(results.every(r => r.status === 'rejected' && r.reason.code === 'SESSION_CHANGED'));
  assert.equal(f.transfers.length, 2); assert.equal(f.active(), 0); assert(!f.requests.some(r => r.action.endsWith('directConfirm')));
  const g = fixture(); let release; g.preparedHold(new Promise(r => { release = r; })); const p = g.upload();
  const rejected = denied(p, 'SESSION_CHANGED'); await tick(); g.logout(); release(); await rejected; assert.equal(g.transfers.length, 0);
});
test('DIRECT客户端：过期授权/缺失文件摘要不开始上传，域名错误给可操作提示', async () => {
  const f = fixture(); f.expire(true); await denied(f.upload(), 'DIRECT_EXPIRED'); assert.equal(f.transfers.length, 0);
  f.expire(false); f.mode('domain'); await denied(f.upload(), 'DIRECT_DOMAIN');
  const g = fixture(); g.info.digest = ''; await denied(g.upload(), 'FILE_RANGE'); assert.equal(g.requests.length, 0);
});
test('TRF12直传：后台中止未完文件并暂停排队，返回重新签同一对象；已完成的不重传',async()=>{
 const f=fixture();f.hold();const jobs=['a','b','c'].map(p=>f.upload(p));await tick();assert.equal(f.transfers.length,2);
 f.runtime.hide();await tick();const count=f.requests.length;await tick();assert.equal(f.active(),0);assert.equal(f.requests.length,count);
 f.runtime.show();await tick();f.release();await tick();f.release();await Promise.all(jobs);assert.equal(f.peak(),2);
 const prepares=f.requests.filter(r=>r.action.endsWith('directPrepare'));assert(prepares.some(r=>r.input.photoId==='1'));assert(prepares.some(r=>r.input.photoId==='2'));const transferred=f.transfers.length;await f.upload('a');assert.equal(f.transfers.length,transferred);
});
