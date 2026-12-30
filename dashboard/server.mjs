#!/usr/bin/env node
// Dashboard monitoring kamera VROOO.
// Browser hanya berbicara dengan server ini. Aliran kamera diteruskan (proxy) dari agent di tiap Raspberry Pi
// dengan token agent, sehingga token tidak pernah sampai ke browser dan agent tidak perlu dibuka ke pengguna.

// Nama .local (mDNS) yang tidak bisa di-resolve memblokir satu thread DNS Node selama ±5 detik. Threadpool bawaan hanya 4,
// jadi beberapa perangkat offline bisa membuat perangkat yang hidup ikut kehabisan thread. Harus diatur sebelum threadpool dipakai.
process.env.UV_THREADPOOL_SIZE ||= '16';

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve, normalize, extname, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { UserStore, SessionStore, RateLimiter, hashPassword, verifyPassword, parseCookies } from './auth.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const COOKIE_NAME = 'vrooo_sid';
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/** config/devices.json (lokal, tidak masuk git); bila belum ada, pakai config/devices.example.json. */
export function defaultDevicesFile(root) {
  const own = join(root, 'config', 'devices.json');
  return existsSync(own) ? own : join(root, 'config', 'devices.example.json');
}

export function loadDevices(file) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed.devices) || parsed.devices.length === 0) throw new Error(`${file}: "devices" harus berisi minimal satu perangkat`);
  const ids = new Set();
  return parsed.devices.map((d) => {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(d.id ?? '')) throw new Error(`${file}: id perangkat tidak valid: ${d.id}`);
    if (ids.has(d.id)) throw new Error(`${file}: id ganda: ${d.id}`);
    ids.add(d.id);
    if (typeof d.host !== 'string' || !d.host) throw new Error(`${file}: perangkat ${d.id} tidak punya host`);
    return {
      id: d.id, label: d.label ?? d.id, host: d.host, port: Number(d.port ?? 8081), enabled: d.enabled !== false,
      detectorPort: Number(d.detectorPort ?? 8082), detector: d.detector !== false,
    };
  });
}

function describeError(err) {
  const code = err?.cause?.code ?? err?.code;
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'Tidak ada respons (timeout)';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'Nama host tidak ditemukan';
  if (code === 'ECONNREFUSED') return 'Koneksi ditolak (agent belum berjalan)';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return 'Perangkat tidak terjangkau di jaringan';
  return `Gagal terhubung (${code ?? err?.message ?? 'tidak diketahui'})`;
}

