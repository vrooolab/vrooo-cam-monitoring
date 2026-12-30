#!/usr/bin/env bash
# Menyalin agent kamera ke Raspberry Pi lalu memasangnya sebagai layanan systemd.
# Pemakaian:  npm run deploy -- pi-1 pi-3      (atau: bash scripts/push-agent.sh pi-1 ...)
# Akan meminta kata sandi SSH dan sudo untuk tiap Pi. Pi harus sudah punya Node.js 24+ dan akses internet
# (untuk memasang ffmpeg bila belum ada). Variabel: SSH_USER (bawaan: admin).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SSH_USER="${SSH_USER:-admin}"

if [ $# -eq 0 ]; then
  echo "Pemakaian: $0 <host> [<host> ...]   contoh: $0 pi-1 pi-3" >&2
  exit 1
fi

TOKEN="$(grep -E '^AGENT_TOKEN=' "$ROOT/.env" 2>/dev/null | head -1 | cut -d= -f2- || true)"
if [ -z "$TOKEN" ]; then
  echo "AGENT_TOKEN belum ada di .env. Jalankan dulu: npm run setup" >&2
  exit 1
fi

for host in "$@"; do
  target="$SSH_USER@${host%.local}.local"
  echo "== $target"
  tar -C "$ROOT/agent" -cf - agent.mjs mjpeg-parser.mjs install.sh \
    | ssh "$target" 'mkdir -p ~/vrooo-cam-agent && tar -xf - -C ~/vrooo-cam-agent'
  printf '%s' "$TOKEN" | ssh "$target" 'umask 077; cat > ~/vrooo-cam-agent/.token'
  ssh -t "$target" 'sudo bash ~/vrooo-cam-agent/install.sh'
done
