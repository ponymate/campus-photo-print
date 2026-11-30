const { SHA256 } = require('./sha256');
const errors = require('./transfer-errors');
const LOCAL_SIZE = 64 * 1024;
const VERIFY_SIZE = 256 * 1024;
const invalid = () => errors.failure('DOWNLOAD_INTEGRITY', 'download.file');

// 最多两段预取+一段顺序写入；不并发/越过文件尾写入同一个句柄。
async function save({ info, filePath, fsCall, fetchPart, guard, wait, progress = () => {}, phase = () => {} }) {
  let written = 0;
  let fd, ended = false, stopped;
  const pending = new Map();
  const check = () => { guard(); if (stopped) throw stopped; if (ended) throw Object.assign(new Error('已停止读取照片'), { code: 'DOWNLOAD_CANCELLED' }); };
  const prefetch = index => {
    if (index >= info.chunkCount) return;
    pending.set(index, Promise.resolve().then(() => { check(); return fetchPart(index, check); })
      .then(bytes => ({ bytes }), error => { stopped ||= error; return { error }; }));
  };
  try {
    guard(); await wait(); phase('准备本机文件…');
    fd = (await fsCall('open', { filePath, flag: 'w' })).fd;
    guard();
    prefetch(0); prefetch(1);
    for (let index = 0; index < info.chunkCount; index++) {
      check(); await wait();
      const result = await pending.get(index); pending.delete(index);
      check(); if (result.error) throw result.error;
      const bytes = result.bytes;
      const expected = Math.min(info.chunkSize, info.size - index * info.chunkSize);
      if (Object.prototype.toString.call(bytes) !== '[object ArrayBuffer]' || bytes.byteLength !== expected) throw invalid();
      // 当前段开始落盘时预取后段，让磁盘和网络重叠；不积攒整件原图。
      prefetch(index + 2);
      for (let offset = 0; offset < bytes.byteLength; offset += LOCAL_SIZE) {
        await wait(); check(); phase('正在接收并保存原图…');
        const length = Math.min(LOCAL_SIZE, bytes.byteLength - offset);
        // 使用独立可写缓冲区，避免原生请求返回的缓冲区被文件桥复用。
        const local = new Uint8Array(length); local.set(new Uint8Array(bytes, offset, length));
        const saved = await fsCall('write', { fd, data: local.buffer, offset: 0, length, position: written }, filePath);
        if (saved.bytesWritten !== length) throw invalid();
        check(); written += length; progress(Math.floor(written / info.size * 99));
      }
    }
    await fsCall('close', { fd }); fd = undefined;
    guard(); phase('正在检查本机文件…');
    if (written !== info.size || (await fsCall('stat', { path: filePath })).stats.size !== info.size) throw invalid();
    const hash = new SHA256(); phase('正在校验原图…');
    for (let position = 0; position < info.size; position += VERIFY_SIZE) {
      await wait(); guard();
      const length = Math.min(VERIFY_SIZE, info.size - position);
      const result = await fsCall('readFile', { filePath, position, length });
      guard();
      if (Object.prototype.toString.call(result.data) !== '[object ArrayBuffer]' || result.data.byteLength !== length) throw invalid();
      hash.update(new Uint8Array(result.data));
    }
    if (hash.hex() !== info.hash) throw invalid();
    guard(); progress(100); return filePath;
  } finally {
    ended = true; pending.clear();
    // 退出/取消不能跳过关闭；生产适配器对close使用独立的清理时限。
    if (fd !== undefined) await fsCall('close', { fd }).catch(() => {});
  }
}
module.exports = { save, LOCAL_SIZE, VERIFY_SIZE };
