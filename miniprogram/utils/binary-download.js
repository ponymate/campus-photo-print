const auth = require('./auth');
const config = require('../config');
const files = require('./private-files');
const errors = require('./transfer-errors');
const runtime = require('./transfer-runtime');
const { digest } = require('./sha256');
const downloadFile = require('./download-file');
const active = new Set();
auth.onClear(() => { for (const cancel of active) cancel(); });
const failed = code => errors.failure(code, 'photo.download');
function request(url, ticket, start, end, size, guard) {
  return new Promise((resolve, reject) => {
    let task, settled = false, timer, deadline, unwatch;
    const stop = error => { if (settled) return; settled = true; clearInterval(timer); clearTimeout(deadline); unwatch?.(); active.delete(cancel); if (error) reject(error); };
    const cancel = () => { stop(auth.staleError()); task?.abort(); };
    active.add(cancel);
    timer = setInterval(() => { try { guard(); } catch (e) { stop(e); task?.abort(); } }, 150);
    unwatch = runtime.watch(front => { if (!front) { stop(runtime.paused()); task?.abort(); } });
    deadline = setTimeout(() => { stop(failed('NETWORK_ERROR')); task?.abort(); }, 15000);
    try {
      guard();
      if (!runtime.foreground()) { stop(runtime.paused()); return; }
      task = wx.request({ url, method: 'GET', dataType: 'text', responseType: 'arraybuffer', timeout: 15000,
        header: { Authorization: 'Bearer ' + ticket, Range: `bytes=${start}-${end}` },
        success: result => {
          if (settled) return;
          try {
            guard();
            if (result.statusCode !== 206) {
              let code = result.statusCode >= 500 ? 'SERVICE_ERROR' : 'DOWNLOAD_DENIED';
              if (result.data?.byteLength <= 4096) {
                try { const value = JSON.parse(Array.from(new Uint8Array(result.data), c => String.fromCharCode(c)).join('')).error?.code;
                  if (['DOWNLOAD_EXPIRED','SESSION_INVALID','PHOTO_INTEGRITY','DOWNLOAD_UNAVAILABLE'].includes(value)) code = value;
                } catch (_) { /* 非结构化响应不展示原文 */ }
              }
              throw failed(code);
            }
            const headers = Object.fromEntries(Object.entries(result.header || {}).map(([k,v]) => [k.toLowerCase(),v]));
            if (result.data?.byteLength !== end - start + 1 || headers['content-range'] !== `bytes ${start}-${end}/${size}`
              || !/^application\/octet-stream(?:;|$)/i.test(headers['content-type'] || '')
              || digest(new Uint8Array(result.data)) !== headers['x-content-sha256']) throw failed('DOWNLOAD_INTEGRITY');
            stop(); resolve(result.data);
          } catch (e) { stop(e); }
        },
        fail: e => { if (!settled) stop(failed(/url not in domain list/i.test(String(e.errMsg || '')) ? 'DOWNLOAD_DOMAIN' : 'NETWORK_ERROR')); }
      });
    } catch (e) { stop(e); }
  });
}
async function download(id, prefix, idField, options, { call, fsCall }) {
  const before = auth.stamp();
  const guard = () => { if (!auth.current(before)) throw auth.staleError(); if (options.cancelled?.()) throw Object.assign(new Error('已停止读取照片'), { code: 'DOWNLOAD_CANCELLED' }); };
  let info, renewal;
  const prepare = async () => {
    await runtime.wait(guard, options.phase); options.phase?.('确认读取权限…');
    guard(); const next = await call(prefix + '.downloadPrepare', { [idField]: id, transferSize: info?.chunkSize || (options.binaryChunkSize === 1048576 ? 1048576 : 2097152) }); guard();
    if (next.url !== config.binaryDownloadUrl || typeof next.ticket !== 'string' || next.ticket.length > 1500
      || ![1048576, 2097152].includes(next.chunkSize) || !Number.isSafeInteger(next.size) || next.size <= 0 || next.chunkCount !== Math.ceil(next.size / next.chunkSize)
      || !/^[a-f0-9]{64}$/.test(next.hash) || !Number.isSafeInteger(next.expiresAt)
      || (info && (info.size !== next.size || info.hash !== next.hash || info.format !== next.format || info.chunkSize !== next.chunkSize))) throw failed('DOWNLOAD_INTEGRITY');
    info = next;
  };
  const renew = async () => { if (!renewal) renewal = prepare().finally(() => { renewal = null; }); await renewal; };
  await renew(); const filePath = files.path(info.format); let stopped;
  const check = () => { guard(); if (stopped) throw stopped; };
  try {
    const fetchPart = async (index, fileGuard = check) => { try {
      const ready = () => { check(); fileGuard(); };
      ready(); const start = index * info.chunkSize, end = Math.min(start + info.chunkSize, info.size) - 1;
      for (let attempt = 0; ; attempt++) {
        await runtime.wait(ready, options.phase); options.phase?.('连接下载，等待原图数据…'); ready(); const ticket = info.ticket;
        try { return await request(info.url, ticket, start, end, info.size, ready); }
        catch (e) {
          if (e.code === 'TRANSFER_PAUSED') { await runtime.wait(ready, options.phase); attempt--; continue; }
          // 网络失败交由上层转兼容通道，避免同一0%连接再等一轮。
          if (attempt >= 1 || e.code === 'NETWORK_ERROR') throw e;
          if (e.code === 'DOWNLOAD_EXPIRED') { if (info.ticket === ticket) await renew(); }
          else if (!['SERVICE_ERROR','NETWORK_ERROR'].includes(e.code)) throw e;
        }
      }
    } catch (e) { stopped ||= e; throw e; } };
    return await downloadFile.save({ info, filePath, fsCall, fetchPart, guard: check,
      wait: () => runtime.wait(check, options.phase), progress: options.progress, phase: options.phase });
  } catch (e) { files.remove(filePath); auth.invalid(e,before); throw e; }
}
module.exports = { download };
