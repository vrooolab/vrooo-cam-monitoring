import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgent, loadConfig } from '../agent/agent.mjs';
import { createDashboard } from '../dashboard/server.mjs';
import { hashPassword } from '../dashboard/auth.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_FFMPEG = join(HERE, 'fixtures', 'fake-ffmpeg.mjs');
const FAILING_FFMPEG = join(HERE, 'fixtures', 'failing-ffmpeg.mjs');
const TOKEN = 'token-uji-yang-cukup-panjang-0123456789';
const PASSWORD = 'kata-sandi-uji-123';

let agent, failingAgent, dashboard, dataDir, base, agentBase, fakeDetector;
const resets = [];

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

before(async () => {
  agent = createAgent(loadConfig({ AGENT_TOKEN: TOKEN, SOURCE: 'test', FFMPEG_BIN: FAKE_FFMPEG, AGENT_PORT: '0', IDLE_STOP_S: '1' }));
  const agentPort = await listen(agent.server);
  agentBase = `http://127.0.0.1:${agentPort}`;

  // agent kedua: ffmpeg selalu gagal, untuk menguji pelaporan galat
  failingAgent = createAgent(loadConfig({ AGENT_TOKEN: TOKEN, SOURCE: 'test', FFMPEG_BIN: FAILING_FFMPEG, AGENT_PORT: '0' }));
  const failingPort = await listen(failingAgent.server);

  // port yang pasti tertutup (port rendah seperti 1 ditolak fetch sebagai "bad port")
  const probe = http.createServer();
  const closedPort = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));

  // detektor palsu: JSON seperti detector.py (plus bidang rahasia yang TIDAK boleh diteruskan dashboard)
  fakeDetector = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401); return res.end('{}'); }
    if (req.method === 'POST' && req.url === '/reset') { resets.push(Date.now()); res.writeHead(200); return res.end('{"ok":true}'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ready: true, counts: { motorcycle: 1, car: 0, heavy: 0 }, totals: { motorcycle: 3, car: 2, heavy: 1 }, line: null, crossings: null,
      detections: [{ id: 7, class: 'motorcycle', conf: 0.8, box: [0.1, 0.2, 0.3, 0.4], confirmed: true }], fps: 2, secret: 'tidak-boleh-bocor',
    }));
  });
  const detectorPort = await listen(fakeDetector);

  dataDir = await mkdtemp(join(tmpdir(), 'cam-e2e-'));
  dashboard = createDashboard({
    agentToken: TOKEN,
    dataDir,
    devices: [
      { id: 'cam-ok', label: 'Kamera OK', host: '127.0.0.1', port: agentPort, enabled: true, detector: true, detectorPort },
      { id: 'cam-nodet', label: 'Agent hidup, detektor mati', host: '127.0.0.1', port: agentPort, enabled: true, detector: true, detectorPort: closedPort },
      { id: 'cam-bad', label: 'Kamera Galat', host: '127.0.0.1', port: failingPort, enabled: true, detector: false },
      { id: 'cam-down', label: 'Tidak Ada', host: '127.0.0.1', port: closedPort, enabled: true, detector: true, detectorPort: closedPort },
      { id: 'cam-off', label: 'Nonaktif', host: '127.0.0.1', port: closedPort, enabled: false },
    ],
  });
  await dashboard.users.set('tester', await hashPassword(PASSWORD));
  base = `http://127.0.0.1:${await listen(dashboard.server)}`;
});

after(async () => {
  await dashboard.close();
  await agent.close();
  await failingAgent.close();
  fakeDetector.closeAllConnections?.();
  await new Promise((r) => fakeDetector.close(r));
  await rm(dataDir, { recursive: true, force: true });
});

const bearer = { authorization: `Bearer ${TOKEN}` };

async function login(password = PASSWORD, extra = {}) {
  return fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...extra },
    body: new URLSearchParams({ username: 'tester', password }),
  });
}

async function readParts(response, count) {
  const reader = response.body.getReader();
  let buf = Buffer.alloc(0);
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf = Buffer.concat([buf, value]);
    if (buf.toString('latin1').split('--frame').length - 1 >= count + 1) break;
  }
  await reader.cancel();
  return buf;
}

test('agent: tanpa token atau token salah ditolak', async () => {
  assert.equal((await fetch(`${agentBase}/status`)).status, 401);
  assert.equal((await fetch(`${agentBase}/status`, { headers: { authorization: 'Bearer salah' } })).status, 401);
  assert.equal((await fetch(`${agentBase}/status`, { method: 'POST', headers: bearer })).status, 405);
  assert.equal((await fetch(`${agentBase}/tidak-ada`, { headers: bearer })).status, 404);
});

