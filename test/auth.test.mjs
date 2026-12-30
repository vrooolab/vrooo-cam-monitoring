import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashPassword, verifyPassword, UserStore, SessionStore, RateLimiter, parseCookies } from '../dashboard/auth.mjs';

test('hash kata sandi: benar lolos, salah ditolak, salt berbeda tiap hash', async () => {
  const h1 = await hashPassword('kata-sandi-uji');
  const h2 = await hashPassword('kata-sandi-uji');
  assert.notEqual(h1, h2);
  assert.ok(h1.startsWith('scrypt$'));
  assert.equal(await verifyPassword('kata-sandi-uji', h1), true);
  assert.equal(await verifyPassword('kata-sandi-lain', h1), false);
  assert.equal(await verifyPassword('apa saja', 'bukan-hash'), false);
  assert.equal(await verifyPassword('apa saja', 'scrypt$x$8$1$AAAA$AAAA'), false);
});

test('UserStore menyimpan dengan izin 600 dan menolak nama pengguna tidak sah', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cam-users-'));
  try {
    const store = new UserStore(join(dir, 'sub', 'users.json'));
    assert.equal(await store.get('luck'), null);
    await store.set('luck', await hashPassword('rahasia-banget'));
    assert.ok((await store.get('luck')).hash.startsWith('scrypt$'));
    assert.equal(await store.count(), 1);
    assert.equal((await stat(join(dir, 'sub', 'users.json'))).mode & 0o777, 0o600);
    assert.equal(await store.get('__proto__'), null);
    await assert.rejects(store.set('a b', 'x'), /Nama pengguna/);
    assert.ok(!(await readFile(join(dir, 'sub', 'users.json'), 'utf8')).includes('rahasia-banget'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('SessionStore: kedaluwarsa karena menganggur dan karena batas mutlak', () => {
  let t = 1_000_000;
  const sessions = new SessionStore({ idleMs: 1000, absoluteMs: 5000, now: () => t });
  try {
    const s = sessions.create('luck');
    assert.equal(s.id.length, 64);
    t += 900;
    assert.equal(sessions.get(s.id).user, 'luck'); // menyegarkan lastSeen
    t += 900;
    assert.ok(sessions.get(s.id));
    t += 1100;
    assert.equal(sessions.get(s.id), null); // menganggur
    const s2 = sessions.create('luck');
    for (let i = 0; i < 5; i++) { t += 900; assert.ok(sessions.get(s2.id)); } // 4500 ms, masih di bawah batas mutlak
    t += 900;
    assert.equal(sessions.get(s2.id), null); // 5400 ms melewati batas mutlak 5000 meski terus dipakai
    assert.equal(sessions.get(undefined), null);
    assert.equal(sessions.get('tidak-ada'), null);
  } finally {
    sessions.close();
  }
});

test('RateLimiter mengunci setelah batas gagal dan pulih setelah masa kunci', () => {
  let t = 0;
  const limiter = new RateLimiter({ max: 3, windowMs: 60_000, lockMs: 30_000, now: () => t });
  for (let i = 0; i < 2; i++) limiter.fail('ip');
  assert.equal(limiter.check('ip').allowed, true);
  limiter.fail('ip');
  const gate = limiter.check('ip');
  assert.equal(gate.allowed, false);
  assert.equal(gate.retryAfterS, 30);
  assert.equal(limiter.check('lain').allowed, true);
  t += 30_001;
  assert.equal(limiter.check('ip').allowed, true);
  limiter.fail('ip');
  limiter.success('ip');
  assert.equal(limiter.entries.has('ip'), false);
});

test('parseCookies', () => {
  assert.deepEqual(parseCookies('a=1; vrooo_sid=abc; b=x=y'), { a: '1', vrooo_sid: 'abc', b: 'x=y' });
  assert.deepEqual(parseCookies(undefined), {});
});
