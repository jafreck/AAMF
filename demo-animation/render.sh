#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

resolve_blender() {
  if [[ -n "${BLENDER:-}" ]]; then
    printf '%s\n' "$BLENDER"
    return
  fi
  if [[ -x "/Applications/Blender.app/Contents/MacOS/blender" ]]; then
    printf '%s\n' "/Applications/Blender.app/Contents/MacOS/blender"
    return
  fi
  if command -v blender >/dev/null 2>&1; then
    command -v blender
    return
  fi
  echo "Error: Blender executable not found (set BLENDER or add blender to PATH)" >&2
  exit 1
}

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: required command '$1' not found in PATH" >&2
    exit 1
  fi
}

THEME="${THEME:-dark}"
MODE="full"
EXTRA_FRAMES=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --theme)
      if [[ $# -lt 2 ]]; then
        echo "Error: --theme requires a value (dark, light, or both)" >&2
        exit 1
      fi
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
    -*)
      echo "Error: unknown option '$1'" >&2
      exit 1
      ;;
    *)
      if [[ ! "$1" =~ ^[0-9]+$ ]]; then
        echo "Error: expected numeric frame number, got '$1'" >&2
        exit 1
      fi
      EXTRA_FRAMES+=("$1")
      shift
      ;;
  esac
done

case "$THEME" in
  dark|light|both) ;;
  *)
    echo "Error: invalid theme '$THEME' (expected dark, light, or both)" >&2
    exit 1
    ;;
esac

BLENDER_BIN="$(resolve_blender)"
if [[ "$MODE" == "full" ]]; then
  require_cmd ffmpeg
  require_cmd img2webp
fi

CLEANUP_PATHS=()
cleanup() {
  if [[ ${#CLEANUP_PATHS[@]} -gt 0 ]]; then
    rm -rf "${CLEANUP_PATHS[@]}"
  fi
}
trap cleanup EXIT

encode_webp() {
  local in_mp4="$1"
  local out_webp="$2"
  local webp_fps="${WEBP_FPS:-14}"
  local webp_width="${WEBP_WIDTH:-1120}"
  local webp_q="${WEBP_Q:-72}"
  local frame_ms=$(( (1000 + webp_fps / 2) / webp_fps ))
  local tmpd
  tmpd="$(mktemp -d "${TMPDIR:-/tmp}/aamf_webp_XXXXXX")"
  CLEANUP_PATHS+=("$tmpd")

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
  palette_png="$(mktemp "${TMPDIR:-/tmp}/aamf_palette_XXXXXX.png")"
  CLEANUP_PATHS+=("$palette_png")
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
  local blend_file="$DIR/aamf_demo_${theme}.blend"
  local stills_dir="${STILLS_DIR:-${STILLS_DIR_BASE:-$DIR/.stills}_${theme}}"
  local out_mp4="${OUT_MP4:-$DIR/aamf_demo_${theme}.mp4}"
  local out_webp="${OUT_WEBP:-$DIR/aamf_demo_${theme}.webp}"
  local out_gif="${OUT_GIF:-$DIR/aamf_demo_${theme}.gif}"

  if [[ "$MODE" == "stills" ]]; then
    local blender_args=(--theme "$theme" --out "$blend_file" --render-stills "$stills_dir")
    if [[ ${#EXTRA_FRAMES[@]} -gt 0 ]]; then
      blender_args+=(--frames "${EXTRA_FRAMES[@]}")
    fi
    "$BLENDER_BIN" --background --python "$DIR/build_scene.py" -- "${blender_args[@]}"
    echo "Rendered $theme stills to $stills_dir"
    return
  fi

  local raw_mp4="${out_mp4%.mp4}.raw.mp4"
  CLEANUP_PATHS+=("$raw_mp4")
  rm -f "$raw_mp4" "$out_mp4"

  "$BLENDER_BIN" --background --python "$DIR/build_scene.py" -- \
    --theme "$theme" --out "$blend_file" --render-mp4 "$raw_mp4"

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
    STILLS_DIR="" OUT_MP4="" OUT_WEBP="" OUT_GIF="" render_theme "$t"
  done
else
  render_theme "$THEME"
fi
