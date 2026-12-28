import argparse
import os
import sys
from typing import Sequence
import bpy

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from scene.animation import clear_scene, smooth_all_keyframes
from scene.hud import build_camera_and_hud, build_lighting_and_backdrop
from scene.stage_dag import UNITS_SPEC, build_stage_agents, build_stage_dag
from scene.stage_intake import build_stage_index, build_stage_projection
from scene.stage_oracle import build_stage_oracle
from scene.stage_subtask import build_stage_subtask_zoom
from scene.theme import SceneContext, THEMES, hex_rgba, load_fonts
from scene.timeline import DEFAULT_STILL_FRAMES, FPS, FRAME_END, FRAME_START, MARKERS, RES_X, RES_Y, SAMPLES


def parse_cli_args() -> argparse.Namespace:
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(description="Build and optionally render the AAMF Blender demo animation scene")
    parser.add_argument("--theme", choices=sorted(THEMES.keys()), default="dark")
    parser.add_argument("--out", default=None)
    parser.add_argument("--render-stills", default=None)
    parser.add_argument("--frames", nargs="*", type=int, default=None)
    parser.add_argument("--render-mp4", default=None)
    return parser.parse_args(argv)


def configure_scene(ctx: SceneContext) -> None:
    scene = ctx.scene
    scene.frame_start = FRAME_START
    scene.frame_end = FRAME_END
    scene.render.fps = FPS
    scene.render.engine = "BLENDER_EEVEE"
    scene.eevee.taa_render_samples = SAMPLES
    if hasattr(scene.eevee, "use_shadows"):
        scene.eevee.use_shadows = False
    scene.render.resolution_x = RES_X
    scene.render.resolution_y = RES_Y
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.image_settings.compression = 0
    scene.view_settings.view_transform = "Standard"
    scene.view_settings.look = "None"
    scene.view_settings.exposure = 0.0

    world = bpy.data.worlds.new("AAMF_World")
    scene.world = world
    bg_node = world.node_tree.nodes.get("Background")
    if bg_node:
        bg_node.inputs["Color"].default_value = hex_rgba(ctx.palette.bg, 1.0)
        bg_node.inputs["Strength"].default_value = 1.0

    for frame, marker_name in MARKERS:
        scene.timeline_markers.new(marker_name, frame=frame)


def build_scene(theme_name: str = "dark", out_blend: str | None = None) -> SceneContext:
    clear_scene()
    theme = THEMES[theme_name]
    ctx = SceneContext(scene=bpy.context.scene, theme=theme, fonts=load_fonts())
    configure_scene(ctx)

    build_lighting_and_backdrop(ctx)
    build_camera_and_hud(ctx)

    sym_positions = build_stage_index(ctx)
    build_stage_projection(ctx, sym_positions, UNITS_SPEC)
    build_stage_dag(ctx, UNITS_SPEC)
    build_stage_agents(ctx)
    build_stage_subtask_zoom(ctx)
    build_stage_oracle(ctx)

    smooth_all_keyframes("BEZIER")

    if out_blend is None:
        out_blend = os.path.join(SCRIPT_DIR, f"aamf_demo_{theme_name}.blend")
    bpy.ops.wm.save_as_mainfile(filepath=out_blend)
    print(f"Saved Blender project ({theme_name}): {out_blend}")
    return ctx


def render_stills(scene: bpy.types.Scene, stills_dir: str, frames: Sequence[int]) -> None:
    os.makedirs(stills_dir, exist_ok=True)
    for frame in frames:
        scene.frame_set(frame)
        scene.render.filepath = os.path.join(stills_dir, f"frame_{frame:04d}.png")
        bpy.ops.render.render(write_still=True)


def render_mp4(scene: bpy.types.Scene, out_path: str) -> None:
    if hasattr(scene.render.image_settings, "media_type"):
        scene.render.image_settings.media_type = "VIDEO"
    else:
        scene.render.image_settings.file_format = "FFMPEG"
    scene.render.ffmpeg.format = "MPEG4"
    scene.render.ffmpeg.codec = "H264"
    scene.render.ffmpeg.constant_rate_factor = "HIGH"
    scene.render.ffmpeg.ffmpeg_preset = "GOOD"
    scene.render.filepath = out_path
    bpy.ops.render.render(animation=True)


if __name__ == "__main__":
    args = parse_cli_args()
    ctx = build_scene(theme_name=args.theme, out_blend=args.out)
    if args.render_stills:
        render_stills(ctx.scene, args.render_stills, args.frames or DEFAULT_STILL_FRAMES)
    if args.render_mp4:
        render_mp4(ctx.scene, args.render_mp4)
