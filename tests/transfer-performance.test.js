'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const { ImmutableCache, transferIO } = require('../cloudfunctions/shop/lib/immutable-cache');
const { Performance } = require('../cloudfunctions/shop/lib/performance');
const { Access } = require('../cloudfunctions/shop/lib/access');
const { MemoryStore } = require('../cloudfunctions/shop/lib/store');
const { PhotoTransfer } = require('../cloudfunctions/shop/lib/transfer');
const sharp = require('../cloudfunctions/shop/node_modules/sharp');

test('UI10：8MiB以上封存原图可命中限量缓存，超容量仍回源且不能信任错误摘要', async () => {
  const bytes = Buffer.alloc(9 * 1024 * 1024, 18), hash = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  const id = `cloud://env/originals-sealed/${'a'.repeat(24)}/${'b'.repeat(32)}/${hash}`;
  const cache = new ImmutableCache(); let reads = 0;
  const io = transferIO({ downloadFile: async () => { reads++; return { fileContent: bytes }; } }, cache, new Performance());
  await io.get(id); assert.equal(reads, 1); io.rememberSealed(id, bytes, hash);
  for (let i = 0; i < 3; i++) assert.deepEqual(await io.get(id), bytes);
  assert.equal(reads, 1); cache.remember('large', Buffer.alloc(25 * 1024 * 1024)); assert.equal(cache.get('large'), null);
  assert.deepEqual(await io.get(id), bytes); assert.equal(reads, 1);
});

test('PERF：仅内存不可变字节副本，容量/过期淘汰后回源，不保留授权或修改引用', () => {
  let now = 0; const cache = new ImmutableCache({ maxBytes: 6, ttlMs: 10, clock: () => now });
  const input = Buffer.from('abc'); cache.remember('a', input); input[0] = 0;
  const read = cache.get('a'); assert.equal(read.toString(), 'abc'); read[0] = 0;
  assert.equal(cache.get('a').toString(), 'abc'); cache.remember('b', Buffer.from('def')); cache.get('a');
  cache.remember('c', Buffer.from('ghi')); assert.equal(cache.get('b'), null); assert.equal(cache.bytes, 6);
  now = 10; assert.equal(cache.get('a'), null); cache.remember('large', Buffer.alloc(7)); assert.equal(cache.get('large'), null);
  assert.equal(cache.get('c'), null); assert.equal(cache.bytes, 0);
});
test('PERF：显式计时只返回计数/毫秒，关闭时不收集；异常原样传播', async () => {
  const disabled = new Performance(); assert.equal(await disabled.measure('read', () => 42), 42); assert.equal(disabled.result(), undefined);
  const enabled = new Performance(true); const error = new Error('not logged');
  await assert.rejects(enabled.measure('read', () => { throw error; }), e => e === error);
  enabled.count('cacheHit'); assert.equal(enabled.result().operations.read.calls, 1);
  assert(!JSON.stringify(enabled.result()).includes('not logged'));
});

test('DIRECT下载：只把数据库摘要验证一致的封存对象读入限量缓存，旧暂存和错误摘要不缓存', async () => {
  const bytes = Buffer.from('immutable'), hash = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  const id = `cloud://env/originals-sealed/${'a'.repeat(24)}/${'b'.repeat(32)}/${hash}`;
  let reads = 0; const io = transferIO({ downloadFile: async () => { reads++; return { fileContent: bytes }; } }, new ImmutableCache(), new Performance());
  io.rememberSealed(id, bytes, 'bad'); await io.get(id); assert.equal(reads, 1);
  io.rememberSealed('cloud://env/direct-staging/old', bytes, hash); await io.get('cloud://env/direct-staging/old'); assert.equal(reads, 2);
  io.rememberSealed(id, bytes, hash); assert.deepEqual(await io.get(id), bytes); assert.equal(reads, 2);
});

