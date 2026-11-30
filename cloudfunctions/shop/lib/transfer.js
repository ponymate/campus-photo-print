'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { requireThat: check } = require('./domain');
const { inspectPhoto } = require('./photos');
const { CHUNK_SIZE, LEGACY_CHUNK_SIZE, MAX_JSON_BYTES, jsonBytes } = require('./transfer-protocol');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// io仅服务端可用：put(path, Buffer)->fileId, get(fileId)->Buffer。
// 旧分块及新直传封存共存；下载仍只返回鉴权后的原始字节。
class PhotoTransfer {
  constructor(context, io) {
    Object.assign(this, context); this.io = io;
    this.collection = 'photos'; this.partsCollection = 'photoParts'; this.storageRoot = 'original-parts';
  }
  storageSize(p) {
    const size = p.chunkSize || LEGACY_CHUNK_SIZE;
    check([CHUNK_SIZE, LEGACY_CHUNK_SIZE].includes(size), 'PHOTO_INTEGRITY', '文件分块信息异常，请联系商家'); return size;
  }
  inspect(bytes) {
    return this.io.measure ? this.io.measure('photoInspect', () => inspectPhoto(bytes)) : inspectPhoto(bytes);
  }
  result(p) { const size = this.storageSize(p); return { photoId: p.id, status: p.status, size: p.size, ...(p.storage === 'direct-v1' ? { storage: p.storage } : {}), chunkSize: size,
    chunkCount: Math.ceil(p.size / size), transferSize: CHUNK_SIZE, width: p.width, height: p.height, format: p.format, hash: p.hash }; }
  async photo(id, ready = false) {
    check(typeof id === 'string' && /^[a-f0-9]{24}$/.test(id), 'INVALID_PHOTO', '照片标识无效');
    if (ready && this.collection === 'photos') return this.service.authorizedPhoto(this.actor, id);
    const p = await this.store.get(this.collection, id);
    check(p && p.ownerId === this.actor.id && ['chunks-v1', 'direct-v1'].includes(p.storage), 'INVALID_PHOTO', '无权处理此上传');
    if (ready) check(p.status === 'ready', 'PHOTO_UNAVAILABLE', '文件尚未准备好，请重试');
    return p;
  }
  async prepare(input) {
    check(typeof input.name === 'string' && input.name.trim() && input.name.length <= 255, 'INVALID_INPUT', '请填写有效文件名');
    check(Number.isSafeInteger(input.size) && input.size > 0, 'INVALID_INPUT', '无法确认原图字节数');
    const p = { id: crypto.randomBytes(12).toString('hex'), ownerId: this.actor.id, name: input.name.trim(),
      storage: 'chunks-v1', size: input.size, chunkSize: CHUNK_SIZE, received: 0, status: 'uploading', createdAt: Date.now(), orderId: null };
    await this.store.atomic(tx => tx.set(this.collection, p.id, p)); return this.result(p);
  }
  async directPrepare(input) {
    check(typeof input.name === 'string' && input.name.trim() && input.name.length <= 255, 'INVALID_INPUT', '请填写有效文件名');
    check(Number.isSafeInteger(input.size) && input.size > 0, 'INVALID_INPUT', '无法确认原图字节数');
    check(typeof input.digest === 'string' && /^[a-f0-9]{40}$/.test(input.digest), 'INVALID_INPUT', '无法确认原图摘要');
    let p = input.photoId ? await this.photo(input.photoId) : null;
    if (p) {
      check(p.storage === 'direct-v1' && p.size === input.size && p.sourceDigest === input.digest, 'INVALID_PHOTO', '此上传与原文件不匹配');
      if (p.status === 'ready') return this.result(p);
      check(p.status === 'uploading', 'INVALID_STATE', '上传状态已变化');
    } else {
      p = { id: crypto.randomBytes(12).toString('hex'), ownerId: this.actor.id, name: input.name.trim(), storage: 'direct-v1',
        size: input.size, sourceDigest: input.digest, chunkSize: CHUNK_SIZE, status: 'uploading', createdAt: Date.now(), orderId: null };
      p.stagingPath = `direct-staging/${this.collection}/${p.id}/${crypto.randomBytes(16).toString('hex')}`;
    }
    await this.verify();
    const issued = await this.io.grant(p.stagingPath, p.size);
    check(!p.stagingFileId || p.stagingFileId === issued.fileId, 'DIRECT_UNAVAILABLE', '上传目标已变化，请重新选择原图');
    await this.store.atomic(async tx => {
      const current = await tx.get(this.collection, p.id);
      check(!current || (current.ownerId === p.ownerId && current.status === 'uploading' && current.stagingPath === p.stagingPath), 'INVALID_STATE', '上传状态已变化');
      await tx.set(this.collection, p.id, { ...(current || p), stagingFileId: issued.fileId });
    });
    return { ...this.result(p), upload: issued.grant };
  }
  async directConfirm(input) {
    check(input.fileId === undefined && input.cloudPath === undefined, 'INVALID_INPUT', '请通过已登记的上传确认照片');
    const p = await this.photo(input.photoId);
    check(p.storage === 'direct-v1', 'INVALID_PHOTO', '上传类型不匹配');
    if (p.status === 'ready') return this.result(p);
    check(p.status === 'uploading', 'INVALID_STATE', '上传状态已变化');
    await this.verify();
    const bytes = await this.io.get(p.stagingFileId);
    check(bytes.length === p.size, 'PHOTO_INTEGRITY', '上传文件尚未完整，请重新上传');
    check(crypto.createHash('sha1').update(bytes).digest('hex') === p.sourceDigest, 'PHOTO_INTEGRITY', '上传文件与所选原图不一致，请重新上传');
    const verified = await this.inspect(bytes); await this.verify();
    // 封存校验过的同一份字节；不复制可能在校验后被旧凭据改写的暂存对象。
    const root = this.collection === 'paymentCodes' ? 'payment-codes-sealed' : this.collection === 'avatars' ? 'avatars-sealed' : 'originals-sealed';
    const fileId = await this.io.put(`${root}/${p.id}/${crypto.randomBytes(16).toString('hex')}/${verified.hash}`, bytes);
    return this.store.atomic(async tx => {
      const current = await tx.get(this.collection, p.id);
      if (current?.status === 'ready') {
        check(current.hash === verified.hash, 'CHUNK_CONFLICT', '此原图已确认，请重新选择照片'); return this.result(current);
      }
      check(current?.ownerId === p.ownerId && current.status === 'uploading' && current.stagingFileId === p.stagingFileId, 'INVALID_STATE', '上传状态已变化');
      const ready = { ...current, ...verified, fileId, status: 'ready' };
      await tx.set(this.collection, p.id, ready); return this.result(ready);
    });
  }
  async chunk(input) {
    const p = await this.photo(input.photoId); const index = input.index; const layout = this.storageSize(p);
    check(p.storage === 'chunks-v1', 'INVALID_PHOTO', '上传类型不匹配');
    check(p.status === 'uploading', 'INVALID_STATE', '照片已确认，不能覆盖');
    check(Number.isSafeInteger(index) && index >= 0 && index < Math.ceil(p.size / layout), 'INVALID_INPUT', '分块序号无效');
    const total = Math.min(layout, p.size - index * layout); const offset = input.offset === undefined ? 0 : input.offset;
    check(Number.isSafeInteger(offset) && offset >= 0 && offset < total && offset % CHUNK_SIZE === 0, 'INVALID_INPUT', '分段位置无效');
    // 无offset保留旧整块协议；新版按固定小段续传旧512KiB记录。
    const size = input.offset === undefined ? total : Math.min(CHUNK_SIZE, total - offset);
    check(typeof input.data === 'string' && input.data.length === Math.ceil(size / 3) * 4, 'INVALID_CHUNK', '分块长度不匹配');
    const bytes = Buffer.from(input.data, 'base64');
    check(bytes.length === size && bytes.toString('base64') === input.data, 'INVALID_CHUNK', '分块编码或长度不匹配');
    const hash = digest(bytes); const key = `${p.id}_${index}`;
    const matches = async part => {
      if (!part) return false;
      if (part.fileId) {
        if (size === total) check(part.hash === hash, 'CHUNK_CONFLICT', '同一分块内容已改变，请重新选择原图');
        else { const saved = await this.part(p, index, part); check(digest(saved.subarray(offset, offset + size)) === hash, 'CHUNK_CONFLICT', '同一分段内容已改变，请重新选择原图'); }
        return true;
      }
      if (size === total) { for (const segment of Object.values(part.segments || {})) check(digest(bytes.subarray(segment.offset, segment.offset + segment.size)) === segment.hash, 'CHUNK_CONFLICT', '已接收分段内容发生变化'); return false; }
      const segment = part.segments?.[offset];
      if (segment) check(segment.hash === hash, 'CHUNK_CONFLICT', '同一分段内容已改变，请重新选择原图');
      return !!segment;
    };
    const before = await this.store.get(this.partsCollection, key);
    if (await matches(before)) return { index, offset, received: true };
    // 路径带内容摘要：并发写不同内容也不会覆盖已接受的块。
    await this.verify();
    const fileId = await this.io.put(`${this.storageRoot}/${p.id}/${index}/${offset}/${hash}`, bytes);
    await this.store.atomic(async tx => {
      const current = await tx.get(this.collection, p.id); const old = await tx.get(this.partsCollection, key);
      check(current?.status === 'uploading', 'INVALID_STATE', '照片已确认，不能覆盖');
      if (await matches(old)) return;
      const segments = { ...old?.segments, [offset]: { offset, size, hash, fileId } };
      const complete = size === total || Object.values(segments).reduce((n, part) => n + part.size, 0) === total;
      const part = size === total ? { hash, fileId } : { segments, complete };
      await tx.set(this.partsCollection, key, { id: key, photoId: p.id, index, size: total, ...part });
      if (complete && !old?.complete) await tx.set(this.collection, p.id, { ...current, received: current.received + 1 });
    });
    return { index, offset, received: true };
  }
  async part(p, index, known) {
    const part = known || await this.store.get(this.partsCollection, `${p.id}_${index}`);
    check(part && part.photoId === p.id && part.index === index, 'UPLOAD_INCOMPLETE', '原图尚未上传完整，请重试');
    const layout = this.storageSize(p); const size = Math.min(layout, p.size - index * layout);
    if (part.fileId) {
      const bytes = await this.io.get(part.fileId);
      check(bytes.length === size && digest(bytes) === part.hash, 'PHOTO_INTEGRITY', '照片分块校验失败，请重试或联系商家'); return bytes;
    }
    const chunks = [];
    for (let offset = 0; offset < size; offset += CHUNK_SIZE) {
      const segment = part.segments?.[offset]; check(segment, 'UPLOAD_INCOMPLETE', '原图尚未上传完整，请重试');
      const bytes = await this.io.get(segment.fileId);
      check(segment.offset === offset && segment.size === Math.min(CHUNK_SIZE, size - offset) && bytes.length === segment.size && digest(bytes) === segment.hash,
        'PHOTO_INTEGRITY', '照片分段校验失败，请重试或联系商家'); chunks.push(bytes);
    }
    return Buffer.concat(chunks);
  }
  async confirm(input) {
    const p = await this.photo(input.photoId);
    check(p.storage === 'chunks-v1', 'INVALID_PHOTO', '上传类型不匹配');
    if (p.status === 'ready') return this.result(p);
    check(p.status === 'uploading' && p.received === Math.ceil(p.size / this.storageSize(p)), 'UPLOAD_INCOMPLETE', '原图尚未上传完整，请重试');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'campus-photo-')); const file = path.join(dir, 'original');
    try {
      for (let i = 0; i < p.received; i += 4) {
        const chunks = await Promise.all(Array.from({ length: Math.min(4, p.received - i) }, (_, j) => this.part(p, i + j)));
        for (const bytes of chunks) await fs.appendFile(file, bytes);
      }
      check((await fs.stat(file)).size === p.size, 'PHOTO_INTEGRITY', '原图长度不匹配');
      const verified = await this.inspect(file);
      return await this.store.atomic(async tx => {
        const current = await tx.get(this.collection, p.id);
        if (current?.status === 'ready') { check(current.hash === verified.hash, 'PHOTO_INTEGRITY', '原图校验不一致'); return this.result(current); }
        check(current?.status === 'uploading' && current.received === p.received, 'INVALID_STATE', '上传状态已变化');
        const ready = { ...current, ...verified, status: 'ready' };
        await tx.set(this.collection, p.id, ready); return this.result(ready);
      });
    } finally {
      // 只删除本次mkdtemp创建的函数本地文件，不涉及云照片保留期限。
      await fs.unlink(file).catch(() => {}); await fs.rmdir(dir).catch(() => {});
    }
  }
  async info(input) {
    const p = await this.photo(input.photoId, true);
    // 已封存记录的大小/摘要由directConfirm校验后写入；准备下载只需元数据，
    // 不预先读取整张原件。实际read/readRange仍逐次鉴权并核验存储字节。
    const sealed = p.storage === 'direct-v1' && Number.isSafeInteger(p.size) && p.size > 0 && /^[a-f0-9]{64}$/.test(p.hash || '')
      && new RegExp(`/(originals-sealed|avatars-sealed|payment-codes-sealed)/[a-f0-9]{24}/[a-f0-9]{32}/${p.hash}$`).test('/' + (p.fileId || ''));
    if (p.storage !== 'chunks-v1' && !sealed) { const bytes = await this.legacy(p); p.size = bytes.length; }
    return { ...this.result(p), chunkSize: CHUNK_SIZE, chunkCount: Math.ceil(p.size / CHUNK_SIZE) };
  }
  async preview(input) {
    const p = await this.photo(input.photoId, true);
    let original;
    if (p.storage === 'chunks-v1') {
      const parts = [];
      for (let i = 0; i < Math.ceil(p.size / this.storageSize(p)); i++) parts.push(await this.part(p, i));
      original = Buffer.concat(parts);
      check(original.length === p.size && digest(original) === p.hash, 'PHOTO_INTEGRITY', '原图校验失败');
    } else original = await this.legacy(p);
    const sharp = require('sharp'); let thumbnail;
    // 仅用于列表展示，不保存到云存储，也绝不替代打印/下载原件。
    for (const width of [480, 320, 160]) {
      thumbnail = await sharp(original, { failOn: 'error' }).rotate()
        .resize({ width, height: width, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 60 }).toBuffer();
      if (thumbnail.length <= 40 * 1024) break;
    }
    check(thumbnail.length <= 40 * 1024, 'TRANSFER_LIMIT', '预览暂时无法显示，请尝试读取原图');
    await this.verify();
    return { photoId: p.id, format: 'jpeg', size: thumbnail.length, data: thumbnail.toString('base64') };
  }
  async legacy(p) {
    const bytes = await this.io.get(p.fileId);
    check(digest(bytes) === p.hash, 'PHOTO_INTEGRITY', '原图校验失败');
    if (p.storage === 'direct-v1') this.io.rememberSealed?.(p.fileId, bytes, p.hash);
    return bytes;
  }
  async read(input) {
    const p = await this.photo(input.photoId, true); const index = input.index;
    check(Number.isSafeInteger(index) && index >= 0, 'INVALID_INPUT', '分块序号无效');
    let bytes;
    if (p.storage === 'chunks-v1') {
      check(index < Math.ceil(p.size / CHUNK_SIZE), 'INVALID_INPUT', '分块序号超出原图');
      const layout = this.storageSize(p); const position = index * CHUNK_SIZE; const storedIndex = Math.floor(position / layout);
      const saved = await this.part(p, storedIndex); bytes = saved.subarray(position % layout, position % layout + CHUNK_SIZE);
    } else {
      const original = await this.legacy(p); p.size = original.length;
      check(index < Math.ceil(p.size / CHUNK_SIZE), 'INVALID_INPUT', '分块序号超出原图'); bytes = original.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE);
    }
    await this.verify(); return { index, size: bytes.length, data: bytes.toString('base64'), hash: digest(bytes) };
  }
  async range({ photoId, start, end, size, hash }) {
    check(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start
      && end - start + 1 <= 2 * 1024 * 1024, 'INVALID_RANGE', '读取范围无效');
    const p = await this.photo(photoId, true); let bytes;
    if (p.storage === 'chunks-v1') {
      check(p.size === size && p.hash === hash && end < p.size, 'PHOTO_INTEGRITY', '原图信息已变化，请重新打开');
      const layout = this.storageSize(p), first = Math.floor(start / layout), last = Math.floor(end / layout), parts = [];
      for (let i = first; i <= last; i += 4) parts.push(...await Promise.all(Array.from({ length: Math.min(4, last - i + 1) }, (_, j) => this.part(p, i + j))));
      bytes = Buffer.concat(parts).subarray(start - first * layout, end - first * layout + 1);
    } else {
      const original = await this.legacy(p);
      check(original.length === size && p.hash === hash && end < original.length, 'PHOTO_INTEGRITY', '原图信息已变化，请重新打开');
      bytes = original.subarray(start, end + 1);
    }
    check(bytes.length === end - start + 1, 'PHOTO_INTEGRITY', '原图分段不完整');
    await this.verify(); return bytes;
  }
  async invoke(action, input) {
    const method = { 'photo.directPrepare': 'directPrepare', 'photo.directConfirm': 'directConfirm', 'photo.prepare': 'prepare', 'photo.chunk': 'chunk', 'photo.confirm': 'confirm', 'photo.info': 'info', 'photo.read': 'read', 'photo.preview': 'preview' }[action];
    // Access统一负责入口与最终交付校验；内部写事务仍单独重新核验会话。
    check(method, 'UNKNOWN_ACTION', '照片接口不存在'); const result = await this[method](input);
    check(jsonBytes({ ok: true, data: result }) <= MAX_JSON_BYTES, 'TRANSFER_LIMIT', '传输分段超出安全范围，请更新小程序后重试'); return result;
  }
}
module.exports = { PhotoTransfer, CHUNK_SIZE };