export function createDashboard(opts) {
  const {
    devices,
    agentToken,
    dataDir,
    publicDir = join(HERE, 'public'),
    cookieSecure = false,
    idleHours = 8,
    now = Date.now,
    failBackoffMs = 8000,
  } = opts;
  if (!agentToken || agentToken.length < 16) throw new Error('AGENT_TOKEN wajib diisi (minimal 16 karakter)');

  const users = new UserStore(join(dataDir, 'users.json'));
  const sessions = new SessionStore({ idleMs: idleHours * 3600e3, now });
  const limiter = new RateLimiter({ now });
  const dummyHash = hashPassword(randomBytes(12).toString('hex')); // menyamakan waktu bila pengguna tidak ada
  const agentAuth = { authorization: `Bearer ${agentToken}` };
  const byId = new Map(devices.map((d) => [d.id, d]));

  const securityHeaders = {
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
  };

  const json = (res, code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const redirect = (res, location, headers = {}) => {
    res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', ...headers });
    res.end();
  };
  async function sendFile(res, file, type) {
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': type ?? MIME[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(body);
    } catch {
      json(res, 404, { error: 'Tidak ditemukan' });
    }
  }

  // Penolakan permintaan lintas situs (CSRF). Browser modern mengirim Sec-Fetch-Site dan itu yang paling andal:
  // Origin bisa bernilai "null" pada POST sesitus bila kebijakan referrer ketat. Tanpa Sec-Fetch-Site, pakai Origin.
  const sameOrigin = (req) => {
    const site = req.headers['sec-fetch-site'];
    if (site) return site === 'same-origin' || site === 'none';
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  };

  async function readForm(req, limit = 4096) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw Object.assign(new Error('Badan permintaan terlalu besar'), { status: 413 });
      chunks.push(chunk);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  }

  async function handleLogin(req, res) {
    const ip = req.socket.remoteAddress ?? 'unknown';
    if (!sameOrigin(req)) return json(res, 403, { error: 'Origin tidak cocok' });
    const gate = limiter.check(ip);
    if (!gate.allowed) {
      console.warn(`[login] diblokir sementara ip=${ip}`);
      return redirect(res, '/login?e=2');
    }
    let form;
    try {
      form = await readForm(req);
    } catch (err) {
      return json(res, err.status ?? 400, { error: err.message });
    }
    const username = String(form.get('username') ?? '');
    const password = String(form.get('password') ?? '');
    const record = username.length <= 32 ? await users.get(username) : null;
    const ok = await verifyPassword(password, record?.hash ?? (await dummyHash));
    if (!record || !ok) {
      limiter.fail(ip);
      console.warn(`[login] gagal ip=${ip} user=${JSON.stringify(username.slice(0, 32))}`);
      return redirect(res, '/login?e=1');
    }
    limiter.success(ip);
    const session = sessions.create(username);
    console.log(`[login] berhasil ip=${ip} user=${username}`);
    const cookie = [
      `${COOKIE_NAME}=${session.id}`,
      'HttpOnly',
      'SameSite=Strict',
      'Path=/',
      `Max-Age=${Math.floor(sessions.absoluteMs / 1000)}`,
      cookieSecure ? 'Secure' : null,
    ].filter(Boolean).join('; ');
    return redirect(res, '/', { 'Set-Cookie': cookie });
  }

  // ---- penjaga koneksi ----
  // Perangkat yang gagal terhubung (host tidak ketemu, timeout, ditolak) tidak dicoba lagi selama failBackoffMs, dan kegagalan itu
  // dipakai bersama oleh semua jenis poll ke host yang sama. Permintaan yang masih berjalan ke host yang sama juga dipakai bersama,
  // sehingga polling cepat tidak menumpuk pencarian DNS yang macet.
  // Galat tingkat host (DNS gagal, host tidak terjangkau) berlaku untuk semua port perangkat itu. Galat lain (koneksi ditolak,
  // timeout) hanya untuk port yang bersangkutan: detektor mati tidak boleh membuat agent yang hidup tampak mati.
  const HOST_LEVEL = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);
  const failures = new Map(); // "host" atau "host:port" -> { at, error }
  const inflight = new Map(); // kunci -> Promise
  const lastFailure = (host, port) => failures.get(host) ?? failures.get(`${host}:${port}`) ?? null;
  function shared(key, host, port, run) {
    if (inflight.has(key)) return inflight.get(key);
    const p = run().then((out) => {
      const fkey = out.hostLevel ? host : `${host}:${port}`;
      if (out.connectFailed) failures.set(fkey, { at: Date.now(), error: out.error });
      else { failures.delete(host); failures.delete(`${host}:${port}`); }
      return out;
    }).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }
  const failure = (err) => ({ error: describeError(err), connectFailed: true, hostLevel: HOST_LEVEL.has(err?.cause?.code ?? err?.code) });

  // ---- status perangkat ----
  async function pollDevice(d) {
    const base = { id: d.id, label: d.label, host: d.host, port: d.port, enabled: d.enabled, detector: d.detector !== false };
    if (!d.enabled) return { ...base, reachable: false, agent: null, error: null };
    const probe = () => shared(`status:${d.id}`, d.host, d.port, async () => {
      try {
        const r = await fetch(`http://${d.host}:${d.port}/status`, { headers: agentAuth, signal: AbortSignal.timeout(2500) });
        if (r.status === 401) return { error: 'Token agent ditolak (token berbeda)' };
        if (!r.ok) return { error: `Agent menjawab ${r.status}` };
        return { agent: await r.json() };
      } catch (err) {
        return failure(err);
      }
    });
    const last = lastFailure(d.host, d.port);
    if (last) { // gagal sebelumnya: jawab segera, coba ulang di latar belakang setelah masa jeda (poll tidak ikut menunggu timeout)
      if (Date.now() - last.at >= failBackoffMs) probe();
      return { ...base, reachable: false, agent: null, error: last.error };
    }
    const out = await probe();
    return out.agent ? { ...base, reachable: true, agent: out.agent, error: null } : { ...base, reachable: false, agent: null, error: out.error };
  }

  let cache = { at: 0, promise: null };
  function pollAll() {
    if (cache.promise && Date.now() - cache.at < 1000) return cache.promise;
    cache = { at: Date.now(), promise: Promise.all(devices.map(pollDevice)) };
    return cache.promise;
  }

  // ---- hasil deteksi (detektor YOLO di tiap Pi, port detectorPort) ----
  const DET_FIELDS = ['ready', 'error', 'imgsz', 'classes', 'counts', 'totals', 'crossings', 'line', 'roi', 'detections',
    'fps', 'inferMs', 'totalMs', 'skipped', 'motion', 'tracks', 'tempC', 'throttled', 'slowFactor', 'model', 'version'];
  async function pollDetector(d) {
    const base = { id: d.id, available: false, data: null, error: null };
    if (!d.enabled || !d.detector) return { ...base, error: 'Detektor tidak diaktifkan' };
    const probe = () => shared(`det:${d.id}`, d.host, d.detectorPort, async () => {
      try {
        const r = await fetch(`http://${d.host}:${d.detectorPort}/detections`, { headers: agentAuth, signal: AbortSignal.timeout(2500) });
        if (r.status === 401) return { error: 'Token detektor ditolak' };
        if (!r.ok) return { error: `Detektor menjawab ${r.status}` };
        const full = await r.json();
        return { data: Object.fromEntries(DET_FIELDS.filter((k) => k in full).map((k) => [k, full[k]])) };
      } catch (err) {
        return failure(err);
      }
    });
    const last = lastFailure(d.host, d.detectorPort);
    if (last) {
      if (Date.now() - last.at >= failBackoffMs) probe();
      return { ...base, error: last.error };
    }
    const out = await probe();
    return out.data ? { ...base, available: true, data: out.data } : { ...base, error: out.error };
  }
  let detCache = { at: 0, promise: null };
  function pollAllDetectors() {
    if (detCache.promise && Date.now() - detCache.at < 400) return detCache.promise;
    detCache = { at: Date.now(), promise: Promise.all(devices.map(pollDetector)) };
    return detCache.promise;
  }

  // ---- proxy aliran kamera ----
  function proxy(req, res, device, upstreamPath) {
    const up = http.request(
      { host: device.host, port: device.port, path: upstreamPath, method: 'GET', headers: agentAuth, timeout: 5000 },
      (ur) => {
        if (ur.statusCode !== 200) {
          ur.resume();
          return json(res, ur.statusCode === 503 ? 503 : 502, { error: `Agent menjawab ${ur.statusCode}` });
        }
        res.writeHead(200, {
          'Content-Type': ur.headers['content-type'] ?? 'application/octet-stream',
          'Cache-Control': 'no-store',
        });
        ur.on('error', () => res.destroy());
        ur.pipe(res);
      },
    );
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', (err) => {
      if (!res.headersSent) json(res, 502, { error: describeError(err) });
      else res.destroy();
    });
    res.on('close', () => up.destroy());
    up.end();
  }

  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://dashboard');
    const path = url.pathname;
    for (const [k, v] of Object.entries(securityHeaders)) res.setHeader(k, v);

    if (req.method === 'GET' && path.startsWith('/assets/')) {
      const root = resolve(publicDir, 'assets');
      const file = resolve(root, normalize(decodeURIComponent(path.slice('/assets/'.length))));
      if (!file.startsWith(root + sep)) return json(res, 403, { error: 'Dilarang' });
      return sendFile(res, file);
    }

    const sid = parseCookies(req.headers.cookie)[COOKIE_NAME];
    const session = sessions.get(sid);

    if (path === '/login') {
      if (req.method === 'POST') return handleLogin(req, res);
      if (req.method === 'GET') return session ? redirect(res, '/') : sendFile(res, join(publicDir, 'login.html'));
      return json(res, 405, { error: 'Metode tidak diizinkan' });
    }

    if (!session) {
      if (path.startsWith('/api/') || path.startsWith('/stream/') || path.startsWith('/snapshot/')) {
        return json(res, 401, { error: 'Belum masuk' });
      }
      return redirect(res, '/login');
    }

    if (req.method === 'GET' && path === '/') return sendFile(res, join(publicDir, 'index.html'));
    if (req.method === 'GET' && path === '/api/me') return json(res, 200, { user: session.user, csrf: session.csrf });
    if (req.method === 'GET' && path === '/api/devices') return json(res, 200, { devices: await pollAll(), at: Date.now() });
    if (req.method === 'GET' && path === '/api/detections') return json(res, 200, { detections: await pollAllDetectors(), at: Date.now() });

    const resetMatch = /^\/api\/detections\/([A-Za-z0-9_-]+)\/reset$/.exec(path);
    if (req.method === 'POST' && resetMatch) {
      if (!sameOrigin(req) || req.headers['x-csrf-token'] !== session.csrf) return json(res, 403, { error: 'CSRF tidak valid' });
      const device = byId.get(resetMatch[1]);
      if (!device || !device.enabled || !device.detector) return json(res, 404, { error: 'Perangkat tidak ditemukan atau detektor nonaktif' });
      try {
        const r = await fetch(`http://${device.host}:${device.detectorPort}/reset`, { method: 'POST', headers: agentAuth, signal: AbortSignal.timeout(2500) });
        detCache = { at: 0, promise: null };
        return json(res, r.ok ? 200 : 502, r.ok ? { ok: true } : { error: `Detektor menjawab ${r.status}` });
      } catch (err) {
        return json(res, 502, { error: describeError(err) });
      }
    }

    if (req.method === 'POST' && path === '/logout') {
      if (!sameOrigin(req) || req.headers['x-csrf-token'] !== session.csrf) return json(res, 403, { error: 'CSRF tidak valid' });
      sessions.destroy(sid);
      res.writeHead(204, { 'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`, 'Cache-Control': 'no-store' });
      return res.end();
    }

    const media = /^\/(stream|snapshot)\/([A-Za-z0-9_-]+)$/.exec(path);
    if (req.method === 'GET' && media) {
      const device = byId.get(media[2]);
      if (!device || !device.enabled) return json(res, 404, { error: 'Perangkat tidak ditemukan atau dinonaktifkan' });
      return proxy(req, res, device, media[1] === 'stream' ? '/stream.mjpeg' : '/snapshot.jpg');
    }

    return json(res, 404, { error: 'Tidak ditemukan' });
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      console.error('[error]', err);
      if (!res.headersSent) json(res, 500, { error: 'Kesalahan server' });
      else res.destroy();
    });
  });

  return {
    server,
    users,
    sessions,
    close() {
      sessions.close();
      server.closeAllConnections?.();
      return new Promise((r) => server.close(() => r()));
    },
  };
}

if (import.meta.main) {
  const root = resolve(HERE, '..');
  const env = process.env;
  let dashboard;
  try {
    const devices = loadDevices(env.DEVICES_FILE ?? defaultDevicesFile(root));
    dashboard = createDashboard({
      devices,
      agentToken: env.AGENT_TOKEN ?? '',
      dataDir: env.DATA_DIR ?? join(root, 'data'),
      cookieSecure: env.COOKIE_SECURE === '1',
      idleHours: Number(env.SESSION_IDLE_HOURS ?? 8),
    });
  } catch (err) {
    console.error(`Konfigurasi dashboard salah: ${err.message}`);
    console.error('Jalankan `npm run setup` untuk membuat .env dengan token.');
    process.exit(1);
  }
  const host = env.DASHBOARD_HOST ?? '127.0.0.1';
  const port = Number(env.DASHBOARD_PORT ?? 8080);
  if ((await dashboard.users.count()) === 0) console.warn('Belum ada pengguna. Buat dengan: npm run user:add -- <nama>');
  dashboard.server.listen(port, host, () => console.log(`Dashboard kamera VROOO: http://${host}:${port}/`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => dashboard.close().then(() => process.exit(0)));
}
