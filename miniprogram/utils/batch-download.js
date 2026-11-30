// 有界窗口：包括下载中、已完成等待保存和正在保存的照片，最多两张。
// 相册始终按输入顺序串行；不让后面的快图无限累积到磁盘。
async function run({ items, current, download, save, cleanup, active = () => {}, result = () => {}, width = 2 }) {
  const pending = new Map(); let ended = false, selected;
  const valid = () => !ended && current();
  const start = index => {
    if (index >= items.length || !valid()) return;
    const item = items[index], state = { progress: 0, phase: '确认读取权限…' };
    const job = { item, state };
    const update = patch => { Object.assign(state, patch); if (valid() && selected === index) active(item, state); };
    job.promise = Promise.resolve().then(() => {
      if (!valid()) return {};
      return Promise.resolve().then(() => download(item, valid, update)).then(file => ({ file }), error => ({ error }));
    }).then(value => { job.value = value; return value; });
    pending.set(index, job);
  };
  try {
    for (let i = 0; i < Math.min(2, Math.max(1, width)); i++) start(i);
    for (let i = 0; i < items.length && valid(); i++) {
      selected = i; const job = pending.get(i); if (!job) break;
      active(job.item, job.state);
      const value = await job.promise;
      if (!valid()) break;
      let error = value.error;
      try { if (!error && value.file) await save(job.item, value.file, valid); }
      catch (e) { error = e; }
      finally { if (value.file) { cleanup(value.file); value.file = null; } }
      pending.delete(i);
      if (!valid()) break;
      result(job.item, error);
      if (['ALBUM_PERMISSION', 'SESSION_INVALID', 'SESSION_CHANGED', 'DOWNLOAD_CANCELLED'].includes(error?.code)) break;
      start(i + Math.min(2, Math.max(1, width)));
    }
  } finally {
    ended = true;
    // 先关闭调度/取消条件，迟到的下载仍必须回收；不把私有文件留在页面缓存。
    await Promise.all([...pending.values()].map(async job => {
      const value = await job.promise; if (value.file) cleanup(value.file);
    }));
    pending.clear();
  }
}
module.exports = { run };
