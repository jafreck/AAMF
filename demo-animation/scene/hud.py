import math
import bpy
import bmesh
from mathutils import Euler, Matrix, Vector

from scene.animation import key_color_track
from scene.geometry import (
    create_bezier_edge,
    create_diamond,
    create_ring,
    create_text,
    link_obj,
    make_empty,
)
from scene.theme import SceneContext, hex_rgba
from scene.timeline import CAMERA_KEYFRAMES, STAGES, TIMELINE
from scene.widgets import PillStyle, add_hud_caption, create_status_pill


HUD_PILL_STYLE = PillStyle(
    width=0.63,
    height=0.175,
    radius=0.085,
    slab_depth=0.004,
    rim_tube=0.0065,
    rim_dz=0.004,
    dot_radius=0.025,
    dot_depth=0.005,
    dot_dx=-0.245,
    dot_dz=0.005,
    dot_segs=20,
    txt_size=0.072,
    txt_dx=-0.195,
    txt_dz=0.006,
    bg_color="card_bg",
    init_rim_strength=0.9,
    init_dot_strength=1.0,
    init_txt_strength=1.0,
)


def build_lighting_and_backdrop(ctx: SceneContext) -> None:
    col_lights = ctx.collection("07_Lighting")
    col_stage = ctx.collection("01_Stage_Canvas")

    for spec in ctx.theme.lights:
        ld = bpy.data.lights.new(f"{spec.name}_Light", "AREA")
        ld.shape = "RECTANGLE"
        ld.size = spec.size_x
        ld.size_y = spec.size_y
        ld.energy = spec.energy
        ld.color = hex_rgba(spec.color_hex)[:3]
        obj = bpy.data.objects.new(spec.name, ld)
        obj.location = spec.location
        obj.rotation_euler = Euler(tuple(math.radians(a) for a in spec.rotation_deg), "XYZ")
        link_obj(obj, col_lights)

    if ctx.theme.is_light:
        floor_mat = ctx.static_emissive_mat("bg", strength=1.0)
    else:
        floor_mat = ctx.card_mat("bg", roughness=0.88, metallic=0.05)

    bm = bmesh.new()
    bmesh.ops.create_grid(bm, x_segments=1, y_segments=1, size=56.0)
    fmesh = bpy.data.meshes.new("BackdropFloor_Mesh")
    bm.to_mesh(fmesh)
    bm.free()
    floor = bpy.data.objects.new("BackdropFloor", fmesh)
    floor.location = (14.0, 0.0, -0.35)
    floor.data.materials.append(floor_mat)
    link_obj(floor, col_stage)

    dot_mat = ctx.static_emissive_mat("grid_dot", strength=ctx.theme.dot_strength)
    bm = bmesh.new()
    for gx in range(-10, 44):
        for gy in range(-8, 9):
            mat_t = Matrix.Translation((gx * 0.9, gy * 0.9, -0.32))
            bmesh.ops.create_circle(bm, cap_ends=True, radius=0.022, segments=8, matrix=mat_t)
    dmesh = bpy.data.meshes.new("DotGrid_Mesh")
    bm.to_mesh(dmesh)
    bm.free()
    dot_grid = bpy.data.objects.new("DotGrid", dmesh)
    dot_grid.data.materials.append(dot_mat)
    link_obj(dot_grid, col_stage)


