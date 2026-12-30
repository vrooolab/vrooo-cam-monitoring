"""Pelacak kendaraan ringan (tanpa dependensi) untuk keluaran detektor pada laju rendah (1-2 FPS).

Pada 1-2 FPS kendaraan bisa berpindah lebih dari satu lebar kotak antar-frame, jadi pencocokan memakai jarak pusat
yang sudah dikoreksi kecepatan terakhir (bukan IoU saja). Koordinat kotak adalah pecahan 0..1 terhadap frame.

- Trek baru dianggap "terkonfirmasi" setelah `min_hits` deteksi; hanya trek terkonfirmasi yang masuk hitungan unik.
- Trek dihapus setelah `max_misses` langkah inferensi berturut-turut tanpa deteksi. Langkah dihitung per inferensi,
  bukan per waktu, sehingga frame yang dilewati (adegan diam) tidak membuat trek kedaluwarsa.
- Kelas trek ditentukan suara terbanyak (dibobot kepercayaan): kelas yang berkedip (car <-> heavy) tidak menggandakan hitungan.
- Garis hitung opsional (x0,y0,x1,y1): setiap penyeberangan segmen gerak trek terhadap garis dihitung, per arah.
"""
import math


def _center(b):
    return ((b[0] + b[2]) / 2, (b[1] + b[3]) / 2)


def _iou(a, b):
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


def _side(p, a, b):
    """Tanda sisi titik p terhadap garis a->b (cross product)."""
    return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])


def _segments_cross(p1, p2, a, b):
    d1, d2 = _side(p1, a, b), _side(p2, a, b)
    d3, d4 = _side(a, p1, p2), _side(b, p1, p2)
    return d1 * d2 < 0 and d3 * d4 < 0


class Track:
    __slots__ = ("id", "box", "votes", "hits", "misses", "confirmed", "vx", "vy")

    def __init__(self, tid, det):
        self.id = tid
        self.box = list(det["box"])
        self.votes = {det["class"]: det["conf"]}
        self.hits = 1
        self.misses = 0
        self.confirmed = False
        self.vx = self.vy = 0.0

    @property
    def cls(self):
        return max(self.votes.items(), key=lambda kv: kv[1])[0]

    def predicted_center(self):
        cx, cy = _center(self.box)
        return (cx + self.vx, cy + self.vy)


class Tracker:
    def __init__(self, classes, aspect=4 / 3, min_hits=2, max_misses=3, gate=1.5, line=None):
        self.classes = list(classes)
        self.aspect = aspect          # lebar/tinggi frame, agar jarak x dan y sebanding
        self.min_hits = min_hits
        self.max_misses = max_misses
        self.gate = gate              # jarak maksimum (dalam satuan ukuran kotak) agar deteksi dicocokkan ke trek
        self.line = line
        self.tracks = []
        self._next_id = 1
        self.reset_counts()

    def reset_counts(self):
        self.totals = {c: 0 for c in self.classes}
        self.crossings = {"positive": {c: 0 for c in self.classes}, "negative": {c: 0 for c in self.classes}}

    def _dist(self, track, det_box):
        """Jarak pusat prediksi trek ke deteksi, dalam satuan ukuran kotak (tinggi frame = 1, lebar dikali rasio)."""
        (px, py), (dx, dy) = track.predicted_center(), _center(det_box)
        a = self.aspect
        size = max((track.box[2] - track.box[0]) * a, track.box[3] - track.box[1],
                   (det_box[2] - det_box[0]) * a, det_box[3] - det_box[1], 1e-6)
        return math.hypot((px - dx) * a, py - dy) / size

    def update(self, dets):
        """dets: [{'class','conf','box'}]. Mengembalikan deteksi yang sama + 'id' dan 'confirmed' (kelas = suara terbanyak trek)."""
        pairs = []
        for ti, t in enumerate(self.tracks):
            for di, d in enumerate(dets):
                dist = self._dist(t, d["box"])
                if dist <= self.gate:
                    pairs.append((dist - 0.5 * _iou(t.box, d["box"]), ti, di))
        pairs.sort()
        used_t, used_d, match = set(), set(), {}
        for _, ti, di in pairs:
            if ti in used_t or di in used_d:
                continue
            used_t.add(ti)
            used_d.add(di)
            match[di] = ti

        for ti, t in enumerate(self.tracks):
            if ti not in used_t:
                t.misses += 1

        out = []
        for di, d in enumerate(dets):
            if di in match:
                t = self.tracks[match[di]]
                old_c, new_c = _center(t.box), _center(d["box"])
                t.vx = 0.5 * t.vx + 0.5 * (new_c[0] - old_c[0])
                t.vy = 0.5 * t.vy + 0.5 * (new_c[1] - old_c[1])
                t.box = list(d["box"])
                t.votes[d["class"]] = t.votes.get(d["class"], 0.0) + d["conf"]
                t.hits += 1
                t.misses = 0
                if self.line is not None:
                    self._count_crossing(t, old_c, new_c)
            else:
                t = Track(self._next_id, d)
                self._next_id += 1
                self.tracks.append(t)
            if not t.confirmed and t.hits >= self.min_hits:
                t.confirmed = True
                self.totals[t.cls] += 1
            out.append({**d, "class": t.cls, "id": t.id, "confirmed": t.confirmed})

        self.tracks = [t for t in self.tracks if t.misses <= self.max_misses]
        return out

    def _count_crossing(self, t, old_c, new_c):
        a, b = self.line[:2], self.line[2:]
        if t.hits >= self.min_hits and _segments_cross(old_c, new_c, a, b):
            direction = "positive" if _side(new_c, a, b) > 0 else "negative"
            self.crossings[direction][t.cls] += 1
