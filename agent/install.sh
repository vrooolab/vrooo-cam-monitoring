#!/usr/bin/env bash
# Memasang agent kamera sebagai layanan systemd di Raspberry Pi. Idempotent: aman dijalankan ulang.
# Jalankan di Pi, dari folder agent:   sudo bash install.sh
#
# Token dibaca dari berkas .token di folder ini (dibuat oleh scripts/push-agent.sh, dihapus setelah dipakai)
# atau dari variabel AGENT_TOKEN. Tanpa keduanya, konfigurasi /etc/vrooo-cam-agent.env yang ada dipertahankan.
set -euo pipefail

[ "$EUID" -eq 0 ] || { echo "Jalankan dengan sudo." >&2; exit 1; }

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SVC_USER="${SERVICE_USER:-${SUDO_USER:-admin}}"
HOME_DIR="$(getent passwd "$SVC_USER" | cut -d: -f6)"
NODE_BIN="${NODE_BIN:-$HOME_DIR/.local/opt/node/bin/node}"
ENV_FILE=/etc/vrooo-cam-agent.env
UNIT_FILE=/etc/systemd/system/vrooo-cam-agent.service

[ -x "$NODE_BIN" ] || { echo "Node.js tidak ditemukan di $NODE_BIN (butuh Node 24 atau lebih baru)." >&2; exit 1; }
[ -f "$APP_DIR/agent.mjs" ] || { echo "agent.mjs tidak ada di $APP_DIR." >&2; exit 1; }

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo ">> Memasang ffmpeg"
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg
fi

TOKEN="${AGENT_TOKEN:-}"
if [ -z "$TOKEN" ] && [ -f "$APP_DIR/.token" ]; then TOKEN="$(tr -d '\r\n' < "$APP_DIR/.token")"; fi
if [ -n "$TOKEN" ]; then
  [ "${#TOKEN}" -ge 16 ] || { echo "Token terlalu pendek (minimal 16 karakter)." >&2; exit 1; }
  echo ">> Menulis $ENV_FILE"
  (umask 077; cat > "$ENV_FILE" <<EOF
AGENT_TOKEN=$TOKEN
AGENT_PORT=${AGENT_PORT:-8081}
SOURCE=${SOURCE:-v4l2}
CAMERA_DEVICE=${CAMERA_DEVICE:-/dev/video0}
CAM_WIDTH=${CAM_WIDTH:-640}
CAM_HEIGHT=${CAM_HEIGHT:-480}
CAM_FPS=${CAM_FPS:-15}
# Salin MJPEG kamera tanpa encode ulang: CPU ffmpeg turun dari ±24% ke ±3% satu inti (diukur di Pi 4).
COPY_MJPEG=${COPY_MJPEG:-1}
EOF
  )
  chmod 600 "$ENV_FILE"
  rm -f "$APP_DIR/.token"
elif [ ! -f "$ENV_FILE" ]; then
  echo "Belum ada $ENV_FILE dan tidak ada token. Sertakan AGENT_TOKEN atau berkas .token." >&2
  exit 1
fi

usermod -aG video "$SVC_USER"

echo ">> Menulis $UNIT_FILE"
cat > "$UNIT_FILE" <<EOF
[Unit]
Description=VROOO camera agent
After=network-online.target
Wants=network-online.target

[Service]
User=$SVC_USER
SupplementaryGroups=video
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN $APP_DIR/agent.mjs
Restart=always
RestartSec=3
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=full

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable vrooo-cam-agent >/dev/null
systemctl restart vrooo-cam-agent
sleep 2
systemctl --no-pager --lines=5 status vrooo-cam-agent | sed -n 1,8p
echo ">> Agent aktif: $(systemctl is-active vrooo-cam-agent)"
