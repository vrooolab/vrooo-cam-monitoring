"""Tes pelacak. Jalankan: python -m unittest discover -s detector -p "test_*.py" -v"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))
from tracker import Tracker  # noqa: E402

CLASSES = ["motorcycle", "car", "heavy"]


def det(cx, cy, w=0.1, h=0.1, cls="car", conf=0.8):
    return {"class": cls, "conf": conf, "box": [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2]}


class TrackerTest(unittest.TestCase):
    def test_id_stabil_dan_hitungan_unik(self):
        t = Tracker(CLASSES)
        ids = []
        for x in (0.20, 0.30, 0.40, 0.50):
            ids.append(t.update([det(x, 0.5)])[0]["id"])
        self.assertEqual(len(set(ids)), 1)
        self.assertEqual(t.totals["car"], 1)

    def test_deteksi_sekali_tidak_dihitung(self):
        t = Tracker(CLASSES)
        t.update([det(0.5, 0.5)])
        t.update([])
        self.assertEqual(sum(t.totals.values()), 0)

    def test_dua_kendaraan_dipisah(self):
        t = Tracker(CLASSES)
        for dx in (0.0, 0.05, 0.10):
            out = t.update([det(0.2 + dx, 0.3), det(0.7 - dx, 0.7, cls="motorcycle")])
        self.assertEqual(len({o["id"] for o in out}), 2)
        self.assertEqual((t.totals["car"], t.totals["motorcycle"]), (1, 1))

    def test_lompatan_besar_pada_laju_rendah_tetap_satu_trek(self):
        # kendaraan bergerak 1,2x lebar kotak per langkah dengan kecepatan konstan
        t = Tracker(CLASSES)
        ids = {t.update([det(0.1 + 0.12 * i, 0.5)])[0]["id"] for i in range(6)}
        self.assertEqual(len(ids), 1)
        self.assertEqual(t.totals["car"], 1)

    def test_kelas_berkedip_tidak_menggandakan(self):
        t = Tracker(CLASSES)
        for i, cls in enumerate(["car", "heavy", "car", "heavy", "car"]):
            out = t.update([det(0.2 + 0.03 * i, 0.5, cls=cls, conf=0.9 if cls == "car" else 0.5)])
        self.assertEqual(sum(t.totals.values()), 1)
        self.assertEqual(out[0]["class"], "car")

    def test_trek_hilang_lalu_id_baru(self):
        t = Tracker(CLASSES, max_misses=2)
        for _ in range(2):
            first = t.update([det(0.2, 0.2)])[0]["id"]
        for _ in range(4):
            t.update([])
        self.assertEqual(t.tracks, [])
        for _ in range(2):
            second = t.update([det(0.2, 0.2)])[0]["id"]
        self.assertNotEqual(first, second)
        self.assertEqual(t.totals["car"], 2)

    def test_langkah_kosong_singkat_tidak_memutus_trek(self):
        t = Tracker(CLASSES, max_misses=3)
        a = t.update([det(0.3, 0.5)])[0]["id"]
        t.update([det(0.33, 0.5)])
        t.update([])
        t.update([])
        b = t.update([det(0.42, 0.5)])[0]["id"]
        self.assertEqual(a, b)
        self.assertEqual(t.totals["car"], 1)

    def test_garis_hitung_dua_arah(self):
        t = Tracker(CLASSES, line=(0.5, 0.0, 0.5, 1.0))      # garis vertikal di tengah
        for x in (0.30, 0.42, 0.56, 0.68):                   # kiri -> kanan
            t.update([det(x, 0.4)])
        for x in (0.70, 0.58, 0.44, 0.30):                   # kanan -> kiri (kendaraan lain, jauh di y berbeda)
            t.update([det(x, 0.8, cls="motorcycle")])
        total = {k: sum(v.values()) for k, v in t.crossings.items()}
        self.assertEqual(sorted(total.values()), [1, 1])
        self.assertEqual(sum(t.crossings["positive"].values()) + sum(t.crossings["negative"].values()), 2)
        self.assertEqual(sum(v["car"] for v in t.crossings.values()), 1)
        self.assertEqual(sum(v["motorcycle"] for v in t.crossings.values()), 1)

    def test_tanpa_menyeberang_tidak_dihitung_dan_reset(self):
        t = Tracker(CLASSES, line=(0.5, 0.0, 0.5, 1.0))
        for x in (0.1, 0.2, 0.3, 0.4):
            t.update([det(x, 0.5)])
        self.assertEqual(sum(sum(v.values()) for v in t.crossings.values()), 0)
        self.assertEqual(t.totals["car"], 1)
        t.reset_counts()
        self.assertEqual(sum(t.totals.values()), 0)


if __name__ == "__main__":
    unittest.main()