def build_camera_and_hud(ctx: SceneContext) -> None:
    col_cam = ctx.collection("00_Camera_HUD")

    cam_rig = make_empty("CameraRig", col_cam)
    cam_rig.empty_display_type = "PLAIN_AXES"

    cam_data = bpy.data.cameras.new("MainCamera")
    cam_data.lens = 80.0
    cam_data.sensor_width = 36.0
    cam_data.clip_start = 0.1
    cam_data.clip_end = 200.0
    cam_obj = bpy.data.objects.new("MainCamera", cam_data)
    cam_offset = Vector((0.0, -4.6, 25.4))
    cam_obj.location = cam_offset
    look_dir = (Vector((0.0, 0.0, 0.0)) - cam_offset).normalized()
    cam_obj.rotation_euler = look_dir.to_track_quat("-Z", "Y").to_euler()
    link_obj(cam_obj, col_cam, parent=cam_rig)
    ctx.scene.camera = cam_obj

    for frame, (tx, ty), zoom_factor in CAMERA_KEYFRAMES:
        cam_rig.location = (tx, ty, 0.0)
        cam_rig.keyframe_insert("location", frame=frame)
        cam_obj.location = cam_offset * zoom_factor
        cam_obj.keyframe_insert("location", frame=frame)

    hud_root = make_empty("HUD_Root", col_cam, location=(0.0, 0.0, -2.0), parent=cam_obj)
    hud_root.scale = (0.2, 0.2, 0.2)

    hud_w = 4.50
    hud_h = 2.53125
    rail_y = hud_h * 0.415
    cap_y = -hud_h * 0.392

    brand_icon_mat = ctx.static_emissive_mat("accent", strength=1.5)
    brand_txt_mat = ctx.static_emissive_mat("fg", strength=1.2)
    create_ring("HUD_BrandRing", 0.062, 0.011, col_cam, brand_icon_mat, (-hud_w * 0.448, rail_y, 0.0), parent=hud_root)
    create_diamond(ctx, "HUD_BrandCore", 0.030, col_cam, brand_icon_mat, (-hud_w * 0.448, rail_y, 0.005), parent=hud_root)
    create_text(
        ctx,
        "HUD_BrandText",
        "AAMF",
        0.135,
        "bold",
        col_cam,
        brand_txt_mat,
        (-hud_w * 0.418, rail_y, 0.0),
        align_x="LEFT",
        align_y="CENTER",
        parent=hud_root,
    )

    rail_x0 = -1.04
    rail_dx = 0.69
    rail_x1 = rail_x0 + rail_dx * 4
    create_bezier_edge(
        "HUD_RailLine",
        Vector((rail_x0, rail_y, -0.026)),
        Vector((rail_x0 + 0.5, rail_y, -0.026)),
        Vector((rail_x1 - 0.5, rail_y, -0.026)),
        Vector((rail_x1, rail_y, -0.026)),
        0.006,
        col_cam,
        ctx.static_emissive_mat("card_border", strength=0.9),
        parent=hud_root,
    )

    rail_prog = create_bezier_edge(
        "HUD_RailProg",
        Vector((rail_x0, rail_y, -0.018)),
        Vector((rail_x0 + 0.5, rail_y, -0.018)),
        Vector((rail_x1 - 0.5, rail_y, -0.018)),
        Vector((rail_x1, rail_y, -0.018)),
        0.0075,
        col_cam,
        ctx.static_emissive_mat("done", strength=1.4),
        parent=hud_root,
    )
    rail_prog.data.bevel_factor_end = 0.0
    rail_prog.data.keyframe_insert("bevel_factor_end", frame=TIMELINE.intro)
    for idx, stage in enumerate(STAGES):
        rail_prog.data.bevel_factor_end = idx / 4.0
        rail_prog.data.keyframe_insert("bevel_factor_end", frame=stage.start)
    rail_prog.data.bevel_factor_end = 1.0
    rail_prog.data.keyframe_insert("bevel_factor_end", frame=1060)

    for idx, stage in enumerate(STAGES):
        px = rail_x0 + idx * rail_dx
        pill = create_status_pill(
            ctx,
            f"HUD_Pill_{idx}",
            f"{stage.number} {stage.short_label}",
            HUD_PILL_STYLE,
            col_cam,
            (px, rail_y, 0.0),
            parent=hud_root,
        )

        f0, f1, color_key = stage.start, stage.end, stage.color_key
        key_color_track(ctx, pill.rim_mat, ((max(1, f0 - 6), "card_border", 0.9), (f0 + 6, color_key, 1.7)))
        key_color_track(ctx, pill.dot_mat, ((max(1, f0 - 6), "card_border", 1.0), (f0 + 6, color_key, 2.0)))
        key_color_track(ctx, pill.txt_mat, ((max(1, f0 - 6), "muted", 1.0), (f0 + 6, "fg", 1.25)))

        if idx == 4:
            key_color_track(
                ctx,
                (pill.rim_mat, pill.dot_mat),
                (
                    (943, "running", 1.8),
                    (949, "failed", 2.3),
                    (963, "failed", 2.2),
                    (971, "repair", 2.2),
                    (1043, "repair", 2.0),
                    (1053, "done", 1.8),
                ),
            )
            key_color_track(ctx, pill.txt_mat, ((1053, "fg", 1.15),))
        else:
            key_color_track(ctx, pill.rim_mat, ((f1 - 4, color_key, 1.7), (f1 + 8, "done", 1.15)))
            key_color_track(ctx, pill.dot_mat, ((f1 - 4, color_key, 2.0), (f1 + 8, "done", 1.6)))
            key_color_track(ctx, pill.txt_mat, ((f1 + 8, "fg", 1.05),))

        c_out = f1 if idx < 4 else 1063
        bar_track = (
            (
                (943, "running", 1.8),
                (949, "failed", 2.2),
                (969, "repair", 2.2),
                (1051, "done", 2.0),
            )
            if idx == 4
            else ()
        )
        if idx == 3:
            alpha_keys = (
                (f0 - 2, 0.0),
                (f0 + 10, 1.0),
                (616, 1.0),
                (626, 0.0),
                (826, 0.0),
                (836, 1.0),
                (c_out - 8, 1.0),
                (c_out + 2, 0.0),
            )
        else:
            alpha_keys = (
                (max(1, f0 - 2), 0.0),
                (f0 + 10, 1.0),
                (c_out - 8, 1.0),
                (c_out + 2, 0.0),
            )
        add_hud_caption(
            ctx,
            hud_root,
            col_cam,
            f"HUD_Stage_{idx}",
            stage.title,
            stage.subtitle,
            color_key,
            alpha_keys,
            (max(1, f0 - 2), c_out + 3),
            hud_w=hud_w,
            cap_y=cap_y,
            bar_color_track=bar_track,
        )

    add_hud_caption(
        ctx,
        hud_root,
        col_cam,
        "HUD_Zoom",
        "Unit Subtasks & Review Loop",
        "Translate C -> Rust tasks, review & repair, then build & test",
        "running",
        ((624, 0.0), (636, 1.0), (818, 1.0), (828, 0.0)),
        (624, 830),
        hud_w=hud_w,
        cap_y=cap_y,
        bar_strength=1.7,
        bar_color_track=(
            (698, "running", 1.7),
            (706, "failed", 2.1),
            (720, "repair", 2.1),
            (776, "done", 1.9),
        ),
    )

    add_hud_caption(
        ctx,
        hud_root,
        col_cam,
        "HUD_Intro",
        "Autonomous Agent Migration Framework",
        "Graph-driven language migration at scale",
        "accent",
        ((1, 0.0), (12, 1.0), (36, 1.0), (45, 0.0)),
        (1, 47),
        hud_w=hud_w,
        cap_y=cap_y,
        title_size=0.132,
    )

    add_hud_caption(
        ctx,
        hud_root,
        col_cam,
        "HUD_Outro",
        "Migration Verified",
        "Target codebase built & parity-checked by AAMF",
        "done",
        ((1059, 0.0), (1071, 1.0)),
        (1059, None),
        hud_w=hud_w,
        cap_y=cap_y,
        title_color="done",
        sub_color="fg",
        title_strength=1.35,
        bar_strength=1.8,
    )
