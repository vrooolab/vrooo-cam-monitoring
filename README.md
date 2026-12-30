# VROOO Cam Monitoring

Dashboard monitoring kamera USB untuk 4 Raspberry Pi (satu Pi = satu lengan persimpangan).
Tanpa dependensi npm; hanya Node.js ≥ 24 di laptop dan di Pi.

```
 Kamera USB ── Pi (agent: ffmpeg → MJPEG, port 8081) ──LAN/switch──► Laptop (dashboard, port 8080) ──► Browser
```

- **Agent** (`agent/`) berjalan di tiap Pi sebagai layanan systemd. `ffmpeg` hanya aktif selagi ada penonton
  (berhenti 15 detik setelah penonton terakhir pergi), jadi Pi tidak terbebani saat dashboard tertutup.
- **Dashboard** (`dashboard/`) berjalan di laptop. Pengguna harus login (sesi cookie). Dashboard meneruskan
  (proxy) aliran dari agent memakai token bersama, sehingga token tidak pernah sampai ke browser.
- Perangkat didefinisikan di `config/devices.json` (salin dari `config/devices.example.json`; berkas lokal ini tidak ikut git). Perangkat yang belum terhubung tampil sebagai
  "Perangkat tidak terjangkau" dan otomatis tayang begitu agent-nya hidup.

## Mulai cepat

```bash
npm run setup                       # buat .env (AGENT_TOKEN acak) dan folder data/
npm run user:add -- <nama>          # buat akun dashboard (kata sandi minimal 8 karakter)
npm run deploy -- pi-1 pi-3     # pasang agent di Pi (perlu ssh + sudo di Pi)
npm start                           # dashboard di http://127.0.0.1:8080
```

Dashboard hanya mendengarkan `127.0.0.1` secara bawaan. Untuk membuka dari perangkat lain di LAN,
set `DASHBOARD_HOST` di `.env` dan aktifkan `COOKIE_SECURE=1` bila dilayani lewat HTTPS.

## Menambah / mengaktifkan perangkat

Edit `config/devices.json` (`enabled: true`), lalu `npm run deploy -- pi-2 pi-4`
saat Pi-nya sudah online dan kameranya terpasang. Muat ulang dashboard (atau restart).

## Konfigurasi agent (`/etc/vrooo-cam-agent.env` di Pi)

| Variabel | Bawaan | Keterangan |
|---|---|---|
| `AGENT_TOKEN` | – | Wajib, ≥ 16 karakter, sama dengan `.env` laptop |
| `CAMERA_DEVICE` | `/dev/video0` | Perangkat V4L2 |
| `CAM_WIDTH` / `CAM_HEIGHT` / `CAM_FPS` | 640 / 480 / 15 | Resolusi dan frame rate |
| `JPEG_QUALITY` | 5 | 2 (terbaik) – 31 (terburuk) |
| `INPUT_FORMAT` | `mjpeg` | Bila kamera hanya mendukung YUYV, pakai `auto` |
| `COPY_MJPEG` | 1 (installer) | `1` = salin MJPEG kamera tanpa encode ulang: ffmpeg ±3% vs ±24% satu inti. Kamera UVC tidak menyertakan tabel Huffman; PIL dan Chrome tetap bisa menampilkannya. Set `0` bila kamera/browser bermasalah |
| `SOURCE` | `v4l2` | `test` = pola uji tanpa kamera |

Setelah mengubah: `sudo systemctl restart vrooo-cam-agent`.

## Deteksi kendaraan (YOLOv8n)

Detektor opsional per Pi (`detector/`): membaca stream agent lokal, mendeteksi **hanya kelas yang terdaftar di engine VROOO**
(`motorcycle`, `car`, `heavy` = bus + truk) dan menyajikan hasilnya di `http://<pi>:8082/detections` (token yang sama).
Hasil audit performa dan keputusan desain: [`docs/audit-yolo.md`](docs/audit-yolo.md). Ringkasnya, **320 px @ 2 FPS** (bawaan) memakai ±1,3 inti dari 4 dan tetap nyaman;
640 px hanya ±1,7 FPS dan tidak layak. Beban CPU hampir berbanding lurus dengan `DET_FPS`.

