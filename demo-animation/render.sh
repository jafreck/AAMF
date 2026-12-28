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

encode_webp() {
  local in_mp4="$1"
  local out_webp="$2"
  local webp_fps="${WEBP_FPS:-14}"
  local webp_width="${WEBP_WIDTH:-1120}"
  local webp_q="${WEBP_Q:-72}"
  local frame_ms=$(( (1000 + webp_fps / 2) / webp_fps ))
  local tmpd
  tmpd="$(mktemp -d /tmp/aamf_webp_XXXXXX)"

  ffmpeg -y -v error -i "$in_mp4" \
    -vf "fps=${webp_fps},scale=${webp_width}:-1:flags=lanczos" \
    "$tmpd/f_%04d.png"

  img2webp -loop 0 -min_size -d "$frame_ms" -lossy -q "$webp_q" -m 4 \
    "$tmpd"/f_*.png -o "$out_webp"

  rm -rf "$tmpd"
}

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
  local stills_dir="${STILLS_DIR:-$DIR/.stills${suffix}}"
  local out_mp4="${OUT_MP4:-$DIR/aamf_demo${suffix}.mp4}"
  local out_webp="${OUT_WEBP:-$DIR/aamf_demo${suffix}.webp}"
  local out_gif="${OUT_GIF:-$DIR/aamf_demo${suffix}.gif}"

  "$BLENDER" --background --python "$DIR/build_scene.py" -- --theme "$theme" --out "$blend_file"

  if [[ "$MODE" == "stills" ]]; then
    mkdir -p "$stills_dir"
    local frames
    if [[ ${#EXTRA_FRAMES[@]} -gt 0 ]]; then
      frames=("${EXTRA_FRAMES[@]}")
    else
      frames=(28 175 280 542 676 735 798 995 1080)
    fi
    local frame_csv
    frame_csv="$(IFS=,; echo "${frames[*]}")"
    "$BLENDER" --background "$blend_file" --python-expr "
import bpy
scene = bpy.context.scene
for f in [${frame_csv}]:
    scene.frame_set(f)
    scene.render.filepath = '${stills_dir}/frame_' + f'{f:04d}.png'
    bpy.ops.render.render(write_still=True)
"
    echo "Rendered $theme stills to $stills_dir"
    return
  fi

  local raw_mp4="${out_mp4%.mp4}.raw.mp4"
  rm -f "$raw_mp4" "$out_mp4"
  "$BLENDER" --background "$blend_file" --python-expr "
import bpy
s = bpy.context.scene
if hasattr(s.render.image_settings, 'media_type'):
    s.render.image_settings.media_type = 'VIDEO'
else:
    s.render.image_settings.file_format = 'FFMPEG'
s.render.ffmpeg.format = 'MPEG4'
s.render.ffmpeg.codec = 'H264'
s.render.ffmpeg.constant_rate_factor = 'HIGH'
s.render.ffmpeg.ffmpeg_preset = 'GOOD'
s.render.filepath = '${raw_mp4}'
bpy.ops.render.render(animation=True)
"

  ffmpeg -y -v error -i "$raw_mp4" -c copy -movflags +faststart "$out_mp4"
  rm -f "$raw_mp4"

  encode_webp "$out_mp4" "$out_webp"
  if [[ "${GENERATE_GIF:-0}" == "1" ]]; then
    encode_gif "$out_mp4" "$out_gif"
    echo "Rendered $theme GIF:   $out_gif"
  fi

  echo "Rendered $theme video: $out_mp4"
  echo "Rendered $theme WebP:  $out_webp"
}

if [[ "$THEME" == "both" ]]; then
  for t in dark light; do
    STILLS_DIR="${STILLS_DIR_BASE:-$DIR/.stills}_$t" \
    OUT_MP4="" \
    OUT_WEBP="" \
    OUT_GIF="" \
      render_theme "$t"
  done
else
  render_theme "$THEME"
fi
