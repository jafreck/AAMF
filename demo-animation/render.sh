#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BLENDER="/Applications/Blender.app/Contents/MacOS/blender"

THEME="${THEME:-dark}"
MODE="full"
EXTRA_FRAMES=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --theme)
      THEME="$2"
      shift 2
      ;;
    --theme=*)
      THEME="${1#*=}"
      shift
      ;;
    stills|full)
      MODE="$1"
      shift
      ;;
    *)
      EXTRA_FRAMES+=("$1")
      shift
      ;;
  esac
done

encode_gif() {
  local in_mp4="$1"
  local out_gif="$2"
  local palette_png
  palette_png="$(mktemp /tmp/aamf_palette_XXXXXX.png)"
  local gif_fps="${GIF_FPS:-10}"
  local gif_width="${GIF_WIDTH:-720}"

  ffmpeg -y -v error -i "$in_mp4" \
    -vf "fps=${gif_fps},scale=${gif_width}:-1:flags=lanczos,palettegen=max_colors=64:stats_mode=diff" \
    "$palette_png"

  ffmpeg -y -v error -i "$in_mp4" -i "$palette_png" \
    -lavfi "fps=${gif_fps},scale=${gif_width}:-1:flags=lanczos [x]; [x][1:v] paletteuse=dither=none:diff_mode=rectangle" \
    -loop 0 "$out_gif"

  rm -f "$palette_png"
}

render_theme() {
  local theme="$1"
  local suffix=""
  if [[ "$theme" != "dark" ]]; then
    suffix="_$theme"
  fi

  local blend_file="$DIR/aamf_demo${suffix}.blend"
  local frames_dir="${FRAMES_DIR:-$DIR/.frames${suffix}}"
  local stills_dir="${STILLS_DIR:-$DIR/.stills${suffix}}"
  local out_mp4="${OUT_MP4:-$DIR/aamf_demo${suffix}.mp4}"
  local out_gif="${OUT_GIF:-$DIR/aamf_demo${suffix}.gif}"

  "$BLENDER" --background --python "$DIR/build_scene.py" -- --theme "$theme" --out "$blend_file"

  if [[ "$MODE" == "stills" ]]; then
    mkdir -p "$stills_dir"
    local frames
    if [[ ${#EXTRA_FRAMES[@]} -gt 0 ]]; then
      frames=("${EXTRA_FRAMES[@]}")
    else
      frames=(28 90 175 280 455 520 752 790 875)
    fi
    for f in "${frames[@]}"; do
      "$BLENDER" --background "$blend_file" --render-output "$stills_dir/frame_" --render-frame "$f"
    done
    echo "Rendered $theme stills to $stills_dir"
    return
  fi

  rm -rf "$frames_dir"
  mkdir -p "$frames_dir"
  "$BLENDER" --background "$blend_file" --render-output "$frames_dir/frame_" --render-anim

  ffmpeg -y -v error -framerate 30 -i "$frames_dir/frame_%04d.png" \
    -c:v libx264 -pix_fmt yuv420p -crf 17 -preset medium -movflags +faststart \
    "$out_mp4"

  encode_gif "$out_mp4" "$out_gif"

  rm -rf "$frames_dir"
  echo "Rendered $theme video: $out_mp4"
  echo "Rendered $theme GIF:   $out_gif"
}

if [[ "$THEME" == "both" ]]; then
  for t in dark light; do
    FRAMES_DIR="${FRAMES_DIR_BASE:-$DIR/.frames}_$t" \
    STILLS_DIR="${STILLS_DIR_BASE:-$DIR/.stills}_$t" \
    OUT_MP4="" \
    OUT_GIF="" \
      render_theme "$t"
  done
else
  render_theme "$THEME"
fi
