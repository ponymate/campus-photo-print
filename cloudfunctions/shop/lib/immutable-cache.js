'use strict';
// 仅由本进程刚上传的内容寻址块填充。不是持久存储，也不缓存任何授权决定。
class ImmutableCache {
  constructor({ maxBytes = 24 * 1024 * 1024, ttlMs = 10 * 60 * 1000, clock = Date.now } = {}) {
    this.maxBytes = maxBytes; this.ttlMs = ttlMs; this.clock = clock; this.bytes = 0; this.items = new Map();
  }
  remove(key) { const item = this.items.get(key); if (item) { this.bytes -= item.bytes.length; this.items.delete(key); } }
  remember(key, bytes) {
    this.remove(key); if (bytes.length > this.maxBytes) return;
    const now = this.clock();
    for (const [id, item] of this.items) if (now - item.createdAt >= this.ttlMs) this.remove(id);
    while (this.bytes + bytes.length > this.maxBytes) this.remove(this.items.keys().next().value);
    this.items.set(key, { bytes: Buffer.from(bytes), createdAt: now }); this.bytes += bytes.length;
  }
  get(key) {
    const item = this.items.get(key); if (!item) return null;
    if (this.clock() - item.createdAt >= this.ttlMs) { this.remove(key); return null; }
    this.items.delete(key); this.items.set(key, item); return Buffer.from(item.bytes);
  }
}
function transferIO(cloud, cache, performance) {
  const sealed = fileId => /\/(originals-sealed|avatars-sealed)\/[a-f0-9]{24}\/[a-f0-9]{32}\/[a-f0-9]{64}$/.test(fileId);
  return {
    measure: (name, operation) => performance.measure(name, operation),
    rememberSealed: (fileId, bytes, hash) => {
      // 只允许服务端封存路径，且与可信数据库摘要一致；暂存/旧可变对象不可读穿缓存。
      if (sealed(fileId) && require('node:crypto').createHash('sha256').update(bytes).digest('hex') === hash) cache.remember(fileId, bytes);
    },
    put: async (cloudPath, fileContent) => {
      const fileId = await performance.measure('storageUpload', async () => (await cloud.uploadFile({ cloudPath, fileContent })).fileID);
      // 只接受服务端生成的内容寻址新块，旧可变fileId对象绝不填充缓存。
      if (/^(original-parts|avatar-parts)\/[a-f0-9]{24}\/\d+\/\d+\/[a-f0-9]{64}$/.test(cloudPath)
        || /^(originals-sealed|avatars-sealed)\/[a-f0-9]{24}\/[a-f0-9]{32}\/[a-f0-9]{64}$/.test(cloudPath)) cache.remember(fileId, fileContent);
      return fileId;
    },
    get: async fileID => {
      const hit = cache.get(fileID); if (hit) { performance.count('cacheHit'); return hit; }
      return performance.measure('storageDownload', async () => (await cloud.downloadFile({ fileID })).fileContent);
    }
  };
}
module.exports = { ImmutableCache, transferIO };
