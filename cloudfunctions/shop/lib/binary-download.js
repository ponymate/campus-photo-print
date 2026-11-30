'use strict';
const crypto = require('node:crypto');
const { requireThat: check, BusinessError } = require('./domain');
const { PhotoTransfer } = require('./transfer');
const { AvatarTransfer } = require('./avatars');
const { ShopService } = require('./service');
const SIZE = 1024 * 1024, MAX_SIZE = 2 * SIZE, TTL = 120000;
const PATH = '/photo-download-v1';
class BinaryDownload {
  constructor(access, io, { secret, url, clock = Date.now }) { Object.assign(this, { access, io, secret, url, clock }); }
  configured() {
    check(/^[a-f0-9]{64}$/.test(this.secret || '') && /^https:\/\/[a-z0-9-]+\.ap-shanghai\.app\.tcloudbase\.com\/photo-download-v1$/.test(this.url || ''),
      'DOWNLOAD_UNAVAILABLE', '下载通道暂未就绪，请稍后重试');
  }
  sign(payload) { return crypto.createHmac('sha256', this.secret).update(payload).digest('hex'); }
  async prepare(ctx, token) {
    this.configured();
    const kind = ctx.action.startsWith('avatar.') ? 'avatar' : 'photo', id = ctx.input[kind + 'Id'];
    const info = await new (kind === 'avatar' ? AvatarTransfer : PhotoTransfer)(ctx, this.io).info({ photoId: id });
    check(Number.isSafeInteger(info.size) && info.size > 0 && /^[a-f0-9]{64}$/.test(info.hash), 'PHOTO_INTEGRITY', '原图信息不完整');
    const expiresAt = this.clock() + TTL;
    const chunkSize = ctx.input.transferSize === MAX_SIZE ? MAX_SIZE : SIZE;
    const value = { v: 1, key: this.access.accounts.tokenKey(token), scope: ctx.actor.role === 'admin' ? 'merchant' : 'customer', kind, id,
      size: info.size, hash: info.hash, expiresAt, chunkSize };
    const payload = Buffer.from(JSON.stringify(value)).toString('base64url');
    await ctx.verify();
    return { url: this.url, ticket: payload + '.' + this.sign(payload), size: info.size, format: info.format, hash: info.hash,
      chunkSize, chunkCount: Math.ceil(info.size / chunkSize), expiresAt };
  }
  parse(header) {
    const match = /^Bearer ([A-Za-z0-9_-]{1,1000})\.([a-f0-9]{64})$/.exec(header || '');
    check(match && crypto.timingSafeEqual(Buffer.from(match[2], 'hex'), Buffer.from(this.sign(match[1]), 'hex')), 'DOWNLOAD_DENIED', '下载验证未通过，请重新打开照片');
    let ticket; try { ticket = JSON.parse(Buffer.from(match[1], 'base64url').toString()); } catch (_) { /* 统一拒绝非法票据 */ }
    check(ticket?.v === 1 && /^[a-f0-9]{64}$/.test(ticket.key) && ['customer', 'merchant'].includes(ticket.scope)
      && ['photo', 'avatar'].includes(ticket.kind) && !(ticket.scope === 'merchant' && ticket.kind === 'avatar')
      && /^[a-f0-9]{24}$/.test(ticket.id) && /^[a-f0-9]{64}$/.test(ticket.hash) && Number.isSafeInteger(ticket.size) && ticket.size > 0
      && (ticket.chunkSize === undefined || [SIZE, MAX_SIZE].includes(ticket.chunkSize))
      && Number.isSafeInteger(ticket.expiresAt) && ticket.expiresAt <= this.clock() + TTL, 'DOWNLOAD_DENIED', '下载验证未通过');
    check(ticket.expiresAt > this.clock(), 'DOWNLOAD_EXPIRED', '本次读取授权已到期，请重试'); return ticket;
  }
  async context(ticket) {
    const accounts = this.access.accounts;
    // 身份从经签名绑定的服务端会话记录取得，不信任HTTP头中的OPENID。
    const verify = async () => {
      const session = await accounts.store.get('sessions', ticket.key);
      check(session && session.appId === accounts.appId && !session.revokedAt && session.scope === ticket.scope,
        'SESSION_INVALID', '登录已失效，请重新登录');
      check(session.scope !== 'merchant' || accounts.admins.has(session.ownerId), 'SESSION_INVALID', '工作台访问权限已变化');
      check(ticket.expiresAt > this.clock(), 'DOWNLOAD_EXPIRED', '本次读取授权已到期，请重试'); return session;
    };
    const session = await verify(), store = accounts.store;
    return { actor: { id: session.ownerId, role: session.scope === 'merchant' ? 'admin' : 'user' }, store, verify,
      service: new ShopService(store, this.access.options) };
  }
  async http(event) {
    const headers = { 'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' };
    try {
      this.configured(); check(event.httpMethod === 'GET', 'DOWNLOAD_DENIED', '读取方式无效');
      const input = Object.fromEntries(Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
      const ticket = this.parse(input.authorization), ctx = await this.context(ticket);
      const range = /^bytes=(\d{1,16})-(\d{1,16})$/.exec(input.range || '');
      const start = range && Number(range[1]), end = range && Number(range[2]);
      check(range && Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end && end < ticket.size && end - start + 1 <= (ticket.chunkSize || SIZE),
        'INVALID_RANGE', '读取范围无效');
      const transfer = new (ticket.kind === 'avatar' ? AvatarTransfer : PhotoTransfer)(ctx, this.io);
      const bytes = await transfer.range({ photoId: ticket.id, start, end, size: ticket.size, hash: ticket.hash });
      await ctx.verify();
      return { statusCode: 206, isBase64Encoded: true, headers: { ...headers,
        'Content-Range': `bytes ${start}-${end}/${ticket.size}`, 'X-Content-SHA256': crypto.createHash('sha256').update(bytes).digest('hex') }, body: bytes.toString('base64') };
    } catch (e) {
      const code = e instanceof BusinessError ? e.code : 'SERVICE_ERROR';
      return { statusCode: code === 'DOWNLOAD_EXPIRED' ? 401 : code === 'INVALID_RANGE' ? 416 : code === 'SERVICE_ERROR' || code === 'DOWNLOAD_UNAVAILABLE' ? 503 : 403,
        headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ error: { code,
          message: e instanceof BusinessError ? e.message : '下载暂时不可用，请稍后重试' } }) };
    }
  }
}
module.exports = { BinaryDownload, PATH, SIZE, MAX_SIZE, TTL };
