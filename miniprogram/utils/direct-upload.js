const auth = require('./auth');
const errors = require('./transfer-errors');
const runtime = require('./transfer-runtime');
const pending = new Map(), active = new Set(), inflight = new Map(), jobs = [];
let running = 0;
function unchanged(before) { if (!auth.current(before)) throw auth.staleError(); }
auth.onClear(() => {
  pending.clear(); inflight.clear(); for (const job of jobs.splice(0)) job.reject(auth.staleError());
  for (const cancel of [...active]) cancel();
});
function schedule(run) {
  const pump = () => {
    while (running < 2 && jobs.length) {
      const job = jobs.shift(); running++;
      Promise.resolve().then(job.run).then(job.resolve, job.reject).finally(() => { running--; pump(); });
    }
  };
  return new Promise((resolve, reject) => { jobs.push({ run, resolve, reject }); pump(); });
}
function transmit(file, grant, before, progress, guard) {
  unchanged(before);
  if (!/^https:\/\/[a-z0-9-]+\.cos\.ap-[a-z]+-?\d*\.myqcloud\.com\/$/.test(grant?.url)
    || !grant.formData || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now()) throw errors.failure('DIRECT_EXPIRED', 'direct.upload');
  return new Promise((resolve, reject) => {
    let task, settled = false, unwatch, timer;
    const finish = (error) => { if (settled) return; settled = true; clearInterval(timer); unwatch?.(); active.delete(cancel); error ? reject(error) : resolve(); };
    const cancel = () => { finish(auth.staleError()); try { task?.abort(); } catch (_) {} };
    active.add(cancel);
    unwatch = runtime.watch(front => { if (!front) { finish(runtime.paused()); task?.abort(); } });
    timer = setInterval(() => { try { guard(); } catch (e) { finish(e); task?.abort(); } }, 200);
    try {
      guard(); if (!runtime.foreground()) { finish(runtime.paused()); return; }
      task = wx.uploadFile({ url: grant.url, filePath: file.tempFilePath, name: 'file', formData: grant.formData,
        success: r => {
          if (settled) return;
          if (!auth.current(before)) return cancel();
          if (r.statusCode !== 204) return finish(errors.failure(r.statusCode === 403 ? 'DIRECT_AUTH' : 'CLOUD_ERROR', 'direct.upload', { platformCode: r.statusCode }));
          progress(95); finish();
        },
        fail: e => {
          if (!auth.current(before)) return cancel();
          finish(errors.failure(/url.*domain|合法域名/i.test(e.errMsg || '') ? 'DIRECT_DOMAIN' : 'NETWORK_ERROR', 'direct.upload'));
        }
      });
      task?.onProgressUpdate?.(p => { if (!settled && auth.current(before)) progress(Math.max(0, Math.min(95, Math.floor(p.progress * 0.95)))); });
    } catch (_) { finish(errors.failure('CLOUD_ERROR', 'direct.upload')); }
  });
}
async function upload(file, progress, purpose, { call, fsCall }, options = {}) {
  const before = auth.stamp(), key = purpose + ':' + file.tempFilePath;
  const guard = () => { unchanged(before); if (options.cancelled?.()) throw Object.assign(new Error('已取消上传'), { code: 'UPLOAD_CANCELLED' }); };
  const existing = inflight.get(key);
  if (existing) { existing.listeners.add(progress); return existing.promise; }
  const listeners = new Set([progress]), notify = value => { for (const listener of listeners) listener(value); };
  const run = async () => {
    await runtime.wait(guard, options.phase); options.phase?.('读取原图'); guard();
    const info = await fsCall('getFileInfo', { filePath: file.tempFilePath, digestAlgorithm: 'sha1' }); unchanged(before);
    if (!Number.isSafeInteger(info.size) || info.size <= 0 || !/^[a-f0-9]{40}$/.test(info.digest)) throw errors.failure('FILE_RANGE', 'digest');
    const idField = purpose + 'Id'; let p = pending.get(key);
    if (!p || p.digest !== info.digest || p.size !== info.size) {
      p = { size: info.size, digest: info.digest }; pending.set(key, p);
    }
    const confirm = async () => {
      for (let attempt = 0; ; attempt++) {
        await runtime.wait(guard, options.phase); options.phase?.('校验并保存原图'); guard();
        try { return await call(purpose + '.directConfirm', { [idField]: p[idField] }); }
        catch (e) { if (attempt || !['NETWORK_ERROR', 'SERVICE_ERROR'].includes(e.code)) throw e; }
      }
    };
    while (!p.transferred) {
      await runtime.wait(guard, options.phase); options.phase?.('准备上传'); guard();
      const prepared = await call(purpose + '.directPrepare', { name: file.name || file.tempFilePath.split('/').pop() || '照片', size: info.size, digest: info.digest,
        ...(p[idField] ? { [idField]: p[idField] } : {}) }); unchanged(before);
      Object.assign(p, { [idField]: prepared[idField] });
      if (prepared.status === 'ready') { notify(100); return prepared; }
      try { options.phase?.('上传原图'); await transmit(file, prepared.upload, before, notify, guard); guard(); p.transferred = true; }
      catch (e) { if (e.code !== 'TRANSFER_PAUSED') throw e; await runtime.wait(guard, options.phase); }
      finally { delete prepared.upload; }
    }
    try { const result = await confirm(); unchanged(before); notify(100); return result; }
    catch (e) { if (['PHOTO_INTEGRITY', 'UPLOAD_INCOMPLETE'].includes(e.code)) p.transferred = false; throw e; }
  };
  options.phase?.('等待上传');
  const entry = { listeners }; entry.promise = schedule(run).finally(() => { if (inflight.get(key) === entry) inflight.delete(key); });
  inflight.set(key, entry); return entry.promise;
}
module.exports = { upload };
