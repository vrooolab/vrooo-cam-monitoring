#!/usr/bin/env bash
# Menyalin detektor + model ke Raspberry Pi lalu memasangnya sebagai layanan systemd (vrooo-detector).
# Pemakaian:  npm run deploy:detector -- pi-1 pi-3   [MODEL=models/yolov8n-416.onnx]
# Prasyarat: agent sudah terpasang di Pi itu; model sudah diekspor (bash detector/export-model.sh).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SSH_USER="${SSH_USER:-admin}"
MODEL_FILE="${MODEL:-models/yolov8n-320.onnx}"
[ $# -gt 0 ] || { echo "Pemakaian: $0 <host> [<host> ...]" >&2; exit 1; }
[ -f "$ROOT/detector/$MODEL_FILE" ] || { echo "Model $MODEL_FILE belum ada. Jalankan: bash detector/export-model.sh" >&2; exit 1; }
for host in "$@"; do
  target="$SSH_USER@${host%.local}.local"
  echo "== $target"
  tar -C "$ROOT/detector" -cf - detector.py tracker.py requirements.txt install.sh "$MODEL_FILE" \
    | ssh "$target" 'mkdir -p ~/vrooo-detector && tar -xf - -C ~/vrooo-detector'
  ssh -t "$target" "sudo MODEL=$MODEL_FILE bash ~/vrooo-detector/install.sh"
done
