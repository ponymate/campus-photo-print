'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const { createProbe } = require('../scripts/probes/binary-download');
const { Accounts } = require('../cloudfunctions/shop/lib/accounts');
const { MemoryStore } = require('../cloudfunctions/shop/lib/store');
test('TRF11实验：可信身份签发、HTTP二进制连续范围字节、越界/篡改/退出/过期拒绝', async () => {
  const accounts = new Accounts(new MemoryStore(), { appId: 'app', admins: ['staff'] });
  const identity = { id: 'staff', appId: 'app' }; let now = 100000;
  const probe = createProbe({ accounts, identity: () => identity, secret: crypto.randomBytes(32).toString('hex'), clock: () => now });
  const ordinary = await accounts.login(identity, 'customer');
  await assert.rejects(probe({ action: 'prepare', authToken: ordinary.token }), e => e.code === 'FORBIDDEN');
  const merchant = await accounts.login(identity, 'merchant', ordinary.token);
  const prepared = await probe({ action: 'prepare', authToken: merchant.token });
  const request = (ticket, range) => probe({ httpMethod: 'GET', headers: { Authorization: 'Bearer ' + ticket, Range: range } });
  assert.equal((await request('', 'bytes=0-20')).statusCode, 403);
  assert.equal((await request(prepared.ticket + '0', 'bytes=0-20')).statusCode, 403);
  assert.equal((await request(prepared.ticket, 'bytes=0-1048576')).statusCode, 416);
  assert.equal((await request(prepared.ticket, 'bytes=1-0')).statusCode, 416);
  const collected = [];
  for (const [start, end] of [[0, 1048575], [1048576, 1048600]]) {
    const r = await request(prepared.ticket, `bytes=${start}-${end}`);
    assert.equal(r.statusCode, 206); assert.equal(r.headers['Cache-Control'], 'no-store');
    const bytes = Buffer.from(r.body, 'base64'); assert.equal(bytes.length, end - start + 1);
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), r.headers['X-Content-SHA256']); collected.push(bytes);
  }
  const bytes = Buffer.concat(collected); assert(bytes.every((b, i) => b === i % 251));
  now += 90000; assert.equal((await request(prepared.ticket, 'bytes=0-20')).statusCode, 403); now -= 90000;
  await accounts.logout(identity, merchant.token); assert.equal((await request(prepared.ticket, 'bytes=0-20')).statusCode, 403);
});