test('agent: status siaga, snapshot JPEG, lalu berhenti sendiri saat menganggur', async () => {
  let status = await (await fetch(`${agentBase}/status`, { headers: bearer })).json();
  assert.equal(status.state, 'idle');
  assert.equal(status.cameraPresent, true);

  const snap = await fetch(`${agentBase}/snapshot.jpg`, { headers: bearer });
  assert.equal(snap.status, 200);
  assert.equal(snap.headers.get('content-type'), 'image/jpeg');
  const bytes = Buffer.from(await snap.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xd8]);
  assert.deepEqual([...bytes.subarray(-2)], [0xff, 0xd9]);

  status = await (await fetch(`${agentBase}/status`, { headers: bearer })).json();
  assert.equal(status.state, 'streaming');
  assert.deepEqual(status.resolution, { width: 320, height: 240 });

  await new Promise((r) => setTimeout(r, 1500)); // IDLE_STOP_S=1
  status = await (await fetch(`${agentBase}/status`, { headers: bearer })).json();
  assert.equal(status.state, 'idle');
  assert.equal(status.viewers, 0);
});

test('agent: aliran multipart berisi frame JPEG berturut-turut', async () => {
  const res = await fetch(`${agentBase}/stream.mjpeg`, { headers: bearer });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^multipart\/x-mixed-replace; boundary=frame$/);
  const body = await readParts(res, 3);
  assert.ok(body.toString('latin1').split('--frame').length - 1 >= 3);
  assert.ok(body.includes(Buffer.from([0xff, 0xd8, 0xff])));
});

test('agent: ffmpeg yang gagal dilaporkan sebagai galat, bukan macet', async () => {
  const addr = failingAgent.server.address();
  const url = `http://127.0.0.1:${addr.port}`;
  const snap = await fetch(`${url}/snapshot.jpg`, { headers: bearer });
  assert.equal(snap.status, 503);
  const status = await (await fetch(`${url}/status`, { headers: bearer })).json();
  assert.equal(status.state, 'error');
  assert.match(status.error, /kamera tidak bisa dibuka/);
});

test('dashboard: tanpa login semua ditolak atau dialihkan', async () => {
  const home = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(home.status, 303);
  assert.equal(home.headers.get('location'), '/login');
  for (const path of ['/api/devices', '/api/me', '/stream/cam-ok', '/snapshot/cam-ok']) {
    assert.equal((await fetch(`${base}${path}`)).status, 401, path);
  }
  const page = await fetch(`${base}/login`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(`${base}/assets/style.css`)).status, 200);
  assert.equal((await fetch(`${base}/assets/..%2f..%2fpackage.json`)).status, 403);
});