```bash
bash detector/export-model.sh                   # di laptop: ekspor YOLOv8n ke ONNX (unduh ±250 MB, torch tidak dipasang di Pi)
npm run deploy:detector -- pi-1 pi-3        # kirim detektor + model, pasang layanan vrooo-detector
curl -H "Authorization: Bearer $AGENT_TOKEN" http://pi-1.local:8082/detections
```

Konfigurasi di `/etc/vrooo-detector.env` di Pi: `MODEL` (320 atau 416), `DET_FPS` (2), `THREADS` (2), `CONF` (0,35),
`ROI` (pecahan `x0,y0,x1,y1` area jalan; sangat disarankan, memperbesar kendaraan pada input kecil), `THERMAL_SOFT_C` (78),
`MOTION_SKIP` (1), `MOTION_THRESH` (3,0) dan `REFRESH_S` (5): inferensi dilewati bila adegan tidak berubah (selisih citra mini < ambang) dan dipaksa segar tiap `REFRESH_S` detik.
Status `/detections` memuat `motion` dan `skipped` untuk menyetel ambang. Derau kamera C270 yang diukur: median ±1,5.
`COUNT_LINE` (garis hitung `x0,y0,x1,y1`), `TRACK_MIN_HITS` (2), `TRACK_MAX_MISS` (3).
Setiap kendaraan mendapat ID; `totals` = kendaraan unik per kelas sejak mulai/reset, `crossings` = yang menyeberang garis per arah
(`positive`/`negative` = sisi kiri/kanan garis menurut arah dari titik 1 ke titik 2). Kendaraan yang hanya terlihat satu kali
(`TRACK_MIN_HITS`) tidak dihitung. Reset: tombol di dashboard, atau `POST /reset` ke detektor dengan token.
Setelah mengubah: `sudo systemctl restart vrooo-detector`.

Dashboard menampilkan kotak + ID + hitungan di tiap tile (port detektor: `detectorPort` di `devices.json`, bawaan 8082;
`"detector": false` untuk perangkat tanpa detektor). Kotak putus-putus = baru terlihat sekali, belum dihitung.

Tes detektor butuh numpy, pillow, onnxruntime (mis. di venv): `python -m unittest discover -s detector -p test_detector.py`.
Tes integrasi aktif bila `MODEL` dan `TEST_IMAGE` diisi dan Ultralytics terpasang.

## Pemecahan masalah

- **Tile "Kamera tidak ditemukan"**: cek `lsusb` dan `ls /dev/video*` di Pi. Pastikan pengguna `admin` ada di grup `video`
  (installer sudah menambahkannya; perlu restart layanan).
- **Gambar gelap beberapa detik pertama**: normal, auto-exposure kamera sedang menyesuaikan.
- **Galat format**: agent otomatis mencoba `mjpeg` lalu `auto`; lihat `journalctl -u vrooo-cam-agent -f`.
- **Perangkat tidak terjangkau**: cek `systemctl status vrooo-cam-agent`, jaringan, dan bahwa token sama di kedua sisi.
- Hostname `.local` bergantung pada mDNS; bila gagal, isi alamat IP di `config/devices.json`.

## Keamanan

- Login: kata sandi di-hash scrypt, sesi cookie `HttpOnly` + `SameSite=Strict`, kedaluwarsa idle 8 jam / mutlak 24 jam,
  pembatasan percobaan login (5 gagal → kunci 10 menit), proteksi CSRF, header CSP.
- Agent meminta `Authorization: Bearer <AGENT_TOKEN>`; `.env` dan `data/users.json` bermode 600 dan di-ignore git.
- Jangan commit `.env`, `data/`, atau token. Aliran kamera tidak terenkripsi di LAN (HTTP); gunakan hanya di jaringan tepercaya.

## Tes

```bash
npm test   # 20 tes: parser MJPEG, autentikasi, agent + dashboard end-to-end (memakai ffmpeg palsu)
# detektor (Python, 9 tes): lihat bagian Deteksi kendaraan
```
