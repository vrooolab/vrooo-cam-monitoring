#!/usr/bin/env bash
# Mengekspor YOLOv8n ke ONNX statis (dijalankan di LAPTOP, bukan di Pi). Hasil: detector/models/yolov8n-<ukuran>.onnx
# Pemakaian:  bash detector/export-model.sh [ukuran ...]     bawaan: 320 416
# Butuh python3-venv dan unduhan ~250 MB (torch versi CPU + bobot yolov8n.pt dari rilis resmi Ultralytics).
# Lingkungan sementara dihapus di akhir. Torch tidak pernah dipasang di Pi.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SIZES=("$@"); [ ${#SIZES[@]} -gt 0 ] || SIZES=(320 416)
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
python3 -m venv "$WORK/venv"
"$WORK/venv/bin/pip" install -q --no-cache-dir torch --index-url https://download.pytorch.org/whl/cpu
"$WORK/venv/bin/pip" install -q --no-cache-dir ultralytics onnx onnxslim onnxruntime
mkdir -p "$ROOT/models"
cd "$WORK"
for sz in "${SIZES[@]}"; do
  "$WORK/venv/bin/yolo" export model=yolov8n.pt format=onnx imgsz="$sz" simplify=True opset=12
  mv yolov8n.onnx "$ROOT/models/yolov8n-$sz.onnx"
  echo ">> $ROOT/models/yolov8n-$sz.onnx"
done
