#!/usr/bin/env python3
"""Detektor kendaraan YOLOv8n (ONNX Runtime) untuk satu Raspberry Pi.

Hanya mendeteksi kelas yang terdaftar di engine VROOO (contracts/examples: motorcycle, car, heavy):
  COCO car(2) -> car | motorcycle(3) -> motorcycle | bus(5), truck(7) -> heavy
Kelas COCO lain (orang, sepeda, dll.) dibuang di tensor, sebelum NMS.

Optimasi (urut dari yang paling berpengaruh):
  1. Hanya memproses frame TERBARU. Tidak ada antrean, jadi tidak ada lag dan stream kamera tidak terganggu.
  2. Frame MJPEG yang dilewati tidak pernah di-decode (biayanya hanya membaca byte).
  3. Decode JPEG langsung di skala 1/2 atau 1/4 (PIL draft), bukan decode penuh lalu resize.
  4. ROI opsional: hanya area jalan yang dikirim ke model, sehingga piksel per kendaraan lebih besar pada input kecil.
  5. Postprocess hanya memakai 4 kolom kelas, ambang kepercayaan diterapkan sebelum NMS.
  6. Laju deteksi turun otomatis saat suhu mendekati batas throttle dan pulih saat dingin.
  7. Inferensi dilewati bila adegan tidak berubah (selisih citra mini 80x60 kecil); hasil terakhir dipakai ulang dan
     dipaksa segar tiap REFRESH_S detik. Perbandingan terhadap frame yang terakhir DIPROSES, jadi perubahan lambat tetap tertangkap.

Pelacakan (tracker.py): setiap kendaraan mendapat ID; `totals` = kendaraan unik per kelas sejak mulai/reset (POST /reset);
`crossings` = penyeberangan COUNT_LINE per arah bila garis diisi.
"""
import http.client
import io
import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

import numpy as np

from tracker import Tracker

VERSION = "0.2.0"

# Peta kelas COCO -> id kelas engine VROOO. Ubah hanya bila daftar kelas engine berubah.
COCO_TO_ENGINE = {2: "car", 3: "motorcycle", 5: "heavy", 7: "heavy"}
COCO_IDS = sorted(COCO_TO_ENGINE)                      # [2, 3, 5, 7]
ENGINE_CLASSES = ["motorcycle", "car", "heavy"]
PAD_VALUE = 114.0 / 255.0                              # abu-abu letterbox, sama dengan Ultralytics


# ---------------------------------------------------------------- konfigurasi
def load_config(env=os.environ):
    def num(name, default, cast=float):
        try:
            return cast(env.get(name, default))
        except ValueError:
            raise SystemExit(f"{name} harus berupa angka")

    roi = None
    raw = env.get("ROI", "").strip()
    if raw:
        parts = [float(p) for p in raw.split(",")]
        if len(parts) != 4 or not (0 <= parts[0] < parts[2] <= 1 and 0 <= parts[1] < parts[3] <= 1):
            raise SystemExit("ROI harus 'x0,y0,x1,y1' pecahan 0..1 dengan x0<x1 dan y0<y1")
        roi = tuple(parts)
    line = None
    raw_line = env.get("COUNT_LINE", "").strip()
    if raw_line:
        parts = [float(p) for p in raw_line.split(",")]
        if len(parts) != 4 or not all(0 <= p <= 1 for p in parts) or (parts[0], parts[1]) == (parts[2], parts[3]):
            raise SystemExit("COUNT_LINE harus 'x0,y0,x1,y1' pecahan 0..1 dengan dua titik berbeda")
        line = tuple(parts)
    token = env.get("AGENT_TOKEN", "")
    if len(token) < 16:
        raise SystemExit("AGENT_TOKEN wajib diisi (minimal 16 karakter)")
    return {
        "model": env.get("MODEL", "models/yolov8n-320.onnx"),
        "stream_url": env.get("STREAM_URL", f"http://127.0.0.1:{env.get('AGENT_PORT', '8081')}/stream.mjpeg"),
        "token": token,
        "fps": num("DET_FPS", 2.0),
        "conf": num("CONF", 0.35),
        "iou": num("IOU", 0.5),
        "threads": num("THREADS", 2, int),
        "roi": roi,
        "count_line": line,
        "track_min_hits": num("TRACK_MIN_HITS", 2, int),
        "track_max_miss": num("TRACK_MAX_MISS", 3, int),
        "host": env.get("DETECTOR_HOST", "0.0.0.0"),
        "port": num("DETECTOR_PORT", 8082, int),
        "thermal_soft": num("THERMAL_SOFT_C", 78.0),
        "motion_skip": env.get("MOTION_SKIP", "1") != "0",
        "motion_thresh": num("MOTION_THRESH", 3.0),
        "refresh_s": num("REFRESH_S", 5.0),
    }


