'use strict';
const crypto = require('node:crypto');
const { requireThat: check } = require('./domain');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

class Accounts {
  constructor(store, options = {}) {
    this.store = store; this.appId = options.appId; this.admins = new Set(options.admins || []);
    this.clock = options.clock || Date.now;
  }
  identity(identity) {
    check(identity && typeof identity.id === 'string' && identity.id.length > 0 && identity.appId === this.appId,
      'UNAUTHENTICATED', '请使用本小程序的微信身份登录');
  }
  tokenKey(token) {
    check(typeof token === 'string' && /^[a-f0-9]{64}$/.test(token), 'LOGIN_REQUIRED', '请先登录');
    return hash(token);
  }
  userKey(identity) { return hash(`${this.appId}:${identity.id}`); }
  profile(user) { return { accountId: user.accountId, nickname: user.nickname, avatarId: user.avatarId || null,
    version: user.version, createdAt: user.createdAt }; }
  async readSession(identity, token, scope, reader = this.store) {
    this.identity(identity);
    const key = this.tokenKey(token); const session = await reader.get('sessions', key);
    check(session && session.ownerId === identity.id && session.appId === this.appId && !session.revokedAt,
      'SESSION_INVALID', '登录已失效，请重新登录');
    check(['customer', 'merchant'].includes(session.scope), 'SESSION_INVALID', '登录已失效，请重新登录');
    if (session.scope === 'merchant') check(this.admins.has(identity.id), 'SESSION_INVALID', '商家资格已失效，请联系店铺负责人');
    if (scope) check(session.scope === scope, 'FORBIDDEN', scope === 'merchant' ? '请从商家专用入口登录' : '请从普通用户入口登录');
    return { key, session };
  }
  async login(identity, scope, previousToken) {
    this.identity(identity);
    check(['customer', 'merchant'].includes(scope), 'INVALID_INPUT', '登录入口无效');
    if (scope === 'merchant') check(this.admins.has(identity.id), 'FORBIDDEN', '当前微信账号没有商家资格');
    const token = crypto.randomBytes(32).toString('hex'); const key = hash(token); const now = this.clock();
    const accountId = crypto.randomBytes(8).toString('hex');
    return this.store.atomic(async tx => {
      let user = null;
      if (scope === 'customer') {
        const userId = this.userKey(identity); user = await tx.get('users', userId);
        if (!user) user = { id: userId, ownerId: identity.id, accountId, nickname: '校园同学', version: 1, createdAt: now };
        user.lastLoginAt = now; await tx.set('users', userId, user);
      }
      // 切换当前设备的业务身份时撤销旧会话，不影响同账号其他设备。
      if (typeof previousToken === 'string' && /^[a-f0-9]{64}$/.test(previousToken)) {
        const oldKey = hash(previousToken); const old = await tx.get('sessions', oldKey);
        if (old && old.ownerId === identity.id && old.appId === this.appId && !old.revokedAt) {
          old.revokedAt = now || 1; await tx.set('sessions', oldKey, old);
        }
      }
      await tx.set('sessions', key, { id: key, appId: this.appId, ownerId: identity.id, scope,
        createdAt: now, revokedAt: null, revision: 0 });
      return { token, scope, profile: user ? this.profile(user) : null };
    });
  }
  async status(identity, token) {
    if (!token) return { scope: 'guest', profile: null };
    try {
      const { session } = await this.readSession(identity, token);
      const user = session.scope === 'customer' ? await this.store.get('users', this.userKey(identity)) : null;
      await this.readSession(identity, token);
      return { scope: session.scope, profile: user ? this.profile(user) : null };
    } catch (e) {
      if (['LOGIN_REQUIRED', 'SESSION_INVALID', 'UNAUTHENTICATED'].includes(e.code)) return { scope: 'guest', profile: null };
      throw e;
    }
  }
  async logout(identity, token) {
    this.identity(identity);
    if (!token) return { revoked: true };
    const key = this.tokenKey(token);
    await this.store.atomic(async tx => {
      const session = await tx.get('sessions', key);
      if (!session) return;
      check(session.ownerId === identity.id && session.appId === this.appId, 'FORBIDDEN', '无权退出此会话');
      if (!session.revokedAt) { session.revokedAt = this.clock() || 1; await tx.set('sessions', key, session); }
    });
    return { revoked: true };
  }
  async context(identity, token, scope, { requestReads = false, batchReads = false } = {}) {
    const { session } = await this.readSession(identity, token, scope);
    const verify = reader => this.readSession(identity, token, scope, reader);
    const store = {
      // 仅Access包围的传输请求使用：入口/事务/交付各有新查询，不逐get重复同一检查。
      get: async (c, id) => { if (!requestReads && !batchReads) await verify(); return this.store.get(c, id); },
      list: async (...args) => { if (!requestReads && !batchReads) await verify(); return this.store.list(...args); },
      orderSummaries: async (...args) => { if (!batchReads) await verify(); return this.store.orderSummaries(...args); },
      financeSummary: async (...args) => { if (!batchReads) await verify(); return this.store.financeSummary(...args); },
      financeRows: async (...args) => { if (!batchReads) await verify(); return this.store.financeRows(...args); },
      atomic: fn => this.store.atomic(async tx => {
        const current = await verify(tx);
        // 与撤销写入同一会话文档，云事务冲突重试时重新鉴权，避免仅事务外检查的竞态。
        const fence = () => tx.set('sessions', current.key, { ...current.session, revision: current.session.revision + 1 });
        if (!requestReads) { await fence(); return fn(tx); }
        // 传输事务最后才写共同文档以缩短持锁；仍以同一快照写入，不能省掉此撤销冲突边界。
        const result = await fn(tx); await fence(); return result;
      }, { retryTransferResource: requestReads })
    };
    return { actor: { id: identity.id, role: session.scope === 'merchant' ? 'admin' : 'user' }, store, verify };
  }
  async getProfile(identity, token) {
    const ctx = await this.context(identity, token, 'customer');
    const user = await ctx.store.get('users', this.userKey(identity)); await ctx.verify();
    check(user, 'NOT_FOUND', '用户资料不存在'); return this.profile(user);
  }
  async updateProfile(identity, token, input) {
    const ctx = await this.context(identity, token, 'customer');
    check(input && typeof input === 'object' && !Array.isArray(input)
      && Object.keys(input).every(k => ['key', 'version', 'nickname', 'avatarId'].includes(k)), 'INVALID_INPUT', '仅可修改本人昵称和头像');
    check(typeof input.key === 'string' && input.key.length > 0 && input.key.length <= 100, 'INVALID_INPUT', '资料提交标识无效');
    check(Number.isSafeInteger(input.version) && input.version > 0, 'INVALID_INPUT', '请刷新个人资料后重试');
    const changes = {};
    if (Object.hasOwn(input, 'nickname')) {
      check(typeof input.nickname === 'string' && Array.from(input.nickname).length <= 32 && !/[\u0000-\u001f\u007f-\u009f]/u.test(input.nickname),
        'INVALID_INPUT', '昵称请使用32字以内的普通文字，不含控制字符');
      changes.nickname = input.nickname.trim() || '校园同学';
    }
    if (Object.hasOwn(input, 'avatarId')) {
      check(input.avatarId === null || (typeof input.avatarId === 'string' && /^[a-f0-9]{24}$/.test(input.avatarId)),
        'INVALID_INPUT', '头像引用无效，请重新选择');
      changes.avatarId = input.avatarId;
    }
    check(Object.keys(changes).length > 0, 'INVALID_INPUT', '没有需要保存的资料');
    const fingerprint = hash(JSON.stringify({ version: input.version, ...changes }));
    const result = await ctx.store.atomic(async tx => {
      const key = this.userKey(identity); const user = await tx.get('users', key);
      check(user, 'NOT_FOUND', '用户资料不存在');
      if (user.lastProfileMutation?.key === input.key) {
        check(user.lastProfileMutation.fingerprint === fingerprint, 'IDEMPOTENCY_CONFLICT', '此提交标识已用于不同资料');
        return this.profile(user);
      }
      check(user.version === input.version, 'PROFILE_CHANGED', '资料已在其他操作中更新，请刷新后重新编辑');
      if (changes.avatarId) {
        const avatar = await tx.get('avatars', changes.avatarId);
        check(avatar && avatar.ownerId === identity.id && avatar.status === 'ready' && avatar.storage === 'chunks-v1',
          'INVALID_AVATAR', '头像未上传完整或不属于本人，请重新选择');
      }
      const next = { ...user, ...changes, version: user.version + 1, updatedAt: this.clock(),
        lastProfileMutation: { key: input.key, fingerprint } };
      await tx.set('users', key, next); return this.profile(next);
    });
    await ctx.verify(); return result;
  }
}
module.exports = { Accounts };
