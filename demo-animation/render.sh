#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BLENDER="/Applications/Blender.app/Contents/MacOS/blender"
BLEND_FILE="$DIR/aamf_demo.blend"
FRAMES_DIR="${FRAMES_DIR:-$DIR/.frames}"
OUT_MP4="${OUT_MP4:-$DIR/aamf_demo.mp4}"

"$BLENDER" --background --python "$DIR/build_scene.py"

if [[ "${1:-full}" == "stills" ]]; then
  shift || true
  STILLS_DIR="${STILLS_DIR:-$DIR/.stills}"
  mkdir -p "$STILLS_DIR"
  FRAMES="${*:-25 100 175 280 445 520 630 748 790 875}"
  for f in $FRAMES; do
    "$BLENDER" --background "$BLEND_FILE" --render-output "$STILLS_DIR/frame_" --render-frame "$f"
  done
  echo "Rendered stills to $STILLS_DIR"
  exit 0
fi

rm -rf "$FRAMES_DIR"
mkdir -p "$FRAMES_DIR"
"$BLENDER" --background "$BLEND_FILE" --render-output "$FRAMES_DIR/frame_" --render-anim

ffmpeg -y -framerate 30 -i "$FRAMES_DIR/frame_%04d.png" \
  -c:v libx264 -pix_fmt yuv420p -crf 17 -preset medium -movflags +faststart \
  "$OUT_MP4"

rm -rf "$FRAMES_DIR"
echo "Rendered video: $OUT_MP4"