# ------------------------------------------------------------- praproses/pascaproses
def prepare(jpeg, imgsz, roi=None):
    """JPEG -> (tensor float32 [1,3,imgsz,imgsz], meta). meta memetakan koordinat model ke frame (0..1)."""
    from PIL import Image

    img = Image.open(io.BytesIO(jpeg))
    full_w, full_h = img.size
    rx0, ry0, rx1, ry1 = roi or (0.0, 0.0, 1.0, 1.0)
    roi_w, roi_h = (rx1 - rx0) * full_w, (ry1 - ry0) * full_h
    scale = imgsz / max(roi_w, roi_h)                  # skala letterbox terhadap piksel asli
    if scale < 1:
        # minta decoder JPEG mengecil sampai >= ukuran yang dibutuhkan (1/2, 1/4, 1/8)
        img.draft("RGB", (int(full_w * scale) + 1, int(full_h * scale) + 1))
    img = img.convert("RGB")
    dw, dh = img.size
    box = (round(rx0 * dw), round(ry0 * dh), round(rx1 * dw), round(ry1 * dh))
    img = img.crop(box)
    new_w = max(1, round(roi_w * scale))
    new_h = max(1, round(roi_h * scale))
    img = img.resize((new_w, new_h), Image.BILINEAR)
    canvas = np.full((imgsz, imgsz, 3), PAD_VALUE, dtype=np.float32)
    pad_x, pad_y = (imgsz - new_w) // 2, (imgsz - new_h) // 2
    canvas[pad_y:pad_y + new_h, pad_x:pad_x + new_w] = np.asarray(img, dtype=np.float32) / 255.0
    tensor = np.ascontiguousarray(canvas.transpose(2, 0, 1)[None])
    meta = {"imgsz": imgsz, "pad": (pad_x, pad_y), "size": (new_w, new_h), "roi": (rx0, ry0, rx1, ry1)}
    return tensor, meta


def thumb(jpeg):
    """Citra abu-abu 80x60 (uint8) untuk deteksi perubahan adegan. Decode di skala 1/8, jadi sangat murah."""
    from PIL import Image

    img = Image.open(io.BytesIO(jpeg))
    img.draft("L", (80, 60))
    return np.asarray(img.convert("L").resize((80, 60), Image.BILINEAR), dtype=np.int16)


def motion_score(a, b):
    """Rata-rata selisih mutlak piksel (0..255) antara dua thumb."""
    return float(np.abs(a - b).mean())


def nms(boxes, scores, iou_thr):
    """NMS numpy untuk boxes [N,4] (x0,y0,x1,y1). Mengembalikan indeks yang dipertahankan."""
    order = scores.argsort()[::-1]
    keep = []
    areas = (boxes[:, 2] - boxes[:, 0]) * (boxes[:, 3] - boxes[:, 1])
    while order.size:
        i = order[0]
        keep.append(int(i))
        if order.size == 1:
            break
        rest = order[1:]
        xx0 = np.maximum(boxes[i, 0], boxes[rest, 0])
        yy0 = np.maximum(boxes[i, 1], boxes[rest, 1])
        xx1 = np.minimum(boxes[i, 2], boxes[rest, 2])
        yy1 = np.minimum(boxes[i, 3], boxes[rest, 3])
        inter = np.maximum(0, xx1 - xx0) * np.maximum(0, yy1 - yy0)
        iou = inter / (areas[i] + areas[rest] - inter + 1e-9)
        order = rest[iou <= iou_thr]
    return keep


def postprocess(pred, meta, conf_thr, iou_thr):
    """pred: keluaran YOLOv8 [1, 84, N]. Mengembalikan daftar deteksi kelas engine, kotak 0..1 terhadap frame."""
    p = pred[0]                                        # [84, N]
    scores4 = p[[4 + c for c in COCO_IDS], :]          # [4, N] hanya kelas yang terdaftar
    best = scores4.argmax(axis=0)
    score = scores4.max(axis=0)
    mask = score >= conf_thr                           # ambang sebelum NMS: buang hampir semua dari 8400/2100 kandidat
    if not mask.any():
        return []
    cx, cy, w, h = p[0, mask], p[1, mask], p[2, mask], p[3, mask]
    score, best = score[mask], best[mask]
    pad_x, pad_y = meta["pad"]
    nw, nh = meta["size"]
    rx0, ry0, rx1, ry1 = meta["roi"]
    x0, y0, x1, y1 = cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2
    # piksel model -> pecahan ROI -> pecahan frame
    def fx(v): return rx0 + np.clip((v - pad_x) / nw, 0, 1) * (rx1 - rx0)
    def fy(v): return ry0 + np.clip((v - pad_y) / nh, 0, 1) * (ry1 - ry0)
    boxes = np.stack([fx(x0), fy(y0), fx(x1), fy(y1)], axis=1)
    engine = np.array([ENGINE_CLASSES.index(COCO_TO_ENGINE[COCO_IDS[b]]) for b in best])
    out = []
    for ci, name in enumerate(ENGINE_CLASSES):         # NMS per kelas engine: bus+truk yang tumpang tindih menyatu
        idx = np.nonzero(engine == ci)[0]
        if idx.size == 0:
            continue
        for k in nms(boxes[idx], score[idx], iou_thr):
            j = idx[k]
            b = boxes[j]
            if (b[2] - b[0]) <= 0 or (b[3] - b[1]) <= 0:
                continue
            out.append({"class": name, "conf": round(float(score[j]), 3), "box": [round(float(v), 4) for v in b]})
    out.sort(key=lambda d: -d["conf"])
    return out


