# Audit: YOLOv8n di Raspberry Pi 4

Tanggal ukur: 2026-12-30. Perangkat: `pi-1` (Pi 4 Model B Rev 1.5, 4 inti Cortex-A72 1,8 GHz, RAM 4 GB, tanpa NPU),
Logitech C270 640×480 @ 15 FPS. Model: YOLOv8n FP32 (ONNX), ONNX Runtime 1.32, Python 3.13. `pi-3` belum diukur.

## Kelas yang dideteksi

Hanya kelas yang terdaftar di engine VROOO (`contracts/examples`): `motorcycle`, `car`, `heavy`.
COCO `car`→car, `motorcycle`→motorcycle, `bus`+`truck`→heavy. Orang dan sepeda dibuang (fase pedestrian belum ada di v1, keputusan K9).

## Hasil

Inferensi murni (tanpa praproses), 4 thread, `pi-1` dalam kondisi panas (72–83 °C, throttle aktif):

| Input | Median | FPS | Catatan |
|---|---|---|---|
| 640 px | 560–590 ms | 1,7–1,8 | tidak layak; p95 sampai 1,7 s karena throttle |
| 416 px | 225–230 ms | 4,3–4,4 | batas layak bila pendinginan baik |
| 320 px | 129–141 ms | 7,1–7,7 | terbaik |

Perbandingan runtime pada kondisi sama: NCNN 7,5 FPS (320 px), 4,7 FPS (416 px) vs ONNX Runtime 7,2 dan 3,8.
Selisihnya kecil, jadi tidak sepadan pindah runtime. Thread 3 hampir sama dengan 4 (selisih <5%), dan 2 thread jelas lebih lambat.

End-to-end memakai `detector.py` (praproses + inferensi + pascaproses), kamera asli aktif, suhu ±50 °C:

| Konfigurasi | FPS tercapai | praproses | inferensi | pascaproses |
|---|---|---|---|---|
| 640 px, target 5 | 1,7 | 22 ms | 535 ms | 1,4 ms |
| 416 px, target 5 | 3,9 | 18 ms | 229 ms | 1,1 ms |
| **320 px, target 5** | **5,0** | 14 ms | 150 ms | 1,1 ms |
| 320 px, target 8 | 6,4 | 14 ms | 139 ms | 1,0 ms |

Stream kamera tetap **15,1 FPS** dengan dan tanpa detektor berjalan (detektor berprioritas `Nice=10`, 3 dari 4 inti).
Praproses dan pascaproses hanya ±10% dari waktu total; inferensi adalah bottleneck, jadi optimasi lanjutan harus
mengurangi piksel yang dikirim ke model (ROI, ukuran input) atau frekuensi deteksi.

## Temuan perangkat keras

- `pi-1` pernah **under-voltage** dan throttle suhu (`get_throttled=0xd0005` saat beban penuh), suhu 61 °C saat diam.
  Pakai catu daya 5 V/3 A asli dan pasang heatsink + kipas. Tanpa itu FPS jatuh dan tidak stabil.
- `pi-3` bersih (`0x0`, 56 °C saat diam).
- **Tidak ada kipas yang menyala di Pi mana pun** (kipas jumper belum berfungsi, penyebab belum diketahui). Pada uji beban 4 inti selama 60 dtk tanpa kipas,
  suhu mendatar di 51 °C (`pi-1`) dan 69 °C (`pi-3`) tanpa throttle baru. Catu daya `pi-1` masih adaptor bawaan; under-voltage perlu dipantau (`vcgencmd get_throttled`).
- `/tmp` Pi adalah tmpfs (RAM 1,9 GB): `pip install torch` gagal "No space left" di sana. Karena itu torch hanya dipakai di laptop.

## Beban menurut laju deteksi (`pi-1`, kamera ditonton dashboard, 320 px)

Total CPU sistem (4 inti = 4,00). Baseline tanpa detektor: **0,32 inti** (agent + ffmpeg encode-ulang 15 FPS, ffmpeg ±23% satu inti).

