#!/usr/bin/env node
// Agent kamera VROOO. Berjalan di setiap Raspberry Pi.
// ffmpeg hanya dijalankan selama ada penonton, lalu dimatikan setelah menganggur, supaya Pi tidak
// menghabiskan CPU saat dashboard tidak dibuka. Semua endpoint wajib memakai token (Bearer).
//
//   GET /status          JSON status agent dan kamera
//   GET /snapshot.jpg    satu frame JPEG
//   GET /stream.mjpeg    aliran multipart/x-mixed-replace

import http from 'node:http';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { MjpegSplitter, jpegSize } from './mjpeg-parser.mjs';

export const VERSION = '0.1.0';
const MIN_TOKEN_LENGTH = 16;

export function loadConfig(env = process.env) {
  const int = (key, def, lo, hi) => {
    const raw = env[key];
    const v = raw === undefined || raw === '' ? def : Number(raw);
    if (!Number.isInteger(v) || v < lo || v > hi) throw new Error(`${key} tidak valid (harus bilangan bulat ${lo}..${hi})`);
    return v;
  };
  const source = env.SOURCE ?? 'v4l2';
  if (source !== 'v4l2' && source !== 'test') throw new Error('SOURCE harus v4l2 atau test');
  return {
    host: env.AGENT_HOST ?? '0.0.0.0',
    port: int('AGENT_PORT', 8081, 0, 65535),
    token: env.AGENT_TOKEN ?? '',
    source,
    device: env.CAMERA_DEVICE ?? '/dev/video0',
    width: int('CAM_WIDTH', 640, 160, 3840),
    height: int('CAM_HEIGHT', 480, 120, 2160),
    fps: int('CAM_FPS', 15, 1, 60),
    quality: int('JPEG_QUALITY', 5, 2, 31), // skala mjpeg ffmpeg: makin kecil makin bagus dan besar
    inputFormat: env.INPUT_FORMAT ?? 'mjpeg', // mjpeg | yuyv422 | auto
    copyMjpeg: env.COPY_MJPEG === '1', // teruskan MJPEG kamera apa adanya (hemat CPU, tapi tidak semua kamera valid)
    ffmpeg: env.FFMPEG_BIN ?? 'ffmpeg',
    idleStopMs: int('IDLE_STOP_S', 15, 1, 3600) * 1000,
  };
}

export function buildArgs(cfg, inputFormat) {
  const base = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  const out = ['-an', '-f', 'image2pipe', 'pipe:1'];
  const encode = ['-c:v', 'mjpeg', '-q:v', String(cfg.quality)];
  if (cfg.source === 'test') {
    return [...base, '-f', 'lavfi', '-i', `testsrc2=size=${cfg.width}x${cfg.height}:rate=${cfg.fps}`, ...encode, ...out];
  }
  const input = ['-f', 'v4l2'];
  if (inputFormat && inputFormat !== 'auto') input.push('-input_format', inputFormat);
  input.push('-framerate', String(cfg.fps), '-video_size', `${cfg.width}x${cfg.height}`, '-i', cfg.device);
  const codec = cfg.copyMjpeg && inputFormat === 'mjpeg' ? ['-c:v', 'copy'] : encode;
  return [...base, ...input, ...codec, ...out];
}