# ------------------------------------------------------------------- sumber frame
class FrameReader(threading.Thread):
    """Membaca multipart MJPEG dari agent lokal dan hanya menyimpan frame terbaru (tanpa decode)."""

    def __init__(self, url, token):
        super().__init__(daemon=True)
        u = urlparse(url)
        self.host, self.port, self.path = u.hostname, u.port or 80, u.path or "/"
        self.token = token
        self.cond = threading.Condition()
        self.latest, self.seq, self.at = None, 0, 0.0
        self.error = None
        self.stopped = False

    def run(self):
        backoff = 1.0
        while not self.stopped:
            try:
                conn = http.client.HTTPConnection(self.host, self.port, timeout=10)
                conn.request("GET", self.path, headers={"Authorization": f"Bearer {self.token}"})
                resp = conn.getresponse()
                if resp.status != 200:
                    raise RuntimeError(f"agent menjawab HTTP {resp.status}")
                self.error, backoff = None, 1.0
                while not self.stopped:
                    length = None
                    while True:                        # baca header bagian
                        line = resp.fp.readline()
                        if not line:
                            raise EOFError("stream ditutup")
                        line = line.strip()
                        if not line and length is not None:
                            break
                        if line.lower().startswith(b"content-length:"):
                            length = int(line.split(b":", 1)[1])
                    data = resp.fp.read(length)
                    resp.fp.readline()                 # CRLF penutup bagian
                    with self.cond:
                        self.latest, self.at = data, time.time()
                        self.seq += 1
                        self.cond.notify_all()
            except Exception as e:                     # noqa: BLE001 - reconnect untuk semua galat jaringan
                self.error = str(e)
                time.sleep(backoff)
                backoff = min(backoff * 2, 10.0)

    def wait_newer(self, seq, timeout):
        with self.cond:
            if self.seq == seq:
                self.cond.wait(timeout)
            return (self.latest, self.seq, self.at) if self.seq != seq else (None, seq, 0.0)


# --------------------------------------------------------------------------- status
def read_temp():
    try:
        return int(open("/sys/class/thermal/thermal_zone0/temp").read()) / 1000
    except OSError:
        return None


def read_throttled():
    try:
        out = subprocess.check_output(["vcgencmd", "get_throttled"], text=True, timeout=2)
        return int(out.strip().split("=")[1], 16)
    except Exception:                                  # noqa: BLE001
        return None


class State:
    def __init__(self, cfg, imgsz):
        self.lock = threading.Lock()
        self.reset_requested = threading.Event()
        self.data = {"service": "vrooo-detector", "version": VERSION, "ready": False, "imgsz": imgsz,
                     "model": os.path.basename(cfg["model"]), "roi": cfg["roi"], "classes": ENGINE_CLASSES,
                     "counts": {c: 0 for c in ENGINE_CLASSES}, "detections": [], "ts": None,
                     "totals": {c: 0 for c in ENGINE_CLASSES}, "crossings": None, "line": cfg["count_line"]}

    def update(self, **kw):
        with self.lock:
            self.data.update(kw)

    def snapshot(self):
        with self.lock:
            return dict(self.data)


def make_handler(state, token):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, code, body):
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            if self.headers.get("Authorization", "") != f"Bearer {token}":
                return self._send(401, b'{"error":"tidak berwenang"}')
            if self.path.split("?")[0] != "/reset":
                return self._send(404, b'{"error":"tidak ditemukan"}')
            state.reset_requested.set()                 # diproses loop utama agar pelacak tidak diakses dua thread
            self._send(200, b'{"ok":true}')

        def do_GET(self):
            if self.headers.get("Authorization", "") != f"Bearer {token}":
                body, code = b'{"error":"tidak berwenang"}', 401
            elif self.path.split("?")[0] in ("/detections", "/status"):
                body, code = json.dumps(state.snapshot()).encode(), 200
            else:
                body, code = b'{"error":"tidak ditemukan"}', 404
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
    return H