| Laju deteksi | Thread | CPU total | Latensi inferensi | Suhu |
|---|---|---|---|---|
| 1 FPS | 2 | 0,65 inti | 171 ms | 39 °C |
| 1 FPS | 3 | 0,79 inti | 150 ms | 39 °C |
| 2 FPS | 3 | 1,58 inti | 146 ms | 41 °C |
| 5 FPS (target) | 3 | 3,12 inti | 395 ms | 45 °C |

- Biaya detektor ≈ 0,5 inti per 1 FPS (3 thread). Menurunkan laju adalah penghemat paling langsung.
- Pada target 5 FPS, hanya 4,07 FPS tercapai dan latensi inferensi naik ke 395 ms karena berebut inti dengan ffmpeg dan dashboard.
  Jadi 5 FPS tidak realistis selagi kamera ditonton; **2 FPS dipilih sebagai bawaan** dan `THREADS=2` agar 2 inti tersisa untuk agent/ffmpeg.
- 416 px pada 2 FPS = 2,05 inti, 1 FPS = 1,03 inti.

## Hemat ffmpeg dan deteksi saat adegan diam (terpasang di `pi-1`, `pi-3`)

- `COPY_MJPEG=1`: ffmpeg 23,9% → 3,2% satu inti, stream tetap 15,0 FPS, frame valid di PIL dan Chrome.
- Lewati deteksi saat adegan tidak berubah: pada adegan nyaris diam, hanya ±0,2 inferensi/detik terjadi dan detektor memakai ±17% satu inti
  (100 MB RAM, 36–51 °C). Penghematan ini **belum terbukti di persimpangan ramai**: lalu lintas bergerak terus, jadi hematnya kecil
  di jam sibuk dan besar saat sepi/malam. Ambang `MOTION_THRESH` perlu disetel di lokasi.

## Optimasi di `detector/detector.py`

1. Hanya frame terbaru yang diproses; tidak ada antrean, jadi tidak ada lag.
2. Frame yang dilewati tidak di-decode (JPEG: hanya byte yang dibaca).
3. Decode JPEG langsung di skala 1/2 atau 1/4 (`PIL draft`).
4. ROI opsional (`ROI=x0,y0,x1,y1`): hanya area jalan masuk ke model, jadi kendaraan lebih besar pada input kecil.
5. Hanya 4 kolom kelas dihitung, ambang kepercayaan sebelum NMS, NMS per kelas engine.
6. Laju deteksi turun otomatis (hingga 4×) saat suhu ≥ `THERMAL_SOFT_C` (78 °C) dan pulih saat < 73 °C.
7. Prioritas proses rendah, batas memori 700 MB.

## Batasan dan yang belum terbukti

- Akurasi **belum diuji pada rekaman persimpangan sungguhan**. Satu-satunya gambar uji adalah `bus.jpg` (bus terdeteksi sebagai `heavy`,
  posisi kotak cocok dengan Ultralytics dalam 2%). Pada 320 px, motor yang jauh kemungkinan besar terlewat. Perlu rekaman nyata
  dari sudut kamera di lokasi, lalu ukur recall per kelas sebelum memilih 320 atau 416.
- 5 FPS cukup untuk menghitung kendaraan antre, tetapi pelacakan (track ID, `SV-04`) pada kendaraan cepat perlu pengujian. Pelacak belum dibuat.
- Tanpa akselerator, Pi 4 tidak akan mencapai 15 FPS dengan model ini. Pilihan bila 5 FPS kurang: Coral USB Edge TPU (model int8 TFLite),
  atau Pi 5 + AI HAT. Keduanya perlu pengadaan dan konversi model.
- Karena detektor membaca stream agent, `ffmpeg` aktif terus selagi detektor berjalan (tidak berhenti saat dashboard ditutup). Ini menambah beban CPU dan panas dibanding agent saja.
- Hasil dari satu Pi; Pi lain bisa berbeda tergantung pendinginan dan catu daya.
