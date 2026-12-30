// Autentikasi dashboard: hash kata sandi (scrypt), penyimpanan pengguna, session, dan pembatas percobaan masuk.
import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const scryptAsync = promisify(scrypt);
const N = 2 ** 15;
const R = 8;
const P = 1;
const KEY_LENGTH = 32;
const MAX_MEM = 128 * 1024 * 1024;

export const USERNAME_PATTERN = /^[a-z0-9._-]{1,32}$/i;
export const MIN_PASSWORD_LENGTH = 8;

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, KEY_LENGTH, { N, r: R, p: P, maxmem: MAX_MEM });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, keyB64] = parts.map((part, i) => (i >= 1 && i <= 3 ? Number(part) : part));
  if (![n, r, p].every((v) => Number.isInteger(v) && v > 0)) return false;
  const salt = Buffer.from(saltB64, 'base64');
  const expected = Buffer.from(keyB64, 'base64');
  if (expected.length === 0) return false;
  const key = await scryptAsync(password, salt, expected.length, { N: n, r, p, maxmem: MAX_MEM });
  return timingSafeEqual(key, expected);
}

export class UserStore {
  constructor(file) {
    this.file = file;
  }

  async #read() {
    try {
      return JSON.parse(await readFile(this.file, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      throw err;
    }
  }

  async get(username) {
    const users = await this.#read();
    return Object.hasOwn(users, username) ? users[username] : null;
  }

  async count() {
    return Object.keys(await this.#read()).length;
  }

  async set(username, passwordHash) {
    if (!USERNAME_PATTERN.test(username)) throw new Error('Nama pengguna harus 1-32 karakter: huruf, angka, titik, garis bawah, atau strip');
    const users = await this.#read();
    users[username] = { hash: passwordHash, updatedAt: new Date().toISOString() };
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(users, null, 2), { mode: 0o600 });
    await rename(tmp, this.file);
  }
}

export class SessionStore {
  constructor({ idleMs = 8 * 3600e3, absoluteMs = 24 * 3600e3, now = Date.now } = {}) {
    this.idleMs = idleMs;
    this.absoluteMs = absoluteMs;
    this.now = now;
    this.sessions = new Map();
    this.sweeper = setInterval(() => this.sweep(), 60e3);
    this.sweeper.unref();
  }

  create(user) {
    const id = randomBytes(32).toString('hex');
    const t = this.now();
    this.sessions.set(id, { user, csrf: randomBytes(24).toString('hex'), createdAt: t, lastSeen: t });
    return { id, ...this.sessions.get(id) };
  }

  get(id) {
    if (!id) return null;
    const session = this.sessions.get(id);
    if (!session) return null;
    const t = this.now();
    if (t - session.lastSeen > this.idleMs || t - session.createdAt > this.absoluteMs) {
      this.sessions.delete(id);
      return null;
    }
    session.lastSeen = t;
    return session;
  }

  destroy(id) {
    this.sessions.delete(id);
  }

  sweep() {
    const t = this.now();
    for (const [id, s] of this.sessions) {
      if (t - s.lastSeen > this.idleMs || t - s.createdAt > this.absoluteMs) this.sessions.delete(id);
    }
  }

  close() {
    clearInterval(this.sweeper);
  }
}

export class RateLimiter {
  constructor({ max = 5, windowMs = 10 * 60e3, lockMs = 10 * 60e3, now = Date.now } = {}) {
    this.max = max;
    this.windowMs = windowMs;
    this.lockMs = lockMs;
    this.now = now;
    this.entries = new Map();
  }

  check(key) {
    const e = this.entries.get(key);
    if (e?.lockedUntil && e.lockedUntil > this.now()) {
      return { allowed: false, retryAfterS: Math.ceil((e.lockedUntil - this.now()) / 1000) };
    }
    return { allowed: true, retryAfterS: 0 };
  }

  fail(key) {
    const t = this.now();
    let e = this.entries.get(key);
    if (!e || t - e.firstAt > this.windowMs || (e.lockedUntil && e.lockedUntil <= t)) e = { count: 0, firstAt: t, lockedUntil: 0 };
    e.count++;
    if (e.count >= this.max) e.lockedUntil = t + this.lockMs;
    this.entries.set(key, e);
  }

  success(key) {
    this.entries.delete(key);
  }
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}