function readCpuTempC() {
  try {
    return Number(readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8')) / 1000;
  } catch {
    return null;
  }
}

class Capture {
  constructor(cfg) {
    this.cfg = cfg;
    this.formats = cfg.source === 'test' ? [null] : [...new Set([cfg.inputFormat, 'auto'])];
    this.fmtIdx = 0;
    this.proc = null;
    this.stopping = false;
    this.state = 'idle'; // idle | starting | streaming | error
    this.error = null;
    this.viewers = 0;
    this.latest = null;
    this.size = null;
    this.frameTimes = [];
    this.lastFrameAt = 0;
    this.startedAt = 0;
    this.gotFrame = false;
    this.fails = 0;
    this.stderr = '';
    this.subs = new Set();
    this.waiters = new Set();
    this.idleTimer = null;
    this.retryTimer = null;
    this.watchdog = setInterval(() => this.#watch(), 2000);
    this.watchdog.unref();
  }

  get cameraPresent() {
    return this.cfg.source === 'test' || existsSync(this.cfg.device);
  }

  get publicState() {
    if (!this.proc && !this.retryTimer && !this.cameraPresent) return 'no_camera';
    return this.state;
  }

  /** Mendaftarkan satu penonton. Mengembalikan fungsi untuk melepasnya. */
  acquire() {
    this.viewers++;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.#ensure();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.viewers--;
      if (this.viewers === 0) this.idleTimer = setTimeout(() => this.#stop(), this.cfg.idleStopMs);
    };
  }

  subscribe(fn) {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  /** Menunggu frame yang cukup segar. Null bila habis waktu atau ffmpeg gagal sebelum ada frame. */
  waitFrame(timeoutMs) {
    if (this.latest && Date.now() - this.lastFrameAt < 2000) return Promise.resolve(this.latest);
    return new Promise((resolve) => {
      const done = (value) => { clearTimeout(timer); this.waiters.delete(done); resolve(value); };
      const timer = setTimeout(() => done(null), timeoutMs);
      this.waiters.add(done);
    });
  }

  #ensure() {
    if (this.proc || this.retryTimer) return;
    if (!this.cameraPresent) return;
    this.#spawn();
  }

  #spawn() {
    const format = this.formats[this.fmtIdx];
    this.state = 'starting';
    this.gotFrame = false;
    this.stderr = '';
    this.startedAt = Date.now();
    const proc = spawn(this.cfg.ffmpeg, buildArgs(this.cfg, format), { stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    const splitter = new MjpegSplitter((frame) => this.#onFrame(frame));
    proc.stdout.on('data', (chunk) => splitter.push(chunk));
    proc.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk).slice(-600); });
    proc.on('error', (err) => {
      if (this.proc !== proc) return;
      this.stderr = err.code === 'ENOENT' ? `ffmpeg tidak ditemukan (${this.cfg.ffmpeg})` : String(err.message);
    });
    proc.on('close', (code, signal) => this.#onExit(proc, code, signal));
  }

  #onFrame(frame) {
    if (!this.gotFrame) {
      this.gotFrame = true;
      this.state = 'streaming';
      this.error = null;
      this.fails = 0;
      this.size = jpegSize(frame);
    }
    const now = Date.now();
    this.latest = frame;
    this.lastFrameAt = now;
    this.frameTimes.push(now);
    while (this.frameTimes.length && now - this.frameTimes[0] > 5000) this.frameTimes.shift();
    for (const fn of this.subs) fn(frame);
    for (const done of [...this.waiters]) done(frame);
  }

  #onExit(proc, code, signal) {
    if (this.proc !== proc) return;
    this.proc = null;
    if (this.stopping) {
      this.stopping = false;
      return;
    }
    if (!this.gotFrame && this.fmtIdx < this.formats.length - 1) {
      this.fmtIdx++; // format masukan pertama gagal sebelum ada frame: coba format berikutnya
      this.#spawn();
      return;
    }
    const lastLine = this.stderr.trim().split('\n').filter(Boolean).pop();
    this.state = 'error';
    this.error = lastLine || `ffmpeg berhenti (kode ${code ?? signal})`;
    this.latest = null;
    for (const done of [...this.waiters]) done(null);
    this.fails++;
    this.fmtIdx = 0;
    if (this.viewers > 0) {
      const delay = Math.min(10000, 1000 * 2 ** Math.min(this.fails, 4));
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (this.viewers > 0) this.#ensure();
      }, delay);
      this.retryTimer.unref?.();
    }
  }

  #stop() {
    this.idleTimer = null;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const proc = this.proc;
    if (proc) {
      this.stopping = true;
      proc.kill('SIGTERM');
      const force = setTimeout(() => proc.kill('SIGKILL'), 3000);
      force.unref();
      proc.once('close', () => clearTimeout(force));
    }
    this.state = 'idle';
    this.error = null;
    this.latest = null;
    this.frameTimes = [];
  }

  #watch() {
    if (!this.proc) return;
    const now = Date.now();
    const stalled = this.gotFrame ? now - this.lastFrameAt > 5000 : now - this.startedAt > 10000;
    if (stalled) {
      this.stderr ||= 'Tidak ada frame dari kamera (macet)';
      this.proc.kill('SIGKILL');
    }
  }

  fps() {
    const now = Date.now();
    const recent = this.frameTimes.filter((t) => now - t < 5000);
    if (recent.length < 2) return 0;
    return Math.round(((recent.length - 1) / ((recent.at(-1) - recent[0]) / 1000)) * 10) / 10;
  }

  status() {
    const state = this.publicState;
    return {
      service: 'vrooo-cam-agent',
      version: VERSION,
      hostname: os.hostname(),
      state,
      error: state === 'no_camera' ? `Perangkat ${this.cfg.device} tidak ditemukan` : this.error,
      source: this.cfg.source,
      device: this.cfg.source === 'test' ? null : this.cfg.device,
      cameraPresent: this.cameraPresent,
      resolution: this.size,
      fps: this.fps(),
      lastFrameAgeMs: this.lastFrameAt && this.proc ? Date.now() - this.lastFrameAt : null,
      viewers: this.viewers,
      uptimeS: Math.round(process.uptime()),
      load1: Math.round(os.loadavg()[0] * 100) / 100,
      tempC: readCpuTempC(),
    };
  }

  close() {
    clearInterval(this.watchdog);
    clearTimeout(this.idleTimer);
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.#stop();
  }
}

