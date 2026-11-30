const config = require('../config');
const transport = require('./transport');
const auth = require('./auth');
const { CHUNK_SIZE, LEGACY_CHUNK_SIZE } = require('./transfer-protocol');
const errors = require('./transfer-errors');
async function call(action, input = {}) {
  const before = auth.stamp();
  try {
    const data = await transport.request(action, input, before.token);
    if (!auth.current(before)) throw auth.staleError();
    return data;
  } catch (e) { auth.invalid(e, before); throw e; }
}
const privateFiles = require('./private-files');
const uploads = new Map();
const transferWrites = new Map();
auth.onClear(() => {
  uploads.clear();
  for (const queue of transferWrites.values()) for (const job of queue.jobs.splice(0)) job.reject(auth.staleError());
  transferWrites.clear();
});
const fsCall = (method, input) => new Promise((resolve, reject) => {
  try {
    const fs = wx.getFileSystemManager();
    if (typeof fs[method] !== 'function') return reject(errors.failure('FILE_API_UNAVAILABLE', method));
    fs[method]({ ...input, success: resolve, fail: e => reject(errors.fileFailure(e, method)) });
  } catch (e) { reject(errors.fileFailure(e, method)); }
});
function unchanged(before) { if (!auth.current(before)) throw auth.staleError(); }
function transferCall(action, input, before, guard = () => {}) {
  if (!/^(photo|avatar|paymentCode)\.(prepare|chunk|confirm)$/.test(action)) return call(action, input);
  // 全会话最多两个在途写请求；逐块仍由后端事务重新鉴权并保留撤销写冲突边界。
  let queue = transferWrites.get(before.token);
  if (!queue) { queue = { active: 0, jobs: [] }; transferWrites.set(before.token, queue); }
  const pump = () => {
    while (queue.active < 2 && queue.jobs.length) {
      const job = queue.jobs.shift(); queue.active++;
      Promise.resolve().then(job.run).then(job.resolve, job.reject).finally(() => {
        queue.active--; pump();
        if (!queue.active && !queue.jobs.length && transferWrites.get(before.token) === queue) transferWrites.delete(before.token);
      });
    }
  };
  return new Promise((resolve, reject) => {
    queue.jobs.push({ resolve, reject, run: () => { unchanged(before); guard(); return call(action, input); } }); pump();
  });
}
async function retry(action, input, before, guard = () => {}) {
  for (let attempt = 0; ; attempt++) {
    unchanged(before); guard();
    try { return await transferCall(action, input, before, guard); } catch (e) {
      if (attempt >= 1 || !['SERVICE_ERROR', 'NETWORK_ERROR'].includes(e.code)) throw e;
    }
  }
}
async function upload(file, progress = () => {}, purpose = 'photo', options = {}) {
  if (config.mode === 'cloud' && config.directUpload) return require('./direct-upload').upload(file, progress, purpose, { call, fsCall }, options);
  const idField = purpose + 'Id';
  const cacheKey = purpose + ':' + file.tempFilePath;
  const before = auth.stamp();
  const size = (await fsCall('stat', { path: file.tempFilePath })).stats.size;
  unchanged(before);
  let pending = uploads.get(cacheKey);
  let reused = true;
  if (!pending || !auth.current(pending.before) || pending.size !== size) {
    const prepared = await transferCall(purpose + '.prepare', { name: file.name || file.tempFilePath.split('/').pop() || '照片', size }, before);
    pending = { ...prepared, before, size }; uploads.set(cacheKey, pending); reused = false;
  }
  // 确认响应丢失后，先尝试确认；块未全上传才继续逐块幂等补传。
  if (reused) {
    try { const done = await transferCall(purpose + '.confirm', { [idField]: pending[idField] }, before); unchanged(before); progress(100); return done; }
    catch (e) { if (e.code !== 'UPLOAD_INCOMPLETE') throw e; }
  }
  if (![CHUNK_SIZE, LEGACY_CHUNK_SIZE].includes(pending.chunkSize) || pending.chunkCount !== Math.ceil(size / pending.chunkSize)) throw errors.failure('FILE_RANGE', 'prepare');
  const opened = await fsCall('open', { filePath: file.tempFilePath, flag: 'r' });
  let next = 0; let completed = 0; let stopped;
  const guard = () => { unchanged(before); if (stopped) throw stopped; };
  const worker = async () => {
    try {
      while (next < Math.ceil(size / CHUNK_SIZE)) {
        guard(); const position = next++ * CHUNK_SIZE;
        const index = Math.floor(position / pending.chunkSize), offset = position % pending.chunkSize;
        const length = Math.min(CHUNK_SIZE, size - position);
        const part = await fsCall('read', { fd: opened.fd, arrayBuffer: new ArrayBuffer(length), offset: 0, position, length });
        guard();
        if (part.bytesRead !== length || Object.prototype.toString.call(part.arrayBuffer) !== '[object ArrayBuffer]' || part.arrayBuffer.byteLength !== length) {
          throw errors.failure('FILE_RANGE', 'read', { expectedBytes: length, actualBytes: part.bytesRead });
        }
        const encoded = wx.arrayBufferToBase64(part.arrayBuffer);
        if (typeof encoded !== 'string' || encoded.length !== Math.ceil(length / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw errors.failure('FILE_RANGE', 'encode');
        await retry(purpose + '.chunk', { [idField]: pending[idField], index, offset, data: encoded }, before, guard);
        unchanged(before); completed += length; progress(Math.floor(completed / size * 95));
      }
    } catch (error) { stopped ||= error; }
  };
  try {
    await Promise.all([worker(), worker()]); if (stopped) throw stopped;
  } finally { await fsCall('close', { fd: opened.fd }).catch(() => {}); }
  const ready = await retry(purpose + '.confirm', { [idField]: pending[idField] }, before); unchanged(before); progress(100); return ready;
}
async function downloadAsset(id, prefix, idField, options = {}) {
  const started = auth.stamp();
  const deadline = require('./transfer-deadline');
  const check = () => { unchanged(started); if (options.cancelled?.()) throw Object.assign(new Error('已停止读取照片'), { code: 'DOWNLOAD_CANCELLED' }); };
  const readCall = (action, input) => deadline(() => call(action, input), check, 20000, () => errors.failure('NETWORK_ERROR', action));
  const readFs = (method, input, cleanupPath) => deadline(() => fsCall(method, input), method === 'close' ? () => {} : check, 20000,
    () => errors.failure('FILE_TIMEOUT', method), value => {
      const path = cleanupPath || input.filePath;
      const remove = () => { if (path) privateFiles.remove(path); };
      if (method === 'open' && value?.fd !== undefined) fsCall('close', { fd: value.fd }).then(remove, remove);
      else if (method === 'write' || method === 'open') remove();
    });
  if (config.mode === 'cloud' && config.binaryDownload && !options.compatible) {
    try { return await require('./binary-download').download(id, prefix, idField, options, { call: readCall, fsCall: readFs }); }
    catch (e) {
      unchanged(started); if (options.cancelled?.()) throw Object.assign(new Error('已停止读取照片'), { code: 'DOWNLOAD_CANCELLED' });
      if (!['NETWORK_ERROR', 'DOWNLOAD_DOMAIN', 'DOWNLOAD_UNAVAILABLE', 'SERVICE_ERROR', 'CLOUD_ERROR'].includes(e.code)) throw e;
      options.phase?.('快速通道未连通，正改用兼容下载…'); options.progress?.(0);
    }
  }
  const before = auth.stamp();
  const runtime = require('./transfer-runtime');
  const guard = () => { unchanged(before); if (options.cancelled?.()) throw Object.assign(new Error('已停止读取照片'), { code: 'DOWNLOAD_CANCELLED' }); };
  await runtime.wait(guard, options.phase);
  options.phase?.('确认读取权限…');
  const info = await readCall(prefix + '.info', { ...options.input, [idField]: id });
  guard();
  if (info.chunkSize !== CHUNK_SIZE || !Number.isSafeInteger(info.size) || info.size <= 0 || info.chunkCount !== Math.ceil(info.size / CHUNK_SIZE)) throw errors.failure('TRANSFER_LIMIT', prefix + '.info');
  const filePath = privateFiles.path(info.format);
  try {
    const fetchPart = async (index, fileGuard = guard) => {
      const ready = () => { guard(); fileGuard(); };
      ready(); const position = index * info.chunkSize;
      await runtime.wait(ready, options.phase); options.phase?.('兼容通道正在接收原图'); ready();
      let part;
      try { part = await readCall(prefix + '.read', { ...options.input, [idField]: id, index }); }
      catch (e) { if (runtime.foreground()) throw e; await runtime.wait(ready, options.phase); ready(); part = await readCall(prefix + '.read', { ...options.input, [idField]: id, index }); }
      ready();
      const expected = Math.min(info.chunkSize, info.size - position);
      if (typeof part.data !== 'string' || part.data.length !== Math.ceil(expected / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(part.data)) throw errors.failure('DOWNLOAD_INTEGRITY', prefix + '.read');
      const bytes = wx.base64ToArrayBuffer(part.data);
      if (part.index !== index || part.size !== expected || bytes.byteLength !== expected) throw errors.failure('DOWNLOAD_INTEGRITY', prefix + '.read');
      return bytes;
    };
    return await require('./download-file').save({ info, filePath, fsCall: readFs, fetchPart, guard,
      wait: () => runtime.wait(guard, options.phase), progress: options.progress, phase: options.phase });
  } catch (e) { privateFiles.remove(filePath); throw e; }
}
const photoPrefix = scope => scope === 'merchant' ? 'merchant.photo' : 'photo';
const download = (photoId, scope, options) => downloadAsset(photoId, photoPrefix(scope), 'photoId', options);
const photoInfo = (photoId, scope) => call(photoPrefix(scope) + '.info', { photoId });
async function previewPhoto(photoId, scope) {
  const before = auth.stamp(); const part = await call(photoPrefix(scope) + '.preview', { photoId });
  if (part.format !== 'jpeg' || !Number.isSafeInteger(part.size) || part.size < 1 || part.size > 40 * 1024
    || typeof part.data !== 'string' || part.data.length !== Math.ceil(part.size / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(part.data)) throw errors.failure('DOWNLOAD_INTEGRITY', 'photo.preview');
  const bytes = wx.base64ToArrayBuffer(part.data);
  if (bytes.byteLength !== part.size) throw errors.failure('DOWNLOAD_INTEGRITY', 'photo.preview');
  const file = privateFiles.path('jpeg');
  try { unchanged(before); await fsCall('writeFile', { filePath: file, data: bytes }); unchanged(before); return file; }
  catch (e) { privateFiles.remove(file); throw e; }
}
const uploadAvatar = (file, progress) => upload(file, progress, 'avatar');
const downloadAvatar = avatarId => downloadAsset(avatarId, 'avatar', 'avatarId');
function confirm(title, content) { return new Promise(resolve => wx.showModal({ title, content, success: r => resolve(r.confirm) })); }
function key() { return `${Date.now()}_${Math.random().toString(36).slice(2)}`; }
function error(page, e) { page.setData({ error: errors.message(e), busy: false }); }
function money(cents) { return (Number(cents || 0) / 100).toFixed(2); }
async function pay(orderId) {
  const intent = await call('payment.intent', { orderId });
  if (intent.mode === 'mock') {
    const ok = await confirm('模拟支付 · 不发生资金交易', `本次模拟金额 ¥${money(intent.amount)}，仅用于开发验证。`);
    return call('payment.mock', { orderId, result: ok ? 'success' : 'cancel' });
  }
  if (intent.mode === 'manual') return intent;
  if (intent.mode !== 'wechat') throw new Error('支付尚未接入，此订单没有收款');
  await new Promise((resolve, reject) => wx.requestPayment({ ...intent.parameters, success: resolve, fail: reject }));
  // 客户端成功提示不能直接标记订单已付款。
  return call('payment.query', { orderId });
}
const waitTransfer = (guard, phase) => require('./transfer-runtime').wait(guard, phase);
async function contactShop() {
  try { const meta = await call('public.meta'); const wechat = meta.contact?.wechat;
    wx.showModal({ title: '联系店铺', content: wechat ? `微信号：${wechat}\n复制后可在微信中搜索添加，沟通时请提供订单编号。` : '店铺尚未填写联系微信，请稍后再来查看。', showCancel: Boolean(wechat), confirmText: wechat ? '复制微信号' : '知道了',
      success: r => { if (wechat && r.confirm) wx.setClipboardData({ data: wechat, fail: () => wx.showToast({ title: '复制未成功，请长按或手动记录', icon: 'none' }) }); } });
  } catch (e) { wx.showToast({ title: '联系信息暂未加载，请稍后重试', icon: 'none' }); }
}
const downloadPaymentCode = (id, scope, orderId) => downloadAsset(id, scope === 'merchant' ? 'merchant.paymentCode' : 'paymentCode', 'paymentCodeId', { compatible: true, input: { ...(orderId ? { orderId } : {}) } });
module.exports = { downloadPaymentCode, call, upload, download, photoInfo, previewPhoto, uploadAvatar, downloadAvatar, confirm, key, error, errorMessage: errors.message, money, pay, config, auth, waitTransfer, contactShop };