test('dashboard: login, status perangkat, proxy aliran dan snapshot, logout', async () => {
  const bad = await login('salah-total');
  assert.equal(bad.status, 303);
  assert.equal(bad.headers.get('location'), '/login?e=1');

  assert.equal((await login(PASSWORD, { origin: 'http://situs-lain.example' })).status, 403);
  assert.equal((await login(PASSWORD, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await login(PASSWORD, { origin: 'null' })).status, 403, 'tanpa Sec-Fetch-Site, Origin null ditolak');
  // perilaku browser nyata: Origin "null" pada POST sesitus, tetapi Sec-Fetch-Site menyatakan same-origin
  const viaBrowser = await login(PASSWORD, { origin: 'null', 'sec-fetch-site': 'same-origin' });
  assert.equal(viaBrowser.status, 303);
  assert.equal(viaBrowser.headers.get('location'), '/');

  const ok = await login();
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/');
  const setCookie = ok.headers.get('set-cookie');
  assert.match(setCookie, /^vrooo_sid=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+$/);
  const cookie = setCookie.split(';')[0];
  const auth = { cookie };

  const me = await (await fetch(`${base}/api/me`, { headers: auth })).json();
  assert.equal(me.user, 'tester');
  assert.ok(me.csrf.length >= 32);

  const index = await fetch(`${base}/`, { headers: auth });
  assert.equal(index.status, 200);
  assert.match(await index.text(), /Monitoring Kamera VROOO/);

  const { devices } = await (await fetch(`${base}/api/devices`, { headers: auth })).json();
  const byId = Object.fromEntries(devices.map((d) => [d.id, d]));
  assert.equal(byId['cam-ok'].reachable, true);
  assert.equal(byId['cam-ok'].agent.service, 'vrooo-cam-agent');
  assert.equal(byId['cam-bad'].reachable, true);
  assert.equal(byId['cam-down'].reachable, false);
  assert.match(byId['cam-down'].error, /Koneksi ditolak/);
  assert.equal(byId['cam-off'].enabled, false);
  assert.ok(!JSON.stringify(devices).includes(TOKEN), 'token agent tidak boleh bocor ke browser');

  const snap = await fetch(`${base}/snapshot/cam-ok`, { headers: auth });
  assert.equal(snap.status, 200);
  assert.equal(snap.headers.get('content-type'), 'image/jpeg');

  const stream = await fetch(`${base}/stream/cam-ok`, { headers: auth });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type'), /multipart\/x-mixed-replace/);
  const body = await readParts(stream, 2);
  assert.ok(body.toString('latin1').split('--frame').length - 1 >= 2);

  assert.equal((await fetch(`${base}/stream/cam-down`, { headers: auth })).status, 502);
  assert.equal((await fetch(`${base}/stream/cam-off`, { headers: auth })).status, 404);
  assert.equal((await fetch(`${base}/stream/tidak-ada`, { headers: auth })).status, 404);

  assert.equal((await fetch(`${base}/logout`, { method: 'POST', headers: auth })).status, 403);
  assert.equal((await fetch(`${base}/logout`, { method: 'POST', headers: { ...auth, 'x-csrf-token': 'salah' } })).status, 403);
  assert.equal((await fetch(`${base}/logout`, { method: 'POST', headers: { ...auth, 'x-csrf-token': me.csrf, origin: 'http://situs-lain.example' } })).status, 403);
  assert.equal((await fetch(`${base}/logout`, { method: 'POST', headers: { ...auth, 'x-csrf-token': me.csrf } })).status, 204);
  assert.equal((await fetch(`${base}/api/me`, { headers: auth })).status, 401, 'session harus mati setelah logout');
});

test('dashboard: hasil deteksi diteruskan (bidang disaring) dan reset hitungan butuh CSRF', async () => {
  assert.equal((await fetch(`${base}/api/detections`)).status, 401);
  assert.equal((await fetch(`${base}/api/detections/cam-ok/reset`, { method: 'POST' })).status, 401);

  const ok = await login();
  const cookie = ok.headers.get('set-cookie').split(';')[0];
  const auth = { cookie };
  const { csrf } = await (await fetch(`${base}/api/me`, { headers: auth })).json();

  const { detections } = await (await fetch(`${base}/api/detections`, { headers: auth })).json();
  const byId = Object.fromEntries(detections.map((d) => [d.id, d]));
  assert.equal(byId['cam-ok'].available, true);
  assert.deepEqual(byId['cam-ok'].data.totals, { motorcycle: 3, car: 2, heavy: 1 });
  assert.equal(byId['cam-ok'].data.detections[0].id, 7);
  assert.equal('secret' in byId['cam-ok'].data, false, 'bidang di luar daftar putih tidak diteruskan');
  assert.equal(byId['cam-down'].available, false);
  assert.match(byId['cam-down'].error, /ditolak|tidak terjangkau|timeout/i);
  assert.equal(byId['cam-bad'].available, false);
  assert.equal(byId['cam-off'].available, false);

  const reset = (headers) => fetch(`${base}/api/detections/cam-ok/reset`, { method: 'POST', headers: { ...auth, ...headers } });
  assert.equal((await reset({})).status, 403, 'tanpa token CSRF ditolak');
  assert.equal((await reset({ 'x-csrf-token': 'salah' })).status, 403);
  assert.equal((await reset({ 'x-csrf-token': csrf, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal(resets.length, 0);
  assert.equal((await reset({ 'x-csrf-token': csrf })).status, 200);
  assert.equal(resets.length, 1);
  const unknown = await fetch(`${base}/api/detections/tidak-ada/reset`, { method: 'POST', headers: { ...auth, 'x-csrf-token': csrf } });
  assert.equal(unknown.status, 404);
  const noDet = await fetch(`${base}/api/detections/cam-bad/reset`, { method: 'POST', headers: { ...auth, 'x-csrf-token': csrf } });
  assert.equal(noDet.status, 404, 'perangkat tanpa detektor tidak bisa direset');
});

test('dashboard: detektor mati tidak membuat agent yang hidup tampak tidak terjangkau', async () => {
  const cookie = (await login()).headers.get('set-cookie').split(';')[0];
  const auth = { cookie };
  // poll deteksi lebih dulu (gagal: koneksi ditolak), baru poll status: status tidak boleh ikut dianggap gagal
  for (let i = 0; i < 3; i++) {
    const { detections } = await (await fetch(`${base}/api/detections`, { headers: auth })).json();
    const d = detections.find((x) => x.id === 'cam-nodet');
    assert.equal(d.available, false);
    const { devices } = await (await fetch(`${base}/api/devices`, { headers: auth })).json();
    assert.equal(devices.find((x) => x.id === 'cam-nodet').reachable, true, `putaran ${i}`);
    assert.equal(devices.find((x) => x.id === 'cam-down').reachable, false);
    await new Promise((r) => setTimeout(r, 1100)); // lewati cache 1 dtk
  }
});

test('dashboard: terlalu banyak percobaan gagal mengunci login, termasuk kata sandi yang benar', async () => {
  for (let i = 0; i < 5; i++) await login('salah-lagi');
  const locked = await login(PASSWORD);
  assert.equal(locked.status, 303);
  assert.equal(locked.headers.get('location'), '/login?e=2');
  assert.equal(locked.headers.get('set-cookie'), null);
});