test('PERF：热缓存不能绕过会话/归属，冷缓存回源相同原字节；旧路径不写入缓存', async () => {
  const store = new MemoryStore(), access = new Access(store, { appId: 'test' }), objects = new Map();
  let cache = new ImmutableCache(), downloads = 0;
  const cloud = { async uploadFile({ cloudPath, fileContent }) { objects.set(cloudPath, Buffer.from(fileContent)); return { fileID: cloudPath }; },
    async downloadFile({ fileID }) { downloads++; return { fileContent: Buffer.from(objects.get(fileID)) }; } };
  const alice = { id: 'alice', appId: 'test' }, bob = { id: 'bob', appId: 'test' };
  const token = (await access.accounts.login(alice, 'customer')).token, other = (await access.accounts.login(bob, 'customer')).token;
  const invoke = (action, input, who = alice, credential = token) => access.invoke(who, { action, input, authToken: credential }, ctx =>
    new PhotoTransfer(ctx, transferIO(cloud, cache, new Performance())).invoke(ctx.action, ctx.input));
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#abc' } }).png().toBuffer();
  const p = await invoke('photo.prepare', { name: 'cache.png', size: png.length });
  await invoke('photo.chunk', { photoId: p.photoId, index: 0, data: png.toString('base64') });
  await invoke('photo.confirm', { photoId: p.photoId }); assert.equal(downloads, 0);
  const read = () => invoke('photo.read', { photoId: p.photoId, index: 0 });
  assert.deepEqual(Buffer.from((await read()).data, 'base64'), png);
  await assert.rejects(invoke('photo.read', { photoId: p.photoId, index: 0 }, bob, other), e => e.code === 'NOT_FOUND');
  cache = new ImmutableCache(); assert.deepEqual(Buffer.from((await read()).data, 'base64'), png); assert.equal(downloads, 1);
  const io = transferIO(cloud, cache, new Performance()); await io.put('legacy-id', png); await io.get('legacy-id'); await io.get('legacy-id');
  assert.equal(downloads, 3, '旧可变路径每次回源');
  await access.accounts.logout(alice, token); await assert.rejects(read(), e => e.code === 'SESSION_INVALID'); assert.equal(downloads, 3);
});

test('PERF：传输把共同会话写入放在业务写入后，撤销仍导致快照写冲突并拒绝提交', async () => {
  // 模拟仅写写冲突的快照事务：只读session无法阻止写偏斜，必须保留最后的共同写入。
  class SnapshotStore extends MemoryStore {
    constructor() { super(); this.versions = {}; this.beforeCommit = null; this.writes = []; }
    async atomic(fn) {
      const draft = structuredClone(this.data), versions = { ...this.versions }, writes = [];
      const result = await fn({ get: async (c, id) => structuredClone(draft[c]?.[id] || null), set: async (c, id, v) => { (draft[c] ||= {})[id] = structuredClone(v); writes.push([c, id]); } });
      if (this.beforeCommit) { const hook = this.beforeCommit; this.beforeCommit = null; await hook(); }
      for (const [c, id] of writes) if (this.versions[c + id] !== versions[c + id]) { const e = new Error('conflict'); e.code = 'DATABASE_TRANSACTION_CONFLICT'; throw e; }
      for (const [c, id] of writes) { (this.data[c] ||= {})[id] = draft[c][id]; this.versions[c + id] = (this.versions[c + id] || 0) + 1; }
      this.writes = writes; return result;
    }
  }
  const store = new SnapshotStore(), access = new Access(store, { appId: 'test' }), id = { id: 'a', appId: 'test' };
  const token = (await access.accounts.login(id, 'customer')).token;
  const ctx = await access.accounts.context(id, token, 'customer', { requestReads: true });
  await ctx.store.atomic(tx => tx.set('photoParts', 'one', { id: 'one' })); assert.deepEqual(store.writes.map(x => x[0]), ['photoParts', 'sessions']);
  store.beforeCommit = () => access.accounts.logout(id, token);
  await assert.rejects(ctx.store.atomic(tx => tx.set('photoParts', 'late', { id: 'late' })), e => e.code === 'DATABASE_TRANSACTION_CONFLICT');
  assert.equal(await store.get('photoParts', 'late'), null);
  await assert.rejects(ctx.store.atomic(tx => tx.set('photoParts', 'late', { id: 'late' })), e => e.code === 'SESSION_INVALID');
});