const sha256 = (value) => createHash('sha256').update(value).digest();

export function createAgent(cfg) {
  if (typeof cfg.token !== 'string' || cfg.token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`AGENT_TOKEN wajib diisi, minimal ${MIN_TOKEN_LENGTH} karakter`);
  }
  const capture = new Capture(cfg);
  const tokenDigest = sha256(cfg.token);
  const isAuthorized = (req) => {
    const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    return Boolean(match) && timingSafeEqual(sha256(match[1]), tokenDigest);
  };
  const json = (res, code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://agent').pathname;
    if (req.method !== 'GET') return json(res, 405, { error: 'Metode tidak diizinkan' });
    if (!isAuthorized(req)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return json(res, 401, { error: 'Token tidak valid' });
    }
    if (path === '/status') return json(res, 200, capture.status());

    if (path === '/snapshot.jpg' || path === '/stream.mjpeg') {
      if (!capture.cameraPresent) return json(res, 503, { error: `Perangkat ${cfg.device} tidak ditemukan` });
      const release = capture.acquire();
      if (path === '/snapshot.jpg') {
        try {
          const frame = await capture.waitFrame(6000);
          if (!frame) return json(res, 503, { error: capture.error ?? 'Belum ada frame dari kamera' });
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': frame.length, 'Cache-Control': 'no-store' });
          return res.end(frame);
        } finally {
          release();
        }
      }
      res.writeHead(200, {
        'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
        'Cache-Control': 'no-store, private',
        Pragma: 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      const send = (frame) => {
        if (res.writableNeedDrain) return; // klien lambat: lewati frame, jangan menumpuk di memori
        res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`);
        res.write(frame);
        res.write('\r\n');
      };
      if (capture.latest) send(capture.latest);
      const unsubscribe = capture.subscribe(send);
      res.on('close', () => { unsubscribe(); release(); });
      return;
    }
    return json(res, 404, { error: 'Tidak ditemukan' });
  });

  return {
    server,
    capture,
    close() {
      capture.close();
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

if (import.meta.main) {
  let cfg;
  try {
    cfg = loadConfig();
    if (cfg.token.length < MIN_TOKEN_LENGTH) throw new Error(`AGENT_TOKEN wajib diisi, minimal ${MIN_TOKEN_LENGTH} karakter`);
  } catch (err) {
    console.error(`Konfigurasi agent salah: ${err.message}`);
    process.exit(1);
  }
  const agent = createAgent(cfg);
  agent.server.listen(cfg.port, cfg.host, () => {
    const where = cfg.source === 'test' ? 'sumber uji (testsrc2)' : cfg.device;
    console.log(`vrooo-cam-agent ${VERSION} di http://${cfg.host}:${cfg.port}, kamera: ${where}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => agent.close().then(() => process.exit(0)));
  }
}