def _crossings(tracker):
    return None if tracker.line is None else {k: dict(v) for k, v in tracker.crossings.items()}


# ------------------------------------------------------------------------ main loop
def main():
    import onnxruntime as ort

    cfg = load_config()
    so = ort.SessionOptions()
    so.intra_op_num_threads = cfg["threads"]
    so.inter_op_num_threads = 1
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    sess = ort.InferenceSession(cfg["model"], so, providers=["CPUExecutionProvider"])
    inp = sess.get_inputs()[0]
    imgsz = int(inp.shape[2])
    sess.run(None, {inp.name: np.zeros((1, 3, imgsz, imgsz), np.float32)})    # pemanasan

    state = State(cfg, imgsz)
    server = ThreadingHTTPServer((cfg["host"], cfg["port"]), make_handler(state, cfg["token"]))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    reader = FrameReader(cfg["stream_url"], cfg["token"])
    reader.start()
    print(f"vrooo-detector {VERSION} di http://{cfg['host']}:{cfg['port']}, model {cfg['model']} ({imgsz}px), "
          f"target {cfg['fps']} FPS, thread {cfg['threads']}, ROI {cfg['roi']}", flush=True)

    base_interval = 1.0 / cfg["fps"]
    slow = 1.0                                         # pengali interval akibat suhu
    tracker = Tracker(ENGINE_CLASSES, min_hits=cfg["track_min_hits"], max_misses=cfg["track_max_miss"],
                      line=cfg["count_line"])
    seq, last_start, ema_ms, done, window_t0 = 0, 0.0, None, 0, time.time()
    prev_sig, last_infer, skipped = None, 0.0, 0
    temp, throttled, health_at = read_temp(), read_throttled(), 0.0
    while True:
        if state.reset_requested.is_set():
            state.reset_requested.clear()
            tracker.reset_counts()
            state.update(totals=dict(tracker.totals), crossings=_crossings(tracker))
        wait = max(0.0, last_start + base_interval * slow - time.time())
        if wait:
            time.sleep(wait)
        frame, seq, at = reader.wait_newer(seq, 2.0)   # selalu frame terbaru; yang terlewat tidak pernah di-decode
        now = time.time()
        if now - health_at > 5:
            temp, throttled, health_at = read_temp(), read_throttled(), now
            if temp is not None:
                if temp >= cfg["thermal_soft"]:
                    slow = min(slow * 1.5, 4.0)
                elif temp < cfg["thermal_soft"] - 5:
                    slow = max(slow / 1.25, 1.0)
        if frame is None:
            state.update(ready=False, error=reader.error or "tidak ada frame dari kamera", ts=now)
            continue
        last_start = now
        if cfg["motion_skip"]:
            sig = thumb(frame)
            score = motion_score(sig, prev_sig) if prev_sig is not None else None
            if score is not None and score < cfg["motion_thresh"] and now - last_infer < cfg["refresh_s"]:
                skipped += 1                           # adegan sama: pakai ulang hasil terakhir tanpa inferensi
                state.update(ts=now, frameAgeMs=round((now - at) * 1000), motion=round(score, 2), skipped=skipped,
                             tempC=temp, throttled=throttled, slowFactor=round(slow, 2))
                continue
            prev_sig, last_infer = sig, now
            state.update(motion=None if score is None else round(score, 2))
        t0 = time.perf_counter()
        tensor, meta = prepare(frame, imgsz, cfg["roi"])
        t1 = time.perf_counter()
        pred = sess.run(None, {inp.name: tensor})[0]
        t2 = time.perf_counter()
        dets = tracker.update(postprocess(pred, meta, cfg["conf"], cfg["iou"]))
        t3 = time.perf_counter()
        ms = (t3 - t0) * 1000
        ema_ms = ms if ema_ms is None else ema_ms * 0.8 + ms * 0.2
        done += 1
        fps = done / max(now - window_t0, 1e-6)
        if now - window_t0 > 10:
            done, window_t0 = 0, now
        counts = {c: 0 for c in ENGINE_CLASSES}
        for d in dets:
            counts[d["class"]] += 1
        state.update(ready=True, error=None, ts=now, frameAgeMs=round((now - at) * 1000),
                     inferMs=round((t2 - t1) * 1000, 1), totalMs=round(ema_ms, 1),
                     prepMs=round((t1 - t0) * 1000, 1), postMs=round((t3 - t2) * 1000, 1),
                     fps=round(fps, 2), targetFps=cfg["fps"], slowFactor=round(slow, 2),
                     tempC=temp, throttled=throttled, counts=counts, detections=dets,
                     totals=dict(tracker.totals), crossings=_crossings(tracker), tracks=len(tracker.tracks))


if __name__ == "__main__":
    sys.exit(main())
