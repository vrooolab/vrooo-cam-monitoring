"""Tes detektor. Jalankan: python -m unittest detector.test_detector -v
Tes integrasi memakai MODEL (ONNX) dan TEST_IMAGE bila diisi; tanpa itu dilewati."""
import io
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
import detector as d  # noqa: E402


def fake_pred(n, items):
    """Tensor [1,84,n]. items: (cx,cy,w,h,coco_id,score) dalam piksel model."""
    p = np.zeros((1, 84, n), np.float32)
    for i, (cx, cy, w, h, cid, s) in enumerate(items):
        p[0, 0:4, i] = (cx, cy, w, h)
        p[0, 4 + cid, i] = s
    return p


def jpeg(w, h, color=(120, 130, 140)):
    from PIL import Image
    buf = io.BytesIO()
    Image.new("RGB", (w, h), color).save(buf, "JPEG", quality=85)
    return buf.getvalue()


META = {"imgsz": 320, "pad": (0, 40), "size": (320, 240), "roi": (0.0, 0.0, 1.0, 1.0)}


class Postprocess(unittest.TestCase):
    def test_hanya_kelas_terdaftar(self):
        pred = fake_pred(8, [
            (100, 120, 40, 30, 2, 0.9),    # car
            (200, 120, 20, 30, 3, 0.8),    # motorcycle
            (250, 150, 50, 40, 5, 0.7),    # bus -> heavy
            (50, 200, 30, 30, 0, 0.99),    # person: tidak terdaftar
            (60, 210, 30, 30, 1, 0.99),    # bicycle: tidak terdaftar
        ])
        out = d.postprocess(pred, META, 0.35, 0.5)
        self.assertEqual(sorted(x["class"] for x in out), ["car", "heavy", "motorcycle"])

    def test_bus_dan_truk_menyatu_jadi_satu_heavy(self):
        pred = fake_pred(4, [(160, 160, 60, 50, 5, 0.8), (162, 161, 60, 50, 7, 0.6)])
        out = d.postprocess(pred, META, 0.35, 0.5)
        self.assertEqual([x["class"] for x in out], ["heavy"])
        self.assertEqual(out[0]["conf"], 0.8)

    def test_ambang_dan_nms(self):
        pred = fake_pred(4, [(100, 100, 40, 40, 2, 0.30), (200, 100, 40, 40, 2, 0.9), (202, 101, 40, 40, 2, 0.85)])
        out = d.postprocess(pred, META, 0.35, 0.5)
        self.assertEqual(len(out), 1)

    def test_koordinat_kembali_ke_frame(self):
        # kotak 40x30 di tengah area gambar (pad_y=40, tinggi 240) -> tengah frame
        out = d.postprocess(fake_pred(1, [(160, 160, 40, 30, 2, 0.9)]), META, 0.35, 0.5)
        x0, y0, x1, y1 = out[0]["box"]
        self.assertAlmostEqual((x0 + x1) / 2, 0.5, places=3)
        self.assertAlmostEqual((y0 + y1) / 2, 0.5, places=3)
        self.assertAlmostEqual(x1 - x0, 40 / 320, places=3)
        self.assertAlmostEqual(y1 - y0, 30 / 240, places=3)

    def test_kosong(self):
        self.assertEqual(d.postprocess(fake_pred(3, []), META, 0.35, 0.5), [])


class Motion(unittest.TestCase):
    def test_adegan_sama_skor_nol(self):
        a = d.thumb(jpeg(640, 480, (100, 110, 120)))
        self.assertEqual(a.shape, (60, 80))
        self.assertEqual(d.motion_score(a, d.thumb(jpeg(640, 480, (100, 110, 120)))), 0.0)

    def test_perubahan_besar_melewati_ambang(self):
        a = d.thumb(jpeg(640, 480, (30, 30, 30)))
        b = d.thumb(jpeg(640, 480, (200, 200, 200)))
        self.assertGreater(d.motion_score(a, b), 100)

    def test_config_default_dan_nonaktif(self):
        cfg = d.load_config({"AGENT_TOKEN": "x" * 20})
        self.assertTrue(cfg["motion_skip"])
        self.assertEqual((cfg["fps"], cfg["threads"], cfg["refresh_s"]), (2.0, 2, 5.0))
        self.assertFalse(d.load_config({"AGENT_TOKEN": "x" * 20, "MOTION_SKIP": "0"})["motion_skip"])


