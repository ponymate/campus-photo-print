'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const { CloudStore } = require('../cloudfunctions/shop/lib/store');
test('CloudStore仅对SDK包装的明确事务冲突作有限退避，并重新校验业务会话', async () => {
  let tries = 0; let callbacks = 0;
  const db = { async runTransaction(callback) { tries++; const result = await callback({});
    if (tries < 3) throw { errCode: -501001, errMsg: 'database transaction conflict' }; return result; } };
  assert.equal(await new CloudStore(db).atomic(() => { callbacks++; return 42; }), 42); assert.equal(callbacks, 3);
  let active = true; tries = 0; callbacks = 0;
  db.runTransaction = async callback => { tries++; const result = await callback({}); active = false;
    if (tries === 1) throw { errCode: -501001, errMsg: 'database transaction conflict' }; return result; };
  await assert.rejects(new CloudStore(db).atomic(() => { callbacks++; if (!active) { const e = new Error('会话已撤销'); e.code = 'SESSION_INVALID'; throw e; } }), e => e.code === 'SESSION_INVALID');
  assert.equal(callbacks, 2);
});
test('CloudStore不把资源/权限/未知错误当事务冲突重试，持续冲突最多三次', async () => {
  for (const error of [{ errCode: -501001, errMsg: 'resource unavailable' }, { code: 'FORBIDDEN' }, new Error('unknown')]) {
    let tries = 0; const db = { runTransaction() { tries++; return Promise.reject(error); } };
    await assert.rejects(new CloudStore(db).atomic(() => {}), e => e === error); assert.equal(tries, 1);
  }
  let tries = 0; const db = { runTransaction() { tries++; return Promise.reject({ errCode: -501001, errMsg: 'database transaction conflict' }); } };
  await assert.rejects(new CloudStore(db).atomic(() => {}), e => e.errCode === -501001); assert.equal(tries, 3);
});

test('PERF：仅显式幂等传输事务有限重试泛化资源错误，重跑整笔并尊重撤销', async () => {
  let tries = 0, callbacks = 0, retries = 0;
  const performance = { measure: (name, fn) => fn(), count: () => retries++ };
  const db = { async runTransaction(fn) { tries++; const result = await fn({}); if (tries === 1) throw { errCode: -501001, errMsg: 'resource system error' }; return result; } };
  assert.equal(await new CloudStore(db, performance).atomic(() => { callbacks++; return 'accepted'; }, { retryTransferResource: true }), 'accepted');
  assert.equal(callbacks, 2); assert.equal(retries, 1);
  let active = true; tries = 0;
  db.runTransaction = async fn => { tries++; const result = await fn({}); active = false; throw { errCode: -501001 }; };
  await assert.rejects(new CloudStore(db).atomic(() => { if (!active) throw { code: 'SESSION_INVALID' }; }, { retryTransferResource: true }), e => e.code === 'SESSION_INVALID');
  assert.equal(tries, 2);
  tries = 0; db.runTransaction = async () => { tries++; throw { errCode: -501001 }; };
  await assert.rejects(new CloudStore(db).atomic(() => {}, { retryTransferResource: true }), e => e.errCode === -501001); assert.equal(tries, 3);
  for (const error of [{ code: 'FORBIDDEN' }, { code: 'SESSION_INVALID' }, new Error('unknown')]) {
    tries = 0; db.runTransaction = async () => { tries++; throw error; };
    await assert.rejects(new CloudStore(db).atomic(() => {}, { retryTransferResource: true }), e => e === error); assert.equal(tries, 1);
  }
});
