#!/usr/bin/env bash
# Memasang detektor kendaraan sebagai layanan systemd di Raspberry Pi. Idempotent.
# Jalankan di Pi, dari folder detector:   sudo bash install.sh
# Prasyarat: agent kamera sudah terpasang (token dibaca dari /etc/vrooo-cam-agent.env) dan python3 + python3-venv.
set -euo pipefail
[ "$EUID" -eq 0 ] || { echo "Jalankan dengan sudo." >&2; exit 1; }

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SVC_USER="${SERVICE_USER:-${SUDO_USER:-admin}}"
AGENT_ENV=/etc/vrooo-cam-agent.env
ENV_FILE=/etc/vrooo-detector.env
UNIT_FILE=/etc/systemd/system/vrooo-detector.service
MODEL_FILE="${MODEL:-models/yolov8n-320.onnx}"

[ -f "$AGENT_ENV" ] || { echo "$AGENT_ENV tidak ada: pasang agent kamera dulu (npm run deploy)." >&2; exit 1; }
[ -f "$APP_DIR/$MODEL_FILE" ] || { echo "Model $MODEL_FILE tidak ada. Buat dengan: bash detector/export-model.sh" >&2; exit 1; }

if [ ! -x "$APP_DIR/venv/bin/python" ]; then
  echo ">> Membuat venv"
  sudo -u "$SVC_USER" python3 -m venv "$APP_DIR/venv"
fi
echo ">> Memasang dependensi (numpy, onnxruntime, pillow)"
# /tmp di Raspberry Pi OS adalah tmpfs (RAM); arahkan berkas sementara pip ke kartu SD.
sudo -u "$SVC_USER" mkdir -p "$APP_DIR/.tmp"
sudo -u "$SVC_USER" env TMPDIR="$APP_DIR/.tmp" "$APP_DIR/venv/bin/pip" install -q --no-cache-dir \
  --disable-pip-version-check -r "$APP_DIR/requirements.txt"
rm -rf "$APP_DIR/.tmp"

if [ ! -f "$ENV_FILE" ]; then
  echo ">> Menulis $ENV_FILE"
  (umask 022; cat > "$ENV_FILE" <<EOF2
MODEL=$APP_DIR/$MODEL_FILE
DET_FPS=${DET_FPS:-2}
THREADS=${THREADS:-2}
CONF=${CONF:-0.35}
# ROI=0.0,0.3,1.0,1.0   pecahan x0,y0,x1,y1 area jalan; kosongkan untuk seluruh frame
THERMAL_SOFT_C=${THERMAL_SOFT_C:-78}
# COUNT_LINE=0.0,0.6,1.0,0.6   garis hitung x0,y0,x1,y1 (pecahan 0..1); hitung kendaraan yang menyeberang per arah
# TRACK_MIN_HITS=2             deteksi minimal agar kendaraan dianggap nyata dan masuk hitungan unik
# TRACK_MAX_MISS=3             langkah inferensi tanpa deteksi sebelum trek dihapus
EOF2
  )
else
  echo ">> $ENV_FILE sudah ada, dipertahankan"
fi

echo ">> Menulis $UNIT_FILE"
cat > "$UNIT_FILE" <<EOF2
[Unit]
Description=VROOO vehicle detector (YOLOv8n)
After=vrooo-cam-agent.service
Wants=vrooo-cam-agent.service

[Service]
User=$SVC_USER
EnvironmentFile=$AGENT_ENV
EnvironmentFile=$ENV_FILE
WorkingDirectory=$APP_DIR
ExecStart=$APP_DIR/venv/bin/python $APP_DIR/detector.py
# Prioritas rendah: agent kamera dan ffmpeg selalu didahulukan, sehingga stream tidak turun saat deteksi berat.
Nice=10
OOMScoreAdjust=300
MemoryMax=700M
Restart=always
RestartSec=5
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=full

[Install]
WantedBy=multi-user.target
EOF2

systemctl daemon-reload
systemctl enable vrooo-detector >/dev/null
systemctl restart vrooo-detector
sleep 4
systemctl --no-pager --lines=4 status vrooo-detector | sed -n 1,8p
echo ">> Detektor aktif: $(systemctl is-active vrooo-detector)"