class Http(unittest.TestCase):
    def setUp(self):
        import json as _json
        import threading
        import urllib.error
        import urllib.request
        from http.server import ThreadingHTTPServer
        self.json, self.urlerr, self.urlreq = _json, urllib.error, urllib.request
        cfg = d.load_config({"AGENT_TOKEN": "t" * 20, "COUNT_LINE": "0.1,0.5,0.9,0.5"})
        self.state = d.State(cfg, 320)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), d.make_handler(self.state, "t" * 20))
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def call(self, path, method="GET", token="t" * 20):
        req = self.urlreq.Request(f"http://127.0.0.1:{self.port}{path}", method=method, data=b"" if method == "POST" else None)
        if token:
            req.add_header("Authorization", f"Bearer {token}")
        try:
            with self.urlreq.urlopen(req, timeout=5) as r:
                return r.status, self.json.loads(r.read())
        except self.urlerr.HTTPError as e:
            return e.code, None

    def test_auth_dan_isi(self):
        self.assertEqual(self.call("/detections", token=None)[0], 401)
        self.assertEqual(self.call("/detections", token="salah" * 5)[0], 401)
        code, body = self.call("/detections")
        self.assertEqual(code, 200)
        self.assertEqual(body["totals"], {"motorcycle": 0, "car": 0, "heavy": 0})
        self.assertEqual(body["line"], [0.1, 0.5, 0.9, 0.5])

    def test_reset_butuh_token_dan_menyalakan_penanda(self):
        self.assertEqual(self.call("/reset", "POST", token=None)[0], 401)
        self.assertFalse(self.state.reset_requested.is_set())
        self.assertEqual(self.call("/reset", "POST")[0], 200)
        self.assertTrue(self.state.reset_requested.is_set())
        self.assertEqual(self.call("/lain", "POST")[0], 404)

    def test_count_line_tidak_valid(self):
        for bad in ("0.1,0.5,0.9", "0.5,0.5,0.5,0.5", "0,0,2,1"):
            with self.assertRaises(SystemExit):
                d.load_config({"AGENT_TOKEN": "t" * 20, "COUNT_LINE": bad})


class Prepare(unittest.TestCase):
    def test_bentuk_dan_letterbox(self):
        t, m = d.prepare(jpeg(640, 480), 320)
        self.assertEqual(t.shape, (1, 3, 320, 320))
        self.assertEqual(t.dtype, np.float32)
        self.assertEqual(m["size"], (320, 240))
        self.assertEqual(m["pad"], (0, 40))

    def test_roi_memetakan_ke_frame(self):
        # ROI kanan-bawah; kotak di pojok kiri-atas input model harus jatuh di x0,y0 ROI
        t, m = d.prepare(jpeg(640, 480), 320, (0.5, 0.5, 1.0, 1.0))
        self.assertEqual(m["roi"], (0.5, 0.5, 1.0, 1.0))
        px, py = m["pad"]
        out = d.postprocess(fake_pred(1, [(px + 10, py + 10, 20, 20, 2, 0.9)]), m, 0.35, 0.5)
        x0, y0, x1, y1 = out[0]["box"]
        self.assertGreaterEqual(x0, 0.5)
        self.assertGreaterEqual(y0, 0.5)
        self.assertLess(x1, 0.6)

    def test_config_roi_tidak_valid(self):
        with self.assertRaises(SystemExit):
            d.load_config({"AGENT_TOKEN": "x" * 20, "ROI": "0.6,0,0.4,1"})
        with self.assertRaises(SystemExit):
            d.load_config({"AGENT_TOKEN": "pendek"})


@unittest.skipUnless(os.environ.get("MODEL") and os.environ.get("TEST_IMAGE"), "MODEL dan TEST_IMAGE tidak diisi")
class Integration(unittest.TestCase):
    def test_sama_dengan_ultralytics(self):
        import onnxruntime as ort
        from ultralytics import YOLO
        sess = ort.InferenceSession(os.environ["MODEL"], providers=["CPUExecutionProvider"])
        imgsz = int(sess.get_inputs()[0].shape[2])
        with open(os.environ["TEST_IMAGE"], "rb") as f:
            data = f.read()
        tensor, meta = d.prepare(data, imgsz)
        mine = d.postprocess(sess.run(None, {sess.get_inputs()[0].name: tensor})[0], meta, 0.35, 0.5)
        # Pembanding: Ultralytics menjalankan ONNX yang sama. .pt memakai input "rect" sehingga posisinya sedikit beda.
        ref = YOLO(os.environ["MODEL"], task="detect").predict(os.environ["TEST_IMAGE"], imgsz=imgsz, conf=0.35, iou=0.5,
                                             classes=[2, 3, 5, 7], verbose=False)[0]
        W, H = ref.orig_shape[1], ref.orig_shape[0]
        ref_n = sorted(d.COCO_TO_ENGINE[int(c)] for c in ref.boxes.cls)
        print("\nmilik sendiri:", [(x["class"], x["conf"]) for x in mine], "| ultralytics:", ref_n)
        self.assertEqual(sorted(x["class"] for x in mine), ref_n)
        # posisi kotak sama dalam toleransi 2% lebar/tinggi frame (filter resize PIL vs OpenCV berbeda sedikit)
        for x in mine:
            cands = [b for b in ref.boxes.xyxy.tolist()]
            best = min(max(abs(x["box"][0] - b[0] / W), abs(x["box"][1] - b[1] / H),
                           abs(x["box"][2] - b[2] / W), abs(x["box"][3] - b[3] / H)) for b in cands)
            self.assertLess(best, 0.02)


if __name__ == "__main__":
    unittest.main()
