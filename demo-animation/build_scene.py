import argparse
import math
import os
import sys
import bpy
import bmesh
from mathutils import Vector, Euler, Matrix

FPS = 30
FRAME_START = 1
FRAME_END = 900
RES_X = 1920
RES_Y = 1080
SAMPLES = 24

FONT_BOLD_PATH = "/System/Library/Fonts/Avenir Next.ttc"
FONT_REG_PATH = "/System/Library/Fonts/SFNS.ttf"
FONT_MONO_PATH = "/System/Library/Fonts/Menlo.ttc"

THEMES = {
    "dark": {
        "palette": {
            "bg": "#0B1018",
            "grid_dot": "#223045",
            "card_bg": "#151E2C",
            "card_dark": "#101722",
            "card_border": "#2C3B52",
            "band_tint": "#2C3B52",
            "zone_bg": "#9E86FF",
            "tgt_bg": "#38D399",
            "fg": "#F0F5FA",
            "muted": "#8A9BB5",
            "source": "#4CC9C0",
            "source_dim": "#2B6A6E",
            "accent": "#9E86FF",
            "running": "#4DA3FF",
            "done": "#38D399",
            "failed": "#FF6464",
            "repair": "#F5AE3B",
            "edge_idle": "#384A63",
        },
        "is_light": False,
        "floor_base": "#0B1018",
        "floor_emit": 0.0,
        "card_emit": 0.0,
        "dot_strength": 0.75,
        "zone_bg_alpha": 0.10,
        "tgt_bg_alpha": 0.08,
        "band_alpha": 0.14,
        "scan_alpha": 0.22,
        "lights": [
            ("KeyLight", (13.0, -4.0, 21.0), (10, -4, 0), 1100, 46, 22, "#DCE8FF"),
            ("RimLightViolet", (13.0, 9.0, 14.0), (-26, 0, 0), 580, 46, 12, "#9E86FF"),
            ("FillLightCool", (24.0, -7.0, 15.0), (20, 6, 0), 520, 28, 14, "#4CC9C0"),
        ],
    },
    "light": {
        "palette": {
            "bg": "#EFF3F9",
            "grid_dot": "#BCC8DA",
            "card_bg": "#FFFFFF",
            "card_dark": "#E6ECF5",
            "card_border": "#B8C5D8",
            "band_tint": "#E1E8F3",
            "zone_bg": "#E7E1FC",
            "tgt_bg": "#DEF7EC",
            "fg": "#0F172A",
            "muted": "#475569",
            "source": "#0B857F",
            "source_dim": "#5E9B97",
            "accent": "#5B3CE6",
            "running": "#1D66D8",
            "done": "#0F8A5F",
            "failed": "#D63333",
            "repair": "#C97604",
            "edge_idle": "#A9B8CD",
        },
        "is_light": True,
        "floor_base": "#EFF3F9",
        "floor_emit": 1.0,
        "card_emit": 0.96,
        "dot_strength": 1.0,
        "zone_bg_alpha": 0.65,
        "tgt_bg_alpha": 0.62,
        "band_alpha": 0.85,
        "scan_alpha": 0.24,
        "lights": [
            ("KeyLight", (13.0, -3.5, 22.0), (9, -4, 0), 380, 46, 22, "#FFFFFF"),
            ("RimLightViolet", (13.0, 9.0, 16.0), (-22, 0, 0), 120, 46, 14, "#EDE9FE"),
            ("FillLightCool", (24.0, -7.0, 16.0), (18, 6, 0), 140, 28, 14, "#F0F7FF"),
        ],
    },
}

ACTIVE_THEME = THEMES["dark"]
PALETTE = ACTIVE_THEME["palette"]


def resolve_emit_strength(strength):
    if not ACTIVE_THEME["is_light"]:
        return strength
    if strength >= 3.0:
        return 1.06
    return 1.0


def parse_cli_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(description="Build AAMF Blender demo animation scene")
    parser.add_argument("--theme", choices=sorted(THEMES.keys()), default="dark")
    parser.add_argument("--out", default=None)
    return parser.parse_args(argv)

STAGES = [
    ("01", "INDEX", "Index Source Code", "Extract symbols & call dependencies", 45, 195, "source"),
    ("02", "PROJECT", "Project Target Design", "Map source graph to target architecture", 195, 355, "accent"),
    ("03", "UNIT DAG", "Construct Unit DAG", "Order target units by dependency layers", 355, 485, "accent"),
    ("04", "REWRITE", "Iterative DAG Rewrite", "Parallel agents port units across layers", 485, 690, "running"),
    ("05", "ORACLE", "Oracle & Repair Loop", "Test & repair target codebase until parity passes", 690, 865, "running"),
]

MARKERS = [
    (1, "00_Intro"),
    (45, "01_Index"),
    (195, "02_Project"),
    (355, "03_UnitDAG"),
    (485, "04_Rewrite"),
    (690, "05_OraclePass1"),
    (758, "05b_RepairLoop"),
    (835, "05c_Verified"),
]


def srgb_to_linear(c):
    if c <= 0.04045:
        return c / 12.92
    return ((c + 0.055) / 1.055) ** 2.4


def hex_rgba(hex_code, alpha=1.0):
    h = hex_code.lstrip("#")
    r = srgb_to_linear(int(h[0:2], 16) / 255.0)
    g = srgb_to_linear(int(h[2:4], 16) / 255.0)
    b = srgb_to_linear(int(h[4:6], 16) / 255.0)
    return (r, g, b, alpha)


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def get_or_create_collection(name, parent=None):
    if name in bpy.data.collections:
        return bpy.data.collections[name]
    col = bpy.data.collections.new(name)
    if parent is None:
        bpy.context.scene.collection.children.link(col)
    else:
        parent.children.link(col)
    return col


def link_obj(obj, col):
    for c in list(obj.users_collection):
        c.objects.unlink(obj)
    col.objects.link(obj)
    return obj


def load_font(path):
    if os.path.exists(path):
        try:
            return bpy.data.fonts.load(path, check_existing=True)
        except Exception:
            pass
    return bpy.data.fonts.get("Bfont")


def iter_fcurves(action):
    if not action:
        return []
    curves = []
    if hasattr(action, "layers"):
        for layer in action.layers:
            for strip in layer.strips:
                if hasattr(strip, "channelbags"):
                    for cb in strip.channelbags:
                        curves.extend(cb.fcurves)
    elif hasattr(action, "fcurves"):
        curves.extend(action.fcurves)
    return curves


def smooth_all_keyframes(interp="BEZIER"):
    for action in bpy.data.actions:
        for fc in iter_fcurves(action):
            for kp in fc.keyframe_points:
                if kp.interpolation != "CONSTANT":
                    kp.interpolation = interp
                    kp.handle_left_type = "AUTO_CLAMPED"
                    kp.handle_right_type = "AUTO_CLAMPED"


def set_linear_fcurves(id_block):
    ad = getattr(id_block, "animation_data", None)
    if not ad or not ad.action:
        return
    for fc in iter_fcurves(ad.action):
        for kp in fc.keyframe_points:
            kp.interpolation = "LINEAR"


def make_emissive_mat(name, hex_code, strength=1.0, alpha=1.0, blended=False):
    mat = bpy.data.materials.new(name)
    if blended or alpha < 0.999:
        mat.surface_render_method = "BLENDED"
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    mix = nt.nodes.new("ShaderNodeMixShader")
    mix.name = "AlphaMix"
    mix.inputs["Fac"].default_value = alpha
    trans = nt.nodes.new("ShaderNodeBsdfTransparent")
    emit = nt.nodes.new("ShaderNodeEmission")
    emit.name = "Emit"
    emit.inputs["Color"].default_value = hex_rgba(hex_code, 1.0)
    emit.inputs["Strength"].default_value = resolve_emit_strength(strength)
    nt.links.new(trans.outputs["BSDF"], mix.inputs[1])
    nt.links.new(emit.outputs["Emission"], mix.inputs[2])
    nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])
    return mat


def make_card_mat(name, hex_code, roughness=0.70, metallic=0.05, emit_hex=None, emit_strength=0.0, alpha=1.0, is_floor=False):
    mat = bpy.data.materials.new(name)
    if alpha < 0.999:
        mat.surface_render_method = "BLENDED"
    is_light = ACTIVE_THEME["is_light"]
    eff_emit = emit_strength
    eff_rough = roughness
    eff_metal = metallic
    eff_spec = 0.18
    eff_base = hex_code
    if is_light and emit_strength == 0.0:
        eff_emit = ACTIVE_THEME["floor_emit"] if is_floor else ACTIVE_THEME["card_emit"]
        eff_base = ACTIVE_THEME["floor_base"] if is_floor else hex_code
        eff_rough = 0.96 if is_floor else 0.86
        eff_metal = 0.0
        eff_spec = 0.0 if is_floor else 0.08
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    mix = nt.nodes.new("ShaderNodeMixShader")
    mix.name = "AlphaMix"
    mix.inputs["Fac"].default_value = alpha
    trans = nt.nodes.new("ShaderNodeBsdfTransparent")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.name = "BSDF"
    bsdf.inputs["Base Color"].default_value = hex_rgba(eff_base, 1.0)
    bsdf.inputs["Roughness"].default_value = eff_rough
    bsdf.inputs["Metallic"].default_value = eff_metal
    bsdf.inputs["Specular IOR Level"].default_value = eff_spec
    bsdf.inputs["Emission Color"].default_value = hex_rgba(emit_hex or hex_code, 1.0)
    bsdf.inputs["Emission Strength"].default_value = eff_emit
    nt.links.new(trans.outputs["BSDF"], mix.inputs[1])
    nt.links.new(bsdf.outputs["BSDF"], mix.inputs[2])
    nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])
    return mat


def key_mat_alpha(mat, frame, alpha):
    if alpha < 0.999:
        mat.surface_render_method = "BLENDED"
    mix = mat.node_tree.nodes["AlphaMix"]
    mix.inputs["Fac"].default_value = alpha
    mix.inputs["Fac"].keyframe_insert("default_value", frame=frame)


def key_emit_color(mat, frame, hex_code, strength=None):
    node = mat.node_tree.nodes.get("Emit")
    if node:
        node.inputs["Color"].default_value = hex_rgba(hex_code, 1.0)
        node.inputs["Color"].keyframe_insert("default_value", frame=frame)
        if strength is not None:
            node.inputs["Strength"].default_value = resolve_emit_strength(strength)
            node.inputs["Strength"].keyframe_insert("default_value", frame=frame)
    else:
        bsdf = mat.node_tree.nodes["BSDF"]
        bsdf.inputs["Emission Color"].default_value = hex_rgba(hex_code, 1.0)
        bsdf.inputs["Emission Color"].keyframe_insert("default_value", frame=frame)
        if strength is not None:
            bsdf.inputs["Emission Strength"].default_value = resolve_emit_strength(strength)
            bsdf.inputs["Emission Strength"].keyframe_insert("default_value", frame=frame)


def key_visibility(obj, f_on, f_off=None):
    obj.hide_render = True
    obj.hide_viewport = True
    obj.keyframe_insert("hide_render", frame=max(1, f_on - 1))
    obj.keyframe_insert("hide_viewport", frame=max(1, f_on - 1))
    obj.hide_render = False
    obj.hide_viewport = False
    obj.keyframe_insert("hide_render", frame=f_on)
    obj.keyframe_insert("hide_viewport", frame=f_on)
    if f_off is not None:
        obj.hide_render = True
        obj.hide_viewport = True
        obj.keyframe_insert("hide_render", frame=f_off)
        obj.keyframe_insert("hide_viewport", frame=f_off)


def key_pop_scale(obj, f_start, f_end, target=(1.0, 1.0, 1.0), overshoot=1.08):
    mid = int(f_start + (f_end - f_start) * 0.72)
    obj.scale = (0.001, 0.001, 0.001)
    obj.keyframe_insert("scale", frame=f_start)
    obj.scale = (target[0] * overshoot, target[1] * overshoot, target[2] * overshoot)
    obj.keyframe_insert("scale", frame=mid)
    obj.scale = target
    obj.keyframe_insert("scale", frame=f_end)


def rounded_rect_points(w, h, r, segs=8):
    r = min(r, w * 0.48, h * 0.48)
    hw, hh = w * 0.5, h * 0.5
    corners = [
        (hw - r, hh - r, 0.0, math.pi * 0.5),
        (-hw + r, hh - r, math.pi * 0.5, math.pi),
        (-hw + r, -hh + r, math.pi, math.pi * 1.5),
        (hw - r, -hh + r, math.pi * 1.5, math.pi * 2.0),
    ]
    pts = []
    for cx, cy, a0, a1 in corners:
        for i in range(segs + 1):
            a = a0 + (a1 - a0) * (i / segs)
            pts.append((cx + math.cos(a) * r, cy + math.sin(a) * r))
    return pts


def create_rounded_slab(name, w, h, r, depth, col, mat, location=(0, 0, 0), bevel_w=0.014):
    pts = rounded_rect_points(w, h, r, segs=6)
    bm = bmesh.new()
    verts = [bm.verts.new((x, y, -depth * 0.5)) for x, y in pts]
    face = bm.faces.new(verts)
    ret = bmesh.ops.extrude_face_region(bm, geom=[face])
    ext_verts = [g for g in ret["geom"] if isinstance(g, bmesh.types.BMVert)]
    bmesh.ops.translate(bm, verts=ext_verts, vec=(0, 0, depth))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    if bevel_w > 0:
        bmesh.ops.bevel(
            bm,
            geom=list(bm.edges),
            offset=min(bevel_w, depth * 0.35),
            segments=2,
            affect="EDGES",
            clamp_overlap=True,
        )
    mesh = bpy.data.meshes.new(name + "_Mesh")
    bm.to_mesh(mesh)
    bm.free()
    for p in mesh.polygons:
        p.use_smooth = True
    obj = bpy.data.objects.new(name, mesh)
    obj.location = location
    obj.data.materials.append(mat)
    return link_obj(obj, col)


def create_rounded_frame(name, w, h, r, tube_r, col, mat, location=(0, 0, 0)):
    pts = rounded_rect_points(w, h, r, segs=6)
    cd = bpy.data.curves.new(name + "_Curve", "CURVE")
    cd.dimensions = "3D"
    cd.bevel_depth = tube_r
    cd.bevel_resolution = 3
    sp = cd.splines.new("POLY")
    sp.points.add(len(pts) - 1)
    for i, (x, y) in enumerate(pts):
        sp.points[i].co = (x, y, 0.0, 1.0)
    sp.use_cyclic_u = True
    obj = bpy.data.objects.new(name, cd)
    obj.location = location
    obj.data.materials.append(mat)
    return link_obj(obj, col)


def create_disc(name, radius, depth, col, mat, location=(0, 0, 0), segs=36):
    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segs,
        radius1=radius,
        radius2=radius,
        depth=depth,
    )
    bmesh.ops.bevel(bm, geom=list(bm.edges), offset=min(0.012, depth * 0.35), segments=2, affect="EDGES", clamp_overlap=True)
    mesh = bpy.data.meshes.new(name + "_Mesh")
    bm.to_mesh(mesh)
    bm.free()
    for p in mesh.polygons:
        p.use_smooth = True
    obj = bpy.data.objects.new(name, mesh)
    obj.location = location
    obj.data.materials.append(mat)
    return link_obj(obj, col)


def create_ring(name, radius, tube_r, col, mat, location=(0, 0, 0), segs=48, arc_frac=1.0):
    cd = bpy.data.curves.new(name + "_Curve", "CURVE")
    cd.dimensions = "3D"
    cd.bevel_depth = tube_r
    cd.bevel_resolution = 3
    sp = cd.splines.new("POLY")
    count = max(8, int(segs * arc_frac))
    sp.points.add(count - 1)
    for i in range(count):
        t = i / (count if arc_frac >= 0.999 else count - 1)
        a = math.pi * 0.5 - t * math.pi * 2.0 * arc_frac
        sp.points[i].co = (math.cos(a) * radius, math.sin(a) * radius, 0.0, 1.0)
    sp.use_cyclic_u = arc_frac >= 0.999
    obj = bpy.data.objects.new(name, cd)
    obj.location = location
    obj.data.materials.append(mat)
    return link_obj(obj, col)


def create_text(name, body, size, font, col, mat, location=(0, 0, 0), align_x="CENTER", align_y="CENTER", extrude=0.0):
    td = bpy.data.curves.new(name + "_Txt", "FONT")
    td.body = body
    td.size = size
    td.align_x = align_x
    td.align_y = align_y
    td.extrude = extrude
    if font:
        td.font = font
        if ACTIVE_THEME["is_light"] and "Menlo" in font.name:
            td.offset = 0.0022
    obj = bpy.data.objects.new(name, td)
    obj.location = location
    obj.data.materials.append(mat)
    return link_obj(obj, col)


def eval_cubic(p0, p1, p2, p3, t):
    u = 1.0 - t
    return (
        p0 * (u ** 3)
        + p1 * (3.0 * (u ** 2) * t)
        + p2 * (3.0 * u * (t ** 2))
        + p3 * (t ** 3)
    )


def eval_cubic_tangent(p0, p1, p2, p3, t):
    u = 1.0 - t
    v = (
        (p1 - p0) * (3.0 * u * u)
        + (p2 - p1) * (6.0 * u * t)
        + (p3 - p2) * (3.0 * t * t)
    )
    if v.length < 1e-6:
        return Vector((1, 0, 0))
    return v.normalized()


def create_bezier_edge(name, p0, p1, p2, p3, radius, col, mat, res=24):
    cd = bpy.data.curves.new(name + "_Curve", "CURVE")
    cd.dimensions = "3D"
    cd.bevel_depth = radius
    cd.bevel_resolution = 3
    cd.resolution_u = res
    sp = cd.splines.new("BEZIER")
    sp.bezier_points.add(1)
    bp0, bp1 = sp.bezier_points[0], sp.bezier_points[1]
    bp0.co = p0
    bp0.handle_right = p1
    bp0.handle_left = p0 - (p1 - p0)
    bp1.co = p3
    bp1.handle_left = p2
    bp1.handle_right = p3 + (p3 - p2)
    obj = bpy.data.objects.new(name, cd)
    obj.data.materials.append(mat)
    return link_obj(obj, col)


def create_arrowhead(name, tip_pos, direction, size, col, mat):
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=16, radius1=size * 0.55, radius2=0.0, depth=size * 1.45)
    mesh = bpy.data.meshes.new(name + "_Mesh")
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    d = direction.normalized()
    rot_q = Vector((0, 0, 1)).rotation_difference(d)
    obj.rotation_mode = "QUATERNION"
    obj.rotation_quaternion = rot_q
    obj.location = tip_pos - d * (size * 0.65)
    obj.data.materials.append(mat)
    return link_obj(obj, col)


def create_checkmark(name, scale_s, col, mat, location=(0, 0, 0)):
    cd = bpy.data.curves.new(name + "_Curve", "CURVE")
    cd.dimensions = "3D"
    cd.bevel_depth = 0.022 * scale_s
    cd.bevel_resolution = 3
    sp = cd.splines.new("POLY")
    pts = [
        (-0.11 * scale_s, 0.005 * scale_s, 0.0),
        (-0.03 * scale_s, -0.08 * scale_s, 0.0),
        (0.12 * scale_s, 0.095 * scale_s, 0.0),
    ]
    sp.points.add(len(pts) - 1)
    for i, p in enumerate(pts):
        sp.points[i].co = (p[0], p[1], p[2], 1.0)
    obj = bpy.data.objects.new(name, cd)
    obj.location = location
    obj.data.materials.append(mat)
    return link_obj(obj, col)


def create_cross_mark(name, scale_s, col, mat, location=(0, 0, 0)):
    cd = bpy.data.curves.new(name + "_Curve", "CURVE")
    cd.dimensions = "3D"
    cd.bevel_depth = 0.02 * scale_s
    cd.bevel_resolution = 3
    s = 0.08 * scale_s
    for a, b in [((-s, -s, 0), (s, s, 0)), ((-s, s, 0), (s, -s, 0))]:
        sp = cd.splines.new("POLY")
        sp.points.add(1)
        sp.points[0].co = (*a, 1.0)
        sp.points[1].co = (*b, 1.0)
    obj = bpy.data.objects.new(name, cd)
    obj.location = location
    obj.data.materials.append(mat)
    return link_obj(obj, col)


def create_diamond(name, radius, col, mat, location=(0, 0, 0)):
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=1, radius=radius)
    for v in bm.verts:
        v.co.z *= 0.65
    mesh = bpy.data.meshes.new(name + "_Mesh")
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    obj.location = location
    obj.data.materials.append(mat)
    return link_obj(obj, col)


def create_shield(name, scale_s, col, mat, location=(0, 0, 0)):
    cd = bpy.data.curves.new(name + "_Curve", "CURVE")
    cd.dimensions = "3D"
    cd.bevel_depth = 0.024 * scale_s
    cd.bevel_resolution = 3
    pts = [
        (0.0, 0.34),
        (0.28, 0.23),
        (0.26, -0.04),
        (0.16, -0.22),
        (0.0, -0.34),
        (-0.16, -0.22),
        (-0.26, -0.04),
        (-0.28, 0.23),
    ]
    sp = cd.splines.new("POLY")
    sp.points.add(len(pts) - 1)
    for i, (x, y) in enumerate(pts):
        sp.points[i].co = (x * scale_s, y * scale_s, 0.0, 1.0)
    sp.use_cyclic_u = True
    obj = bpy.data.objects.new(name, cd)
    obj.location = location
    obj.data.materials.append(mat)
    return link_obj(obj, col)


def animate_pulse_along_cubic(name, p0, p1, p2, p3, f_start, f_end, radius, hex_code, col, strength=3.4):
    mat = make_emissive_mat(name + "_Mat", hex_code, strength=strength, alpha=0.0)
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=16, v_segments=12, radius=radius)
    mesh = bpy.data.meshes.new(name + "_Mesh")
    bm.to_mesh(mesh)
    bm.free()
    for p in mesh.polygons:
        p.use_smooth = True
    obj = bpy.data.objects.new(name, mesh)
    obj.data.materials.append(mat)
    link_obj(obj, col)

    steps = max(8, int((f_end - f_start) / 2))
    for i in range(steps + 1):
        t = i / steps
        eased = t * t * (3.0 - 2.0 * t)
        frame = int(round(f_start + (f_end - f_start) * t))
        obj.location = eval_cubic(p0, p1, p2, p3, eased)
        obj.keyframe_insert("location", frame=frame)
    key_mat_alpha(mat, max(1, f_start - 1), 0.0)
    key_mat_alpha(mat, f_start + 2, 1.0)
    key_mat_alpha(mat, max(f_start + 3, f_end - 3), 1.0)
    key_mat_alpha(mat, f_end + 1, 0.0)
    key_visibility(obj, max(1, f_start - 1), f_end + 2)
    return obj


def build_scene(theme_name="dark", out_blend=None):
    global ACTIVE_THEME, PALETTE
    ACTIVE_THEME = THEMES[theme_name]
    PALETTE = ACTIVE_THEME["palette"]
    clear_scene()
    scene = bpy.context.scene
    scene.frame_start = FRAME_START
    scene.frame_end = FRAME_END
    scene.render.fps = FPS
    scene.render.engine = "BLENDER_EEVEE"
    scene.eevee.taa_render_samples = SAMPLES
    scene.render.resolution_x = RES_X
    scene.render.resolution_y = RES_Y
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.view_settings.view_transform = "Standard"
    scene.view_settings.look = "None"
    scene.view_settings.exposure = 0.0

    world = bpy.data.worlds.new("AAMF_World")
    scene.world = world
    bg_node = world.node_tree.nodes.get("Background")
    if bg_node:
        bg_node.inputs["Color"].default_value = hex_rgba(PALETTE["bg"], 1.0)
        bg_node.inputs["Strength"].default_value = 1.0

    for frame, mname in MARKERS:
        scene.timeline_markers.new(mname, frame=frame)

    font_bold = load_font(FONT_BOLD_PATH)
    font_reg = load_font(FONT_REG_PATH)
    font_mono = load_font(FONT_MONO_PATH)

    col_cam = get_or_create_collection("00_Camera_HUD")
    col_stage = get_or_create_collection("01_Stage_Canvas")
    col_s1 = get_or_create_collection("02_Stage1_Index")
    col_s2 = get_or_create_collection("03_Stage2_Projection")
    col_dag = get_or_create_collection("04_Stage3_4_DAG")
    col_agents = get_or_create_collection("05_Stage4_Agents")
    col_oracle = get_or_create_collection("06_Stage5_Oracle_Repair")
    col_lights = get_or_create_collection("07_Lighting")

    # Lighting
    def add_area_light(name, loc, rot_deg, energy, size_x, size_y, hex_code):
        ld = bpy.data.lights.new(name + "_Light", "AREA")
        ld.shape = "RECTANGLE"
        ld.size = size_x
        ld.size_y = size_y
        ld.energy = energy
        ld.color = hex_rgba(hex_code)[:3]
        obj = bpy.data.objects.new(name, ld)
        obj.location = loc
        obj.rotation_euler = Euler(tuple(math.radians(a) for a in rot_deg), "XYZ")
        return link_obj(obj, col_lights)

    for lname, lloc, lrot, lenergy, lsx, lsy, lhex in ACTIVE_THEME["lights"]:
        add_area_light(lname, lloc, lrot, lenergy, lsx, lsy, lhex)

    # Floor Backdrop + Precision Dot Grid
    if ACTIVE_THEME["is_light"]:
        floor_mat = make_emissive_mat("FloorMat", PALETTE["bg"], strength=1.0)
    else:
        floor_mat = make_card_mat("FloorMat", PALETTE["bg"], roughness=0.88, metallic=0.05, is_floor=True)
    bm = bmesh.new()
    bmesh.ops.create_grid(bm, x_segments=1, y_segments=1, size=56.0)
    fmesh = bpy.data.meshes.new("BackdropFloor_Mesh")
    bm.to_mesh(fmesh)
    bm.free()
    floor = bpy.data.objects.new("BackdropFloor", fmesh)
    floor.location = (14.0, 0.0, -0.35)
    floor.data.materials.append(floor_mat)
    link_obj(floor, col_stage)

    dot_mat = make_emissive_mat("GridDotMat", PALETTE["grid_dot"], strength=ACTIVE_THEME["dot_strength"])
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

    # Camera Rig (Clean telephoto 80mm, slight 11-deg architectural tilt)
    cam_rig = bpy.data.objects.new("CameraRig", None)
    cam_rig.empty_display_type = "PLAIN_AXES"
    link_obj(cam_rig, col_cam)

    cam_data = bpy.data.cameras.new("MainCamera")
    cam_data.lens = 80.0
    cam_data.sensor_width = 36.0
    cam_data.clip_start = 0.1
    cam_data.clip_end = 200.0
    cam_obj = bpy.data.objects.new("MainCamera", cam_data)
    cam_obj.parent = cam_rig
    cam_offset = Vector((0.0, -4.6, 25.4))
    cam_obj.location = cam_offset
    look_dir = (Vector((0, 0, 0)) - cam_offset).normalized()
    cam_obj.rotation_euler = look_dir.to_track_quat("-Z", "Y").to_euler()
    link_obj(cam_obj, col_cam)
    scene.camera = cam_obj

    # Camera choreography along X + subtle zoom Z
    cam_keyframes = [
        (1,   (-1.9, -0.1, 0.2)),
        (45,  (-1.5, -0.1, 0.0)),
        (95,  (0.3,  -0.1, -0.1)),
        (185, (1.0,  -0.1, 0.2)),
        (240, (6.35, -0.1, 2.9)),
        (345, (6.50, -0.1, 2.8)),
        (410, (14.55, -0.1, 0.2)),
        (485, (14.55, -0.1, -0.4)),
        (560, (14.45, -0.1, -0.6)),
        (640, (15.05, -0.1, -0.6)),
        (690, (15.40, -0.1, 0.2)),
        (732, (23.35, -0.05, 0.9)),
        (775, (23.45, -0.10, 0.9)),
        (830, (23.45, -0.05, 0.9)),
        (868, (23.15, -0.05, 1.5)),
        (900, (23.00, -0.05, 1.7)),
    ]
    for f, loc in cam_keyframes:
        cam_rig.location = loc
        cam_rig.keyframe_insert("location", frame=f)

    # HUD Parented to Camera (exact frustum plane at local z = -10.0)
    # At z = -10, lens=80, sensor_w=36 -> visible W = 4.50, H = 2.53125
    hud_root = bpy.data.objects.new("HUD_Root", None)
    hud_root.parent = cam_obj
    hud_root.location = (0.0, 0.0, -10.0)
    link_obj(hud_root, col_cam)

    hud_w = 4.50
    hud_h = 2.53125

    # Brand mark (top-left)
    brand_mat_icon = make_emissive_mat("BrandIconMat", PALETTE["accent"], strength=1.5)
    brand_mat_txt = make_emissive_mat("BrandTxtMat", PALETTE["fg"], strength=1.2)
    brand_mark = create_ring("HUD_BrandRing", 0.045, 0.008, col_cam, brand_mat_icon, (-hud_w * 0.445, hud_h * 0.425, 0.0))
    brand_mark.parent = hud_root
    brand_core = create_diamond("HUD_BrandCore", 0.022, col_cam, brand_mat_icon, (-hud_w * 0.445, hud_h * 0.425, 0.005))
    brand_core.parent = hud_root
    brand_txt = create_text("HUD_BrandText", "AAMF", 0.095, font_bold, col_cam, brand_mat_txt, (-hud_w * 0.422, hud_h * 0.425, 0.0), align_x="LEFT", align_y="CENTER")
    brand_txt.parent = hud_root

    # Top Stage Progress Rail (5 clean minimalist pills)
    rail_y = hud_h * 0.425
    rail_x0 = -0.92
    rail_dx = 0.66
    rail_line_mat = make_emissive_mat("HUD_RailLine", PALETTE["card_border"], strength=0.9)
    rail_line = create_bezier_edge(
        "HUD_RailLine",
        Vector((rail_x0, rail_y, -0.01)),
        Vector((rail_x0 + 0.5, rail_y, -0.01)),
        Vector((rail_x0 + rail_dx * 4 - 0.5, rail_y, -0.01)),
        Vector((rail_x0 + rail_dx * 4, rail_y, -0.01)),
        0.004,
        col_cam,
        rail_line_mat,
    )
    rail_line.parent = hud_root

    rail_prog_mat = make_emissive_mat("HUD_RailProg", PALETTE["done"], strength=1.4)
    rail_prog = create_bezier_edge(
        "HUD_RailProg",
        Vector((rail_x0, rail_y, -0.005)),
        Vector((rail_x0 + 0.5, rail_y, -0.005)),
        Vector((rail_x0 + rail_dx * 4 - 0.5, rail_y, -0.005)),
        Vector((rail_x0 + rail_dx * 4, rail_y, -0.005)),
        0.0055,
        col_cam,
        rail_prog_mat,
    )
    rail_prog.parent = hud_root
    rail_prog.data.bevel_factor_end = 0.0
    rail_prog.data.keyframe_insert("bevel_factor_end", frame=1)
    for idx, (_, _, _, _, f0, f1, _) in enumerate(STAGES):
        frac = idx / 4.0
        rail_prog.data.bevel_factor_end = frac
        rail_prog.data.keyframe_insert("bevel_factor_end", frame=f0)
    rail_prog.data.bevel_factor_end = 1.0
    rail_prog.data.keyframe_insert("bevel_factor_end", frame=855)

    for idx, (num, short_label, title, subtitle, f0, f1, color_key) in enumerate(STAGES):
        px = rail_x0 + idx * rail_dx
        pill_bg_mat = make_emissive_mat(f"HUD_PillBg_{idx}", PALETTE["card_bg"], strength=0.95)
        pill_rim_mat = make_emissive_mat(f"HUD_PillRim_{idx}", PALETTE["card_border"], strength=0.9)
        pill_txt_mat = make_emissive_mat(f"HUD_PillTxt_{idx}", PALETTE["muted"], strength=1.0)
        pill_dot_mat = make_emissive_mat(f"HUD_PillDot_{idx}", PALETTE["card_border"], strength=1.0)

        pill_bg = create_rounded_slab(f"HUD_PillBg_{idx}", 0.54, 0.115, 0.055, 0.004, col_cam, pill_bg_mat, (px, rail_y, 0.0), bevel_w=0.0)
        pill_bg.parent = hud_root
        pill_rim = create_rounded_frame(f"HUD_PillRim_{idx}", 0.54, 0.115, 0.055, 0.0045, col_cam, pill_rim_mat, (px, rail_y, 0.004))
        pill_rim.parent = hud_root
        pill_dot = create_disc(f"HUD_PillDot_{idx}", 0.017, 0.005, col_cam, pill_dot_mat, (px - 0.21, rail_y, 0.005), segs=20)
        pill_dot.parent = hud_root
        pill_txt = create_text(f"HUD_PillTxt_{idx}", f"{num} {short_label}", 0.048, font_bold, col_cam, pill_txt_mat, (px - 0.17, rail_y, 0.006), align_x="LEFT", align_y="CENTER")
        pill_txt.parent = hud_root

        # Idle -> Active -> Done transitions
        key_emit_color(pill_rim_mat, max(1, f0 - 6), PALETTE["card_border"], 0.9)
        key_emit_color(pill_dot_mat, max(1, f0 - 6), PALETTE["card_border"], 1.0)
        key_emit_color(pill_txt_mat, max(1, f0 - 6), PALETTE["muted"], 1.0)

        key_emit_color(pill_rim_mat, f0 + 6, PALETTE[color_key], 1.7)
        key_emit_color(pill_dot_mat, f0 + 6, PALETTE[color_key], 2.0)
        key_emit_color(pill_txt_mat, f0 + 6, PALETTE["fg"], 1.25)

        if idx == 4:
            for m in (pill_rim_mat, pill_dot_mat):
                key_emit_color(m, 738, PALETTE["running"], 1.8)
                key_emit_color(m, 744, PALETTE["failed"], 2.3)
                key_emit_color(m, 758, PALETTE["failed"], 2.2)
                key_emit_color(m, 766, PALETTE["repair"], 2.2)
                key_emit_color(m, 838, PALETTE["repair"], 2.0)
                key_emit_color(m, 848, PALETTE["done"], 1.8)
            key_emit_color(pill_txt_mat, 848, PALETTE["fg"], 1.15)
        else:
            done_f = f1
            key_emit_color(pill_rim_mat, done_f - 4, PALETTE[color_key], 1.7)
            key_emit_color(pill_dot_mat, done_f - 4, PALETTE[color_key], 2.0)

            key_emit_color(pill_rim_mat, done_f + 8, PALETTE["done"], 1.15)
            key_emit_color(pill_dot_mat, done_f + 8, PALETTE["done"], 1.6)
            key_emit_color(pill_txt_mat, done_f + 8, PALETTE["fg"], 1.05)

        # Bottom Stage Caption (Title + Subtitle)
        cap_title_mat = make_emissive_mat(f"HUD_TitleMat_{idx}", PALETTE["fg"], strength=1.25, alpha=0.0)
        cap_sub_mat = make_emissive_mat(f"HUD_SubMat_{idx}", PALETTE["muted"], strength=1.05, alpha=0.0)
        cap_bar_mat = make_emissive_mat(f"HUD_BarMat_{idx}", PALETTE[color_key], strength=1.6, alpha=0.0)
        if idx == 4:
            key_emit_color(cap_bar_mat, 738, PALETTE["running"], 1.8)
            key_emit_color(cap_bar_mat, 744, PALETTE["failed"], 2.2)
            key_emit_color(cap_bar_mat, 764, PALETTE["repair"], 2.2)
            key_emit_color(cap_bar_mat, 846, PALETTE["done"], 2.0)

        cap_y = -hud_h * 0.405
        cap_bar = create_rounded_slab(f"HUD_CapBar_{idx}", 0.022, 0.14, 0.01, 0.004, col_cam, cap_bar_mat, (-hud_w * 0.445, cap_y - 0.01, 0.0), bevel_w=0.0)
        cap_bar.parent = hud_root
        cap_title = create_text(f"HUD_Title_{idx}", title, 0.088, font_bold, col_cam, cap_title_mat, (-hud_w * 0.422, cap_y + 0.028, 0.0), align_x="LEFT", align_y="CENTER")
        cap_title.parent = hud_root
        cap_sub = create_text(f"HUD_Sub_{idx}", subtitle, 0.056, font_reg, col_cam, cap_sub_mat, (-hud_w * 0.422, cap_y - 0.052, 0.0), align_x="LEFT", align_y="CENTER")
        cap_sub.parent = hud_root

        c_out = f1 if idx < 4 else 858
        for m in (cap_title_mat, cap_sub_mat, cap_bar_mat):
            key_mat_alpha(m, max(1, f0 - 2), 0.0)
            key_mat_alpha(m, f0 + 10, 1.0)
            key_mat_alpha(m, c_out - 8, 1.0)
            key_mat_alpha(m, c_out + 2, 0.0)
        for o in (cap_bar, cap_title, cap_sub):
            key_visibility(o, max(1, f0 - 2), c_out + 3)

    # Intro & Outro Captions
    intro_t_mat = make_emissive_mat("HUD_IntroTitle", PALETTE["fg"], strength=1.25, alpha=0.0)
    intro_s_mat = make_emissive_mat("HUD_IntroSub", PALETTE["muted"], strength=1.05, alpha=0.0)
    intro_b_mat = make_emissive_mat("HUD_IntroBar", PALETTE["accent"], strength=1.6, alpha=0.0)
    cap_y = -hud_h * 0.405
    i_bar = create_rounded_slab("HUD_IntroBar", 0.022, 0.14, 0.01, 0.004, col_cam, intro_b_mat, (-hud_w * 0.445, cap_y - 0.01, 0.0), bevel_w=0.0)
    i_bar.parent = hud_root
    i_title = create_text("HUD_IntroTitle", "Autonomous Agent Migration Framework", 0.082, font_bold, col_cam, intro_t_mat, (-hud_w * 0.422, cap_y + 0.028, 0.0), align_x="LEFT", align_y="CENTER")
    i_title.parent = hud_root
    i_sub = create_text("HUD_IntroSub", "Graph-driven language migration at scale", 0.056, font_reg, col_cam, intro_s_mat, (-hud_w * 0.422, cap_y - 0.052, 0.0), align_x="LEFT", align_y="CENTER")
    i_sub.parent = hud_root
    for m in (intro_t_mat, intro_s_mat, intro_b_mat):
        key_mat_alpha(m, 1, 0.0)
        key_mat_alpha(m, 12, 1.0)
        key_mat_alpha(m, 36, 1.0)
        key_mat_alpha(m, 45, 0.0)
    for o in (i_bar, i_title, i_sub):
        key_visibility(o, 1, 47)

    outro_t_mat = make_emissive_mat("HUD_OutroTitle", PALETTE["done"], strength=1.35, alpha=0.0)
    outro_s_mat = make_emissive_mat("HUD_OutroSub", PALETTE["fg"], strength=1.05, alpha=0.0)
    outro_b_mat = make_emissive_mat("HUD_OutroBar", PALETTE["done"], strength=1.8, alpha=0.0)
    o_bar = create_rounded_slab("HUD_OutroBar", 0.022, 0.14, 0.01, 0.004, col_cam, outro_b_mat, (-hud_w * 0.445, cap_y - 0.01, 0.0), bevel_w=0.0)
    o_bar.parent = hud_root
    o_title = create_text("HUD_OutroTitle", "Migration Verified", 0.088, font_bold, col_cam, outro_t_mat, (-hud_w * 0.422, cap_y + 0.028, 0.0), align_x="LEFT", align_y="CENTER")
    o_title.parent = hud_root
    o_sub = create_text("HUD_OutroSub", "Target codebase built & parity-checked by AAMF", 0.056, font_reg, col_cam, outro_s_mat, (-hud_w * 0.422, cap_y - 0.052, 0.0), align_x="LEFT", align_y="CENTER")
    o_sub.parent = hud_root
    for m in (outro_t_mat, outro_s_mat, outro_b_mat):
        key_mat_alpha(m, 854, 0.0)
        key_mat_alpha(m, 866, 1.0)
    for o in (o_bar, o_title, o_sub):
        key_visibility(o, 854, None)

    # =========================================================================
    # STAGE 1: SOURCE CODE FILES & STRUCTURAL INDEX GRAPH
    # =========================================================================
    src_files = [
        ("lexer.c",  (-3.35,  1.05)),
        ("parser.c", (-2.05,  1.05)),
        ("types.c",  (-3.35, -0.05)),
        ("store.c",  (-2.05, -0.05)),
        ("engine.c", (-3.35, -1.15)),
        ("cli.c",    (-2.05, -1.15)),
    ]

    src_header_mat = make_emissive_mat("SrcHeaderMat", PALETTE["source"], strength=1.2)
    create_text("Stage1_SrcHeader", "SOURCE CODEBASE", 0.21, font_bold, col_s1, src_header_mat, (-2.70, 1.92, 0.02))

    src_card_body_mat = make_card_mat("SrcCardBody", PALETTE["card_bg"], roughness=0.45)
    src_line_mat = make_emissive_mat("SrcCodeLine", PALETTE["card_border"], strength=1.0)
    src_line_hi_mat = make_emissive_mat("SrcCodeLineHi", PALETTE["source"], strength=1.3)
    src_label_mat = make_emissive_mat("SrcLabelMat", PALETTE["fg"], strength=1.1)

    for idx, (fname, (fx, fy)) in enumerate(src_files):
        f_root = bpy.data.objects.new(f"SrcFile_{idx}", None)
        f_root.location = (fx, fy, 0.0)
        link_obj(f_root, col_s1)

        rim_mat = make_emissive_mat(f"SrcRim_{idx}", PALETTE["card_border"], strength=1.0)
        card = create_rounded_slab(f"SrcCard_{idx}", 1.02, 0.86, 0.12, 0.08, col_s1, src_card_body_mat, (0, 0, 0))
        card.parent = f_root
        rim = create_rounded_frame(f"SrcRim_{idx}", 1.02, 0.86, 0.12, 0.016, col_s1, rim_mat, (0, 0, 0.045))
        rim.parent = f_root

        # Minimalist file code lines inside card
        line_widths = [0.62, 0.44, 0.56]
        for li, lw in enumerate(line_widths):
            ly = 0.08 - li * 0.13
            lmat = src_line_hi_mat if li == 0 else src_line_mat
            bar = create_rounded_slab(f"SrcLine_{idx}_{li}", lw, 0.055, 0.025, 0.015, col_s1, lmat, (-0.36 + lw * 0.5, ly, 0.048), bevel_w=0.0)
            bar.parent = f_root

        lbl = create_text(f"SrcLbl_{idx}", fname, 0.14, font_mono, col_s1, src_label_mat, (-0.36, 0.27, 0.052), align_x="LEFT", align_y="CENTER")
        lbl.parent = f_root

        # Pop-in at intro
        f_in = 4 + idx * 3
        key_pop_scale(f_root, f_in, f_in + 12, overshoot=1.05)

        # Highlight when scanner sweeps over x
        scan_f = 62 if fx < -2.7 else 88
        key_emit_color(rim_mat, scan_f - 4, PALETTE["card_border"], 1.0)
        key_emit_color(rim_mat, scan_f + 4, PALETTE["accent"], 2.3)
        key_emit_color(rim_mat, scan_f + 22, PALETTE["source"], 1.35)

    # Translucent Scanner Beam sweeping over Source Files (f=52..118)
    beam_mat = make_emissive_mat("ScanBeamMat", PALETTE["accent"], strength=1.8, alpha=0.0)
    beam_edge_mat = make_emissive_mat("ScanBeamEdgeMat", PALETTE["accent"], strength=3.0, alpha=0.0)
    beam_root = bpy.data.objects.new("ScannerBeam", None)
    link_obj(beam_root, col_s1)
    beam_plane = create_rounded_slab("ScanPlane", 0.28, 3.65, 0.04, 0.012, col_s1, beam_mat, (-0.12, -0.05, 0.16), bevel_w=0.0)
    beam_plane.parent = beam_root
    beam_bar = create_rounded_slab("ScanLeadingEdge", 0.045, 3.72, 0.02, 0.03, col_s1, beam_edge_mat, (0.02, -0.05, 0.18), bevel_w=0.0)
    beam_bar.parent = beam_root

    beam_root.location = (-4.15, 0.0, 0.0)
    beam_root.keyframe_insert("location", frame=52)
    beam_root.location = (-1.15, 0.0, 0.0)
    beam_root.keyframe_insert("location", frame=112)
    key_mat_alpha(beam_mat, 50, 0.0)
    key_mat_alpha(beam_mat, 58, ACTIVE_THEME["scan_alpha"])
    key_mat_alpha(beam_mat, 104, ACTIVE_THEME["scan_alpha"])
    key_mat_alpha(beam_mat, 114, 0.0)
    key_mat_alpha(beam_edge_mat, 50, 0.0)
    key_mat_alpha(beam_edge_mat, 56, 0.95)
    key_mat_alpha(beam_edge_mat, 106, 0.95)
    key_mat_alpha(beam_edge_mat, 114, 0.0)
    key_visibility(beam_root, 50, 116)
    key_visibility(beam_plane, 50, 116)
    key_visibility(beam_bar, 50, 116)

    # Indexed Symbol Graph (x = +0.5 .. +3.9)
    idx_header_mat = make_emissive_mat("IdxHeaderMat", PALETTE["accent"], strength=1.2, alpha=0.0)
    idx_header = create_text("Stage1_IdxHeader", "INDEXED SYMBOL GRAPH", 0.21, font_bold, col_s1, idx_header_mat, (2.25, 1.92, 0.02))
    key_mat_alpha(idx_header_mat, 76, 0.0)
    key_mat_alpha(idx_header_mat, 94, 1.0)
    key_visibility(idx_header, 76, None)

    sym_nodes = [
        ("tok",    (0.75,  1.25), (-3.35,  1.05), 74, "fn"),
        ("ast",    (0.85,  0.15), (-3.35, -0.05), 80, "ty"),
        ("buf",    (0.75, -1.05), (-3.35, -1.15), 86, "ty"),
        ("parse",  (2.15,  1.15), (-2.05,  1.05), 96, "fn"),
        ("schema", (2.15,  0.05), (-2.05, -0.05), 102, "ty"),
        ("io_rd",  (2.05, -1.15), (-2.05, -1.15), 106, "fn"),
        ("eval",   (3.55,  0.65), (-2.05,  1.05), 112, "fn"),
        ("cache",  (3.55, -0.50), (-2.05, -0.05), 116, "ty"),
        ("main",   (4.55,  0.05), (-2.05, -1.15), 120, "fn"),
    ]

    sym_positions = {}
    sym_body_mat = make_card_mat("SymNodeBody", PALETTE["card_bg"], roughness=0.4)
    sym_txt_mat = make_emissive_mat("SymTxtMat", PALETTE["fg"], strength=1.15)
    sym_icon_fn_mat = make_emissive_mat("SymIconFn", PALETTE["source"], strength=1.6)
    sym_icon_ty_mat = make_emissive_mat("SymIconTy", PALETTE["accent"], strength=1.6)

    for idx, (sname, (sx, sy), (ox, oy), f_birth, kind) in enumerate(sym_nodes):
        sym_positions[sname] = Vector((sx, sy, 0.05))
        n_root = bpy.data.objects.new(f"SymNode_{sname}", None)
        link_obj(n_root, col_s1)

        disc = create_disc(f"SymDisc_{sname}", 0.34, 0.08, col_s1, sym_body_mat, (0, 0, 0))
        disc.parent = n_root
        ring_color = PALETTE["source"] if kind == "fn" else PALETTE["accent"]
        ring_mat = make_emissive_mat(f"SymRing_{sname}", ring_color, strength=1.7)
        ring = create_ring(f"SymRing_{sname}", 0.34, 0.017, col_s1, ring_mat, (0, 0, 0.044))
        ring.parent = n_root

        # Minimalist geometric glyph (small ring for fn, small diamond for type)
        if kind == "fn":
            glyph = create_ring(f"SymGlyph_{sname}", 0.065, 0.013, col_s1, sym_icon_fn_mat, (0.0, 0.11, 0.05))
        else:
            glyph = create_diamond(f"SymGlyph_{sname}", 0.068, col_s1, sym_icon_ty_mat, (0.0, 0.11, 0.05))
        glyph.parent = n_root

        lbl = create_text(f"SymLbl_{sname}", sname, 0.13, font_mono, col_s1, sym_txt_mat, (0.0, -0.09, 0.052))
        lbl.parent = n_root

        # Animate flying smoothly out of its source file into graph position
        n_root.location = (ox, oy, 0.05)
        n_root.keyframe_insert("location", frame=f_birth)
        n_root.location = (sx, sy, 0.05)
        n_root.keyframe_insert("location", frame=f_birth + 24)
        key_pop_scale(n_root, f_birth, f_birth + 20, overshoot=1.08)
        key_visibility(n_root, f_birth, None)

    # Dependency edges in Indexed Symbol Graph
    sym_edges = [
        ("tok", "parse", 118, False),
        ("ast", "parse", 122, False),
        ("ast", "schema", 126, False),
        ("buf", "io_rd", 130, False),
        ("parse", "eval", 134, False),
        ("schema", "cache", 138, False),
        ("io_rd", "cache", 142, False),
        ("eval", "main", 148, False),
        ("cache", "main", 152, False),
        ("cache", "parse", 158, True),  # Legacy tangled cycle edge!
    ]

    for idx, (a, b, f_draw, is_tangle) in enumerate(sym_edges):
        pa = sym_positions[a]
        pb = sym_positions[b]
        d = pb - pa
        dn = d.normalized()
        p0 = pa + dn * 0.37
        p3 = pb - dn * 0.37
        mid = (p0 + p3) * 0.5
        perp = Vector((-dn.y, dn.x, 0.0))
        curve_bend = 0.55 if is_tangle else (0.14 if idx % 2 == 0 else -0.14)
        p1 = p0.lerp(p3, 0.33) + perp * curve_bend
        p2 = p0.lerp(p3, 0.67) + perp * curve_bend

        ecol = PALETTE["repair"] if is_tangle else PALETTE["source_dim"]
        emat = make_emissive_mat(f"SymEdgeMat_{idx}", ecol, strength=1.5 if is_tangle else 1.25, alpha=1.0)
        edge = create_bezier_edge(f"SymEdge_{a}_{b}", p0, p1, p2, p3, 0.015 if is_tangle else 0.012, col_s1, emat)
        edge.data.bevel_factor_end = 0.0
        edge.data.keyframe_insert("bevel_factor_end", frame=f_draw)
        edge.data.bevel_factor_end = 1.0
        edge.data.keyframe_insert("bevel_factor_end", frame=f_draw + 18)
        key_visibility(edge, f_draw, None)

        # If legacy tangle, fade it out during Stage 2 projection!
        if is_tangle:
            key_mat_alpha(emat, 255, 1.0)
            key_mat_alpha(emat, 285, 0.12)

    # =========================================================================
    # STAGE 2: TARGET ARCHITECTURE PROJECTION
    # =========================================================================
    proj_header_mat = make_emissive_mat("ProjHeaderMat", PALETTE["accent"], strength=1.25, alpha=0.0)
    proj_header = create_text("Stage2_ProjHeader", "TARGET ARCHITECTURE", 0.21, font_bold, col_s2, proj_header_mat, (9.45, 2.02, 0.02))
    key_mat_alpha(proj_header_mat, 200, 0.0)
    key_mat_alpha(proj_header_mat, 218, 1.0)
    key_mat_alpha(proj_header_mat, 350, 1.0)
    key_mat_alpha(proj_header_mat, 368, 0.0)
    key_visibility(proj_header, 200, 370)

    # Three clean target blueprint zones (core, engine, app)
    blueprint_zones = [
        ("core",   (7.50,  0.0), 1.95, 3.05, 204),
        ("engine", (9.65,  0.0), 1.95, 3.05, 212),
        ("app",    (11.75, 0.0), 1.80, 1.65, 220),
    ]
    for zname, (zx, zy), zw, zh, f_in in blueprint_zones:
        z_bg_mat = make_emissive_mat(f"ZoneBg_{zname}", PALETTE["zone_bg"], strength=0.45, alpha=0.0)
        z_rim_mat = make_emissive_mat(f"ZoneRim_{zname}", PALETTE["accent"], strength=1.35, alpha=0.0)
        z_lbl_mat = make_emissive_mat(f"ZoneLbl_{zname}", PALETTE["accent"], strength=1.2, alpha=1.0)

        z_bg = create_rounded_slab(f"ZoneBg_{zname}", zw, zh, 0.16, 0.02, col_s2, z_bg_mat, (zx, zy, -0.05), bevel_w=0.0)
        z_rim = create_rounded_frame(f"ZoneRim_{zname}", zw, zh, 0.16, 0.015, col_s2, z_rim_mat, (zx, zy, -0.02))
        z_lbl = create_text(f"ZoneLbl_{zname}", zname.upper(), 0.145, font_bold, col_s2, z_lbl_mat, (zx, zy + zh * 0.5 - 0.20, 0.06))

        key_mat_alpha(z_bg_mat, f_in, 0.0)
        key_mat_alpha(z_bg_mat, f_in + 16, ACTIVE_THEME["zone_bg_alpha"])
        key_mat_alpha(z_bg_mat, 348, ACTIVE_THEME["zone_bg_alpha"])
        key_mat_alpha(z_bg_mat, 370, 0.0)

        key_mat_alpha(z_rim_mat, f_in, 0.0)
        key_mat_alpha(z_rim_mat, f_in + 16, 0.92)
        key_mat_alpha(z_rim_mat, 348, 0.92)
        key_mat_alpha(z_rim_mat, 370, 0.0)

        key_pop_scale(z_lbl, f_in, f_in + 14, overshoot=1.06)
        z_lbl.scale = (1.0, 1.0, 1.0)
        z_lbl.keyframe_insert("scale", frame=350)
        z_lbl.scale = (0.001, 0.001, 0.001)
        z_lbl.keyframe_insert("scale", frame=368)
        for o in (z_bg, z_rim, z_lbl):
            key_visibility(o, f_in, 372)

    # =========================================================================
    # TARGET UNITS (Born in Stage 2 Blueprint -> Glide into Stage 3/4 DAG!)
    # =========================================================================
    # Each unit has: id, label, stage2_pos, dag_pos, layer, rewrite_start, rewrite_end
    units_spec = [
        ("types",  "types",  (7.50,  0.75), (11.1,  1.05), 0, 492, 540),
        ("io",     "io",     (7.50, -0.75), (11.1, -1.05), 0, 496, 544),
        ("parser", "parser", (9.65,  0.88), (13.4,  1.05), 1, 554, 600),
        ("store",  "store",  (9.65, -0.02), (13.4, -1.05), 1, 558, 604),
        ("engine", "engine", (9.65, -0.92), (15.7,  0.00), 2, 612, 648),
        ("cli",    "cli",    (11.75, 0.00), (18.0,  0.00), 3, 654, 684),
    ]

    # Projection arcs from Source Symbols -> Target Units in Stage 2
    proj_mappings = [
        ("ast",    "types",  224),
        ("tok",    "parser", 232),
        ("buf",    "io",     236),
        ("io_rd",  "io",     240),
        ("parse",  "parser", 246),
        ("schema", "store",  252),
        ("cache",  "store",  258),
        ("eval",   "engine", 264),
        ("main",   "cli",    270),
    ]
    unit_s2_pos = {u[0]: Vector((u[2][0], u[2][1], 0.05)) for u in units_spec}
    unit_dag_pos = {u[0]: Vector((u[3][0], u[3][1], 0.05)) for u in units_spec}

    for idx, (sname, uname, f_arc) in enumerate(proj_mappings):
        p0 = sym_positions[sname] + Vector((0.36, 0.0, 0.0))
        p3 = unit_s2_pos[uname] + Vector((-0.68, 0.0, 0.0))
        dx = p3.x - p0.x
        arc_z = 0.72 + (idx % 3) * 0.14
        p1 = Vector((p0.x + dx * 0.36, p0.y, arc_z))
        p2 = Vector((p0.x + dx * 0.68, p3.y, arc_z))

        amat = make_emissive_mat(f"ProjArcMat_{idx}", PALETTE["accent"], strength=1.4, alpha=0.65)
        arc = create_bezier_edge(f"ProjArc_{sname}_{uname}", p0, p1, p2, p3, 0.011, col_s2, amat, res=28)
        arc.data.bevel_factor_end = 0.0
        arc.data.keyframe_insert("bevel_factor_end", frame=f_arc)
        arc.data.bevel_factor_end = 1.0
        arc.data.keyframe_insert("bevel_factor_end", frame=f_arc + 20)
        key_mat_alpha(amat, f_arc, 0.65)
        key_mat_alpha(amat, 344, 0.55)
        key_mat_alpha(amat, 368, 0.0)
        key_visibility(arc, f_arc, 370)

        animate_pulse_along_cubic(
            f"ProjPulse_{idx}", p0, p1, p2, p3, f_arc + 4, f_arc + 28, 0.065, PALETTE["accent"], col_s2, strength=3.6
        )

    # Layer Column Guides for Stage 3/4 DAG
    dag_layers_x = [11.1, 13.4, 15.7, 18.0]
    dag_header_mat = make_emissive_mat("DagHeaderMat", PALETTE["fg"], strength=1.15, alpha=0.0)
    dag_header = create_text("Stage3_DagHeader", "UNIT DEPENDENCY DAG", 0.21, font_bold, col_dag, dag_header_mat, (14.55, 2.02, 0.02))
    key_mat_alpha(dag_header_mat, 380, 0.0)
    key_mat_alpha(dag_header_mat, 400, 1.0)
    key_visibility(dag_header, 380, None)

    for li, lx in enumerate(dag_layers_x):
        l_bg_mat = make_emissive_mat(f"LayerBand_{li}", PALETTE["band_tint"], strength=0.5, alpha=0.0)
        l_lbl_mat = make_emissive_mat(f"LayerLbl_{li}", PALETTE["muted"], strength=1.0, alpha=0.0)
        band = create_rounded_slab(f"LayerBand_{li}", 1.88, 3.25, 0.14, 0.015, col_dag, l_bg_mat, (lx, 0.0, -0.06), bevel_w=0.0)
        llbl = create_text(f"LayerLbl_{li}", f"L{li + 1}", 0.14, font_mono, col_dag, l_lbl_mat, (lx, -1.78, 0.02))
        f_in = 382 + li * 6
        key_mat_alpha(l_bg_mat, f_in, 0.0)
        key_mat_alpha(l_bg_mat, f_in + 16, ACTIVE_THEME["band_alpha"])
        key_mat_alpha(l_lbl_mat, f_in, 0.0)
        key_mat_alpha(l_lbl_mat, f_in + 16, 0.85)
        key_visibility(band, f_in, None)
        key_visibility(llbl, f_in, None)

    # Build the 6 Target Unit Cards (they live across Stage 2 -> 3 -> 4 -> 5!)
    unit_objs = {}
    unit_rim_mats = {}
    unit_prog_objs = {}
    unit_prog_mats = {}
    unit_check_objs = {}
    unit_warn_objs = {}
    unit_body_mat = make_card_mat("UnitCardBody", PALETTE["card_bg"], roughness=0.40, metallic=0.08)
    unit_txt_mat = make_emissive_mat("UnitTxtMat", PALETTE["fg"], strength=1.2)
    unit_track_mat = make_emissive_mat("UnitTrackMat", PALETTE["card_dark"], strength=0.9)
    unit_check_mat = make_emissive_mat("UnitCheckMat", PALETTE["done"], strength=2.2)
    unit_warn_mat = make_emissive_mat("UnitWarnMat", PALETTE["failed"], strength=2.5)

    for idx, (uid, ulabel, s2_xy, dag_xy, layer, f_rw0, f_rw1) in enumerate(units_spec):
        u_root = bpy.data.objects.new(f"Unit_{uid}", None)
        link_obj(u_root, col_dag)
        unit_objs[uid] = u_root

        rim_mat = make_emissive_mat(f"UnitRim_{uid}", PALETTE["accent"], strength=1.6)
        unit_rim_mats[uid] = rim_mat
        prog_mat = make_emissive_mat(f"UnitProg_{uid}", PALETTE["running"], strength=2.0)
        unit_prog_mats[uid] = prog_mat

        card_w, card_h = 1.56, 0.82
        slab = create_rounded_slab(f"UnitSlab_{uid}", card_w, card_h, 0.12, 0.10, col_dag, unit_body_mat, (0, 0, 0))
        slab.parent = u_root
        rim = create_rounded_frame(f"UnitRim_{uid}", card_w, card_h, 0.12, 0.018, col_dag, rim_mat, (0, 0, 0.055))
        rim.parent = u_root

        # Minimalist module icon dot on left
        icon_ring = create_ring(f"UnitIcon_{uid}", 0.11, 0.016, col_dag, rim_mat, (-0.50, 0.08, 0.06))
        icon_ring.parent = u_root

        lbl = create_text(f"UnitLbl_{uid}", ulabel, 0.19, font_mono, col_dag, unit_txt_mat, (-0.30, 0.08, 0.062), align_x="LEFT", align_y="CENTER")
        lbl.parent = u_root

        # Progress bar track + animated fill
        bar_w = 1.24
        track = create_rounded_slab(f"UnitTrack_{uid}", bar_w, 0.08, 0.035, 0.016, col_dag, unit_track_mat, (0.0, -0.22, 0.054), bevel_w=0.0)
        track.parent = u_root

        # Pivot fill bar from left edge using a parent empty
        prog_pivot = bpy.data.objects.new(f"UnitProgPivot_{uid}", None)
        prog_pivot.parent = u_root
        prog_pivot.location = (-bar_w * 0.5, -0.22, 0.064)
        link_obj(prog_pivot, col_dag)
        prog_bar = create_rounded_slab(f"UnitProg_{uid}", bar_w, 0.072, 0.032, 0.016, col_dag, prog_mat, (bar_w * 0.5, 0.0, 0.0), bevel_w=0.0)
        prog_bar.parent = prog_pivot
        unit_prog_objs[uid] = prog_pivot

        # Checkmark badge (top-right)
        chk = create_checkmark(f"UnitCheck_{uid}", 0.95, col_dag, unit_check_mat, (0.55, 0.12, 0.072))
        chk.parent = u_root
        unit_check_objs[uid] = chk

        # Stage 2 birth in Blueprint
        f_birth = 248 + idx * 8
        u_root.location = (s2_xy[0], s2_xy[1], 0.05)
        u_root.keyframe_insert("location", frame=f_birth)
        u_root.keyframe_insert("location", frame=360 + idx * 4)
        # Compact scale in Stage 2 blueprint so 3 fit nicely in engine box
        s2_scale = (0.84, 0.84, 0.84)
        key_pop_scale(u_root, f_birth, f_birth + 16, target=s2_scale, overshoot=1.08)
        u_root.scale = s2_scale
        u_root.keyframe_insert("scale", frame=360 + idx * 4)

        # Stage 3 glide smoothly into DAG topological positions!
        f_snap = 404 + idx * 4
        u_root.location = (dag_xy[0], dag_xy[1], 0.05)
        u_root.keyframe_insert("location", frame=f_snap)
        u_root.scale = (1.0, 1.0, 1.0)
        u_root.keyframe_insert("scale", frame=f_snap)
        key_visibility(u_root, f_birth, None)

        # Rim color: Violet in Stage 2 -> Slate-Violet ready in Stage 3 -> Sky Blue rewriting -> Emerald Done
        key_emit_color(rim_mat, f_birth, PALETTE["accent"], 1.65)
        key_emit_color(rim_mat, f_snap, PALETTE["accent"], 1.35)
        key_emit_color(rim_mat, f_rw0 - 4, PALETTE["card_border"], 1.1)
        key_emit_color(rim_mat, f_rw0 + 4, PALETTE["running"], 2.4)
        key_emit_color(rim_mat, f_rw1 - 4, PALETTE["running"], 2.4)
        key_emit_color(rim_mat, f_rw1 + 6, PALETTE["done"], 1.9)

        # Progress bar fill during Stage 4 rewrite
        prog_pivot.scale = (0.001, 1.0, 1.0)
        prog_pivot.keyframe_insert("scale", frame=1)
        prog_pivot.keyframe_insert("scale", frame=f_rw0)
        prog_pivot.scale = (1.0, 1.0, 1.0)
        prog_pivot.keyframe_insert("scale", frame=f_rw1)
        key_visibility(prog_bar, f_rw0, None)
        key_emit_color(prog_mat, f_rw0, PALETTE["running"], 2.1)
        key_emit_color(prog_mat, f_rw1 - 2, PALETTE["running"], 2.1)
        key_emit_color(prog_mat, f_rw1 + 6, PALETTE["done"], 1.75)

        # Checkmark pop on completion
        key_pop_scale(chk, f_rw1, f_rw1 + 12, overshoot=1.22)
        key_visibility(chk, f_rw1, None)

        # Subtle completion lift bounce
        u_root.location = (dag_xy[0], dag_xy[1], 0.05)
        u_root.keyframe_insert("location", frame=f_rw1 - 2)
        u_root.location = (dag_xy[0], dag_xy[1], 0.22)
        u_root.keyframe_insert("location", frame=f_rw1 + 5)
        u_root.location = (dag_xy[0], dag_xy[1], 0.05)
        u_root.keyframe_insert("location", frame=f_rw1 + 14)

    # DAG Directed Edges (Stage 3 draw -> Stage 4 emerald pulses)
    dag_edges_spec = [
        ("types",  "parser", 418, 540,  0.12,  0.00),
        ("types",  "store",  424, 542, -0.14,  0.14),
        ("io",     "store",  430, 544,  0.00, -0.14),
        ("parser", "engine", 440, 600,  0.00,  0.16),
        ("store",  "engine", 446, 604,  0.00, -0.16),
        ("engine", "cli",    458, 648,  0.00,  0.00),
    ]

    dag_edge_curves = {}
    dag_edge_mats = {}
    for idx, (u_a, u_b, f_draw, f_pulse, dy_a, dy_b) in enumerate(dag_edges_spec):
        pa = unit_dag_pos[u_a]
        pb = unit_dag_pos[u_b]
        p0 = Vector((pa.x + 0.80, pa.y + dy_a, 0.05))
        p3 = Vector((pb.x - 0.84, pb.y + dy_b, 0.05))
        dx = p3.x - p0.x
        p1 = Vector((p0.x + dx * 0.45, p0.y, 0.05))
        p2 = Vector((p3.x - dx * 0.45, p3.y, 0.05))
        dag_edge_curves[(u_a, u_b)] = (p0, p1, p2, p3)

        emat = make_emissive_mat(f"DagEdgeMat_{u_a}_{u_b}", PALETTE["accent"], strength=1.25)
        dag_edge_mats[(u_a, u_b)] = emat
        edge = create_bezier_edge(f"DagEdge_{u_a}_{u_b}", p0, p1, p2, p3, 0.020, col_dag, emat)
        edge.data.bevel_factor_end = 0.0
        edge.data.keyframe_insert("bevel_factor_end", frame=f_draw)
        edge.data.bevel_factor_end = 1.0
        edge.data.keyframe_insert("bevel_factor_end", frame=f_draw + 16)
        key_visibility(edge, f_draw, None)

        tang = eval_cubic_tangent(p0, p1, p2, p3, 1.0)
        arrow = create_arrowhead(f"DagArrow_{u_a}_{u_b}", p3 + Vector((0.04, 0, 0)), tang, 0.125, col_dag, emat)
        key_pop_scale(arrow, f_draw + 12, f_draw + 19, overshoot=1.18)
        key_visibility(arrow, f_draw + 12, None)

        # Stage 4 edge lights up emerald as pulse carries rewritten interface forward
        key_emit_color(emat, f_pulse - 2, PALETTE["accent"], 1.25)
        key_emit_color(emat, f_pulse + 12, PALETTE["done"], 1.85)
        animate_pulse_along_cubic(
            f"DagPulse_{u_a}_{u_b}", p0, p1, p2, p3, f_pulse, f_pulse + 14, 0.068, PALETTE["done"], col_dag, strength=3.5
        )

    # =========================================================================
    # STAGE 4: AUTONOMOUS AGENT ORBS (Parallel DAG Rewrite!)
    # =========================================================================
    def make_agent_orb(name, hex_code):
        root = bpy.data.objects.new(name, None)
        link_obj(root, col_agents)
        core_mat = make_emissive_mat(name + "_CoreMat", hex_code, strength=3.2)
        ring_mat = make_emissive_mat(name + "_RingMat", hex_code, strength=2.2)
        core = create_diamond(name + "_Core", 0.13, col_agents, core_mat, (0, 0, 0))
        core.parent = root
        r1 = create_ring(name + "_Ring1", 0.24, 0.017, col_agents, ring_mat, (0, 0, 0))
        r1.parent = root
        r1.rotation_euler = Euler((math.radians(52), 0, 0), "XYZ")
        r2 = create_ring(name + "_Ring2", 0.21, 0.013, col_agents, ring_mat, (0, 0, 0))
        r2.parent = root
        r2.rotation_euler = Euler((math.radians(-52), math.radians(30), 0), "XYZ")

        # Continuous smooth spin
        for ring_obj, speed in [(r1, 14), (r2, -11)]:
            ring_obj.rotation_euler.z = 0.0
            ring_obj.keyframe_insert("rotation_euler", index=2, frame=480)
            ring_obj.rotation_euler.z = math.pi * 2.0 * speed
            ring_obj.keyframe_insert("rotation_euler", index=2, frame=860)
            set_linear_fcurves(ring_obj)
        return root, core_mat, ring_mat

    agent1, a1_cmat, a1_rmat = make_agent_orb("AgentOrb_1", PALETTE["running"])
    agent2, a2_cmat, a2_rmat = make_agent_orb("AgentOrb_2", PALETTE["running"])

    # Agent 1 path: types -> parser -> engine -> cli
    a1_path = [
        (482, (9.6,  1.65, 0.55)),
        (492, (11.1, 1.56, 0.45)),  # types
        (538, (11.1, 1.56, 0.45)),
        (554, (13.4, 1.56, 0.45)),  # parser
        (598, (13.4, 1.56, 0.45)),
        (612, (15.7, 0.55, 0.45)),  # engine
        (646, (15.7, 0.55, 0.45)),
        (654, (18.0, 0.55, 0.45)),  # cli
        (684, (18.0, 0.55, 0.45)),
        (696, (18.6, 1.15, 0.65)),
    ]
    for f, loc in a1_path:
        agent1.location = loc
        agent1.keyframe_insert("location", frame=f)
    key_pop_scale(agent1, 482, 492, overshoot=1.15)
    agent1.scale = (1.0, 1.0, 1.0)
    agent1.keyframe_insert("scale", frame=686)
    agent1.scale = (0.001, 0.001, 0.001)
    agent1.keyframe_insert("scale", frame=696)
    key_visibility(agent1, 482, 698)

    # Agent 2 path: io -> store (parallel!)
    a2_path = [
        (486, (9.6,  -1.65, 0.55)),
        (496, (11.1, -1.56, 0.45)),  # io
        (542, (11.1, -1.56, 0.45)),
        (558, (13.4, -1.56, 0.45)),  # store
        (602, (13.4, -1.56, 0.45)),
        (616, (14.4, -1.85, 0.65)),
    ]
    for f, loc in a2_path:
        agent2.location = loc
        agent2.keyframe_insert("location", frame=f)
    key_pop_scale(agent2, 486, 496, overshoot=1.15)
    agent2.scale = (1.0, 1.0, 1.0)
    agent2.keyframe_insert("scale", frame=606)
    agent2.scale = (0.001, 0.001, 0.001)
    agent2.keyframe_insert("scale", frame=616)
    key_visibility(agent2, 486, 618)

    # =========================================================================
    # STAGE 5: REWRITTEN TARGET CODEBASE <-> ORACLE TEST & REPAIR LOOP
    # =========================================================================
    tgt_x, tgt_y = 21.35, 0.0
    oracle_x, oracle_y = 26.45, 0.0

    # Conduit from completed DAG (`cli`) -> Rewritten Target Codebase
    dag_out_p0 = Vector((18.80, 0.0, 0.05))
    dag_out_p3 = Vector((19.78, 0.0, 0.05))
    dag_out_p1 = Vector((19.12, 0.0, 0.05))
    dag_out_p2 = Vector((19.46, 0.0, 0.05))
    dag_out_mat = make_emissive_mat("DagToTargetMat", PALETTE["done"], strength=1.9)
    dag_out_edge = create_bezier_edge("DagToTargetEdge", dag_out_p0, dag_out_p1, dag_out_p2, dag_out_p3, 0.024, col_oracle, dag_out_mat)
    dag_out_edge.data.bevel_factor_end = 0.0
    dag_out_edge.data.keyframe_insert("bevel_factor_end", frame=686)
    dag_out_edge.data.bevel_factor_end = 1.0
    dag_out_edge.data.keyframe_insert("bevel_factor_end", frame=698)
    key_visibility(dag_out_edge, 686, None)

    dag_out_arrow = create_arrowhead("DagToTargetArrow", dag_out_p3 + Vector((0.04, 0, 0)), Vector((1, 0, 0)), 0.13, col_oracle, dag_out_mat)
    key_pop_scale(dag_out_arrow, 694, 701, overshoot=1.18)
    key_visibility(dag_out_arrow, 694, None)
    animate_pulse_along_cubic("DagToTargetPulse", dag_out_p0, dag_out_p1, dag_out_p2, dag_out_p3, 692, 704, 0.075, PALETTE["done"], col_oracle, strength=3.8)

    # Rewritten Target Codebase Container (mirrors Stage 1 Source Codebase!)
    tgt_header_mat = make_emissive_mat("TgtHeaderMat", PALETTE["done"], strength=1.25, alpha=0.0)
    tgt_header = create_text("Stage5_TgtHeader", "TARGET CODEBASE", 0.21, font_bold, col_oracle, tgt_header_mat, (tgt_x, 1.98, 0.02))
    key_mat_alpha(tgt_header_mat, 692, 0.0)
    key_mat_alpha(tgt_header_mat, 708, 1.0)
    key_visibility(tgt_header, 692, None)

    tgt_root = bpy.data.objects.new("TargetCodebase", None)
    tgt_root.location = (tgt_x, tgt_y, 0.04)
    link_obj(tgt_root, col_oracle)

    tgt_bg_mat = make_emissive_mat("TgtBoxBg", PALETTE["tgt_bg"], strength=0.35, alpha=ACTIVE_THEME["tgt_bg_alpha"], blended=True)
    tgt_rim_mat = make_emissive_mat("TgtBoxRim", PALETTE["done"], strength=1.55)
    tgt_box_bg = create_rounded_slab("TgtBoxBg", 3.00, 3.22, 0.18, 0.025, col_oracle, tgt_bg_mat, (0, 0, -0.04), bevel_w=0.0)
    tgt_box_bg.parent = tgt_root
    tgt_box_rim = create_rounded_frame("TgtBoxRim", 3.00, 3.22, 0.18, 0.022, col_oracle, tgt_rim_mat, (0, 0, 0.0))
    tgt_box_rim.parent = tgt_root
    key_pop_scale(tgt_root, 692, 710, overshoot=1.04)
    key_visibility(tgt_root, 692, None)

    # Outer container rim reacts during failure -> repair -> verified
    key_emit_color(tgt_rim_mat, 742, PALETTE["done"], 1.55)
    key_emit_color(tgt_rim_mat, 752, PALETTE["failed"], 2.3)
    key_emit_color(tgt_rim_mat, 772, PALETTE["repair"], 2.2)
    key_emit_color(tgt_rim_mat, 808, PALETTE["repair"], 2.0)
    key_emit_color(tgt_rim_mat, 818, PALETTE["done"], 2.1)

    # 6 Rewritten Target Files inside Target Codebase
    tgt_files = [
        ("types.rs",  (-0.68,  0.96), False),
        ("io.rs",     ( 0.68,  0.96), False),
        ("parser.rs", (-0.68,  0.00), False),
        ("store.rs",  ( 0.68,  0.00), True),
        ("engine.rs", (-0.68, -0.96), False),
        ("cli.rs",    ( 0.68, -0.96), False),
    ]
    tgt_card_body_mat = make_card_mat("TgtFileBody", PALETTE["card_bg"], roughness=0.68)
    tgt_line_muted_mat = make_emissive_mat("TgtCodeLineMuted", PALETTE["card_border"], strength=1.0)
    tgt_lbl_mat = make_emissive_mat("TgtFileLblMat", PALETTE["fg"], strength=1.15)
    tgt_store_world_pos = Vector((tgt_x + 0.68, tgt_y + 0.0, 0.08))

    for idx, (fname, (fx, fy), is_store) in enumerate(tgt_files):
        f_root = bpy.data.objects.new(f"TgtFile_{idx}", None)
        f_root.parent = tgt_root
        f_root.location = (fx, fy, 0.04)
        link_obj(f_root, col_oracle)

        f_rim_mat = make_emissive_mat(f"TgtFileRim_{idx}", PALETTE["done"], strength=1.5)
        f_hi_mat = make_emissive_mat(f"TgtCodeHi_{idx}", PALETTE["done"], strength=1.6)
        slab = create_rounded_slab(f"TgtCard_{idx}", 1.18, 0.78, 0.10, 0.07, col_oracle, tgt_card_body_mat, (0, 0, 0))
        slab.parent = f_root
        rim = create_rounded_frame(f"TgtRim_{idx}", 1.18, 0.78, 0.10, 0.016, col_oracle, f_rim_mat, (0, 0, 0.04))
        rim.parent = f_root

        lbl = create_text(f"TgtLbl_{idx}", fname, 0.135, font_mono, col_oracle, tgt_lbl_mat, (-0.45, 0.22, 0.046), align_x="LEFT", align_y="CENTER")
        lbl.parent = f_root

        for li, lw in enumerate([0.74, 0.52, 0.64]):
            ly = 0.03 - li * 0.12
            lmat = f_hi_mat if li == 0 else tgt_line_muted_mat
            bar = create_rounded_slab(f"TgtLine_{idx}_{li}", lw, 0.05, 0.022, 0.014, col_oracle, lmat, (-0.45 + lw * 0.5, ly, 0.044), bevel_w=0.0)
            bar.parent = f_root

        chk = create_checkmark(f"TgtChk_{idx}", 0.62, col_oracle, unit_check_mat, (0.43, 0.22, 0.052))
        chk.parent = f_root

        f_in = 696 + idx * 3
        key_pop_scale(f_root, f_in, f_in + 12, overshoot=1.06)

        if is_store:
            # Parity defect flags store.rs -> repair agent patches -> back to emerald!
            warn_x = create_cross_mark("TgtWarn_store", 0.72, col_oracle, unit_warn_mat, (0.43, 0.22, 0.058))
            warn_x.parent = f_root
            key_pop_scale(warn_x, 748, 756, overshoot=1.22)
            warn_x.scale = (1.0, 1.0, 1.0)
            warn_x.keyframe_insert("scale", frame=802)
            warn_x.scale = (0.001, 0.001, 0.001)
            warn_x.keyframe_insert("scale", frame=810)
            key_visibility(warn_x, 748, 812)

            chk.scale = (1.0, 1.0, 1.0)
            chk.keyframe_insert("scale", frame=744)
            chk.scale = (0.001, 0.001, 0.001)
            chk.keyframe_insert("scale", frame=750)
            key_pop_scale(chk, 808, 818, overshoot=1.25)

            for m in (f_rim_mat, f_hi_mat):
                key_emit_color(m, 744, PALETTE["done"], 1.55)
                key_emit_color(m, 752, PALETTE["failed"], 2.7)
                key_emit_color(m, 774, PALETTE["failed"], 2.5)
                key_emit_color(m, 782, PALETTE["repair"], 2.7)
                key_emit_color(m, 804, PALETTE["repair"], 2.6)
                key_emit_color(m, 814, PALETTE["done"], 2.1)

            f_root.location = (fx, fy, 0.04)
            f_root.keyframe_insert("location", frame=806)
            f_root.location = (fx, fy, 0.20)
            f_root.keyframe_insert("location", frame=813)
            f_root.location = (fx, fy, 0.04)
            f_root.keyframe_insert("location", frame=822)

    # Oracle Gate Panel
    oracle_root = bpy.data.objects.new("OracleGate", None)
    oracle_root.location = (oracle_x, oracle_y, 0.05)
    link_obj(oracle_root, col_oracle)

    oracle_body_mat = make_card_mat("OracleBodyMat", PALETTE["card_bg"], roughness=0.68, metallic=0.06)
    oracle_rim_mat = make_emissive_mat("OracleRimMat", PALETTE["running"], strength=1.6)
    oracle_shield_mat = make_emissive_mat("OracleShieldMat", PALETTE["running"], strength=1.9)
    oracle_title_mat = make_emissive_mat("OracleTitleMat", PALETTE["fg"], strength=1.25)

    o_slab = create_rounded_slab("OracleSlab", 2.42, 3.22, 0.18, 0.12, col_oracle, oracle_body_mat, (0, 0, 0))
    o_slab.parent = oracle_root
    o_rim = create_rounded_frame("OracleRim", 2.42, 3.22, 0.18, 0.024, col_oracle, oracle_rim_mat, (0, 0, 0.066))
    o_rim.parent = oracle_root

    o_shield = create_shield("OracleShieldIcon", 1.18, col_oracle, oracle_shield_mat, (0.0, 0.98, 0.072))
    o_shield.parent = oracle_root
    o_title = create_text("OracleTitle", "ORACLE", 0.21, font_bold, col_oracle, oracle_title_mat, (0.0, 0.36, 0.072))
    o_title.parent = oracle_root

    o_big_chk_mat = make_emissive_mat("OracleBigCheckMat", PALETTE["done"], strength=2.6)
    o_big_chk = create_checkmark("OracleBigCheck", 1.55, col_oracle, o_big_chk_mat, (0.0, 0.98, 0.08))
    o_big_chk.parent = oracle_root
    key_pop_scale(o_big_chk, 844, 858, overshoot=1.22)
    key_visibility(o_big_chk, 844, None)

    key_pop_scale(oracle_root, 696, 712, overshoot=1.05)
    key_visibility(oracle_root, 696, None)

    for m in (oracle_rim_mat, oracle_shield_mat):
        key_emit_color(m, 698, PALETTE["accent"], 1.55)
        key_emit_color(m, 718, PALETTE["running"], 2.0)
        key_emit_color(m, 738, PALETTE["running"], 2.0)
        key_emit_color(m, 744, PALETTE["failed"], 2.6)
        key_emit_color(m, 766, PALETTE["repair"], 2.0)
        key_emit_color(m, 834, PALETTE["repair"], 1.9)
        key_emit_color(m, 846, PALETTE["done"], 2.4)

    oracle_checks = [
        ("BUILD",  -0.02, 722, False),
        ("LINT",   -0.44, 728, False),
        ("TESTS",  -0.86, 734, False),
        ("PARITY", -1.28, 742, True),
    ]
    chk_row_bg_mat = make_emissive_mat("OracleRowBg", PALETTE["card_dark"], strength=0.9)
    chk_lbl_mat = make_emissive_mat("OracleRowLbl", PALETTE["fg"], strength=1.1)

    for cname, ry, f_eval, fails_first in oracle_checks:
        r_bg = create_rounded_slab(f"OracleRow_{cname}", 1.94, 0.31, 0.06, 0.018, col_oracle, chk_row_bg_mat, (0.0, ry, 0.068), bevel_w=0.0)
        r_bg.parent = oracle_root
        r_lbl = create_text(f"OracleLbl_{cname}", cname, 0.14, font_mono, col_oracle, chk_lbl_mat, (-0.80, ry, 0.082), align_x="LEFT", align_y="CENTER")
        r_lbl.parent = oracle_root

        bar_mat = make_emissive_mat(f"OracleBar_{cname}", PALETTE["card_border"], strength=1.2)
        dot_mat = make_emissive_mat(f"OracleDot_{cname}", PALETTE["card_border"], strength=1.2)
        bar = create_rounded_slab(f"OracleBar_{cname}", 0.58, 0.085, 0.04, 0.018, col_oracle, bar_mat, (0.35, ry, 0.08), bevel_w=0.0)
        bar.parent = oracle_root
        dot = create_disc(f"OracleDot_{cname}", 0.066, 0.018, col_oracle, dot_mat, (0.78, ry, 0.08), segs=20)
        dot.parent = oracle_root

        for m in (bar_mat, dot_mat):
            key_emit_color(m, f_eval - 4, PALETTE["card_border"], 1.1)
            if not fails_first:
                key_emit_color(m, f_eval + 5, PALETTE["done"], 2.0)
            else:
                key_emit_color(m, f_eval + 4, PALETTE["failed"], 2.7)
                key_emit_color(m, 826, PALETTE["failed"], 2.5)
                key_emit_color(m, 834, PALETTE["repair"], 2.3)
                key_emit_color(m, 844, PALETTE["done"], 2.3)

    # Top Forward Arc: TARGET CODEBASE -> ORACLE (VERIFY)
    ver_p0 = Vector((tgt_x + 1.54,  0.56, 0.06))
    ver_p3 = Vector((oracle_x - 1.28, 0.56, 0.06))
    ver_p1 = Vector((tgt_x + 2.25,  1.22, 0.08))
    ver_p2 = Vector((oracle_x - 1.99, 1.22, 0.08))
    ver_mat = make_emissive_mat("VerifyArcMat", PALETTE["running"], strength=1.9)
    ver_arc = create_bezier_edge("VerifyArc", ver_p0, ver_p1, ver_p2, ver_p3, 0.026, col_oracle, ver_mat, res=32)
    ver_arc.data.bevel_factor_end = 0.0
    ver_arc.data.keyframe_insert("bevel_factor_end", frame=706)
    ver_arc.data.bevel_factor_end = 1.0
    ver_arc.data.keyframe_insert("bevel_factor_end", frame=718)
    key_visibility(ver_arc, 706, None)
    key_emit_color(ver_mat, 718, PALETTE["running"], 1.9)
    key_emit_color(ver_mat, 814, PALETTE["running"], 1.8)
    key_emit_color(ver_mat, 830, PALETTE["done"], 2.1)

    ver_tang = eval_cubic_tangent(ver_p0, ver_p1, ver_p2, ver_p3, 1.0)
    ver_arrow = create_arrowhead("VerifyArcArrow", ver_p3 + ver_tang * 0.05, ver_tang, 0.145, col_oracle, ver_mat)
    key_pop_scale(ver_arrow, 714, 721, overshoot=1.18)
    key_visibility(ver_arrow, 714, None)

    ver_lbl_mat = make_emissive_mat("VerifyLblMat", PALETTE["running"], strength=1.45, alpha=0.0)
    ver_lbl = create_text("VerifyArcLabel", "TEST & VERIFY", 0.155, font_bold, col_oracle, ver_lbl_mat, ((tgt_x + oracle_x) * 0.5 + 0.12, 1.32, 0.08))
    key_mat_alpha(ver_lbl_mat, 708, 0.0)
    key_mat_alpha(ver_lbl_mat, 720, 1.0)
    key_emit_color(ver_lbl_mat, 822, PALETTE["running"], 1.45)
    key_emit_color(ver_lbl_mat, 838, PALETTE["done"], 1.55)
    key_visibility(ver_lbl, 708, None)

    # Pass 1 verification pulse along top arc into Oracle
    animate_pulse_along_cubic("OraclePass1Pulse", ver_p0, ver_p1, ver_p2, ver_p3, 714, 726, 0.08, PALETTE["running"], col_oracle, strength=3.8)

    # Bottom Feedback Arc: ORACLE -> TARGET CODEBASE (REPAIR LOOP)
    rep_p0 = Vector((oracle_x - 1.28, -0.56, 0.06))
    rep_p3 = Vector((tgt_x + 1.54,    -0.56, 0.06))
    rep_p1 = Vector((oracle_x - 1.99, -1.24, 0.08))
    rep_p2 = Vector((tgt_x + 2.25,    -1.24, 0.08))

    # Red Diagnostic Pulse: Oracle -> Target Codebase (f=744..756)
    animate_pulse_along_cubic("DiagFailPulse", rep_p0, rep_p1, rep_p2, rep_p3, 744, 756, 0.088, PALETTE["failed"], col_oracle, strength=4.2)

    rep_mat = make_emissive_mat("RepairLoopMat", PALETTE["repair"], strength=2.2, alpha=1.0)
    rep_arc = create_bezier_edge("RepairLoopArc", rep_p0, rep_p1, rep_p2, rep_p3, 0.028, col_oracle, rep_mat, res=32)
    rep_arc.data.bevel_factor_end = 0.0
    rep_arc.data.keyframe_insert("bevel_factor_end", frame=754)
    rep_arc.data.bevel_factor_end = 1.0
    rep_arc.data.keyframe_insert("bevel_factor_end", frame=770)
    key_visibility(rep_arc, 754, None)
    key_emit_color(rep_mat, 754, PALETTE["repair"], 2.2)
    key_emit_color(rep_mat, 838, PALETTE["repair"], 1.9)
    key_emit_color(rep_mat, 852, PALETTE["done"], 1.15)

    rep_tang = eval_cubic_tangent(rep_p0, rep_p1, rep_p2, rep_p3, 1.0)
    rep_arrow = create_arrowhead("RepairLoopArrow", rep_p3 + rep_tang * 0.05, rep_tang, 0.145, col_oracle, rep_mat)
    key_pop_scale(rep_arrow, 766, 773, overshoot=1.2)
    key_visibility(rep_arrow, 766, None)

    rep_lbl_mat = make_emissive_mat("RepairLoopLblMat", PALETTE["repair"], strength=1.55, alpha=0.0)
    rep_lbl = create_text("RepairLoopLabel", "REPAIR LOOP", 0.155, font_bold, col_oracle, rep_lbl_mat, ((tgt_x + oracle_x) * 0.5 + 0.12, -1.36, 0.08))
    key_mat_alpha(rep_lbl_mat, 758, 0.0)
    key_mat_alpha(rep_lbl_mat, 770, 1.0)
    key_emit_color(rep_lbl_mat, 838, PALETTE["repair"], 1.55)
    key_emit_color(rep_lbl_mat, 852, PALETTE["done"], 1.2)
    key_visibility(rep_lbl, 758, None)

    # Repair Agent Orb zipping along Repair Loop Arc into Target Codebase (`store.rs`)!
    rep_agent, _, _ = make_agent_orb("RepairAgentOrb", PALETTE["repair"])
    steps = 14
    for i in range(steps + 1):
        t = i / steps
        eased = t * t * (3.0 - 2.0 * t)
        frame = int(round(760 + 18 * t))
        pt = eval_cubic(rep_p0, rep_p1, rep_p2, rep_p3, eased)
        rep_agent.location = (pt.x, pt.y, pt.z + 0.34)
        rep_agent.keyframe_insert("location", frame=frame)
    rep_agent.location = (tgt_store_world_pos.x + 0.38, tgt_store_world_pos.y - 0.52, 0.42)
    rep_agent.keyframe_insert("location", frame=784)
    rep_agent.keyframe_insert("location", frame=806)
    rep_agent.location = (tgt_store_world_pos.x + 0.55, tgt_store_world_pos.y - 0.72, 0.75)
    rep_agent.keyframe_insert("location", frame=816)

    key_pop_scale(rep_agent, 758, 766, overshoot=1.18)
    rep_agent.scale = (1.0, 1.0, 1.0)
    rep_agent.keyframe_insert("scale", frame=808)
    rep_agent.scale = (0.001, 0.001, 0.001)
    rep_agent.keyframe_insert("scale", frame=816)
    key_visibility(rep_agent, 758, 818)

    # Pass 2 Re-verification pulse along top arc: TARGET CODEBASE -> ORACLE!
    animate_pulse_along_cubic("ReverifyPass2Pulse", ver_p0, ver_p1, ver_p2, ver_p3, 818, 834, 0.084, PALETTE["done"], col_oracle, strength=4.2)

    # Smooth all Bezier animations cleanly
    smooth_all_keyframes("BEZIER")

    # Save .blend file
    if out_blend is None:
        suffix = "" if theme_name == "dark" else f"_{theme_name}"
        out_blend = os.path.join(os.path.dirname(os.path.abspath(__file__)), f"aamf_demo{suffix}.blend")
    bpy.ops.wm.save_as_mainfile(filepath=out_blend)
    print(f"Saved Blender project ({theme_name}): {out_blend}")


if __name__ == "__main__":
    args = parse_cli_args()
    build_scene(theme_name=args.theme, out_blend=args.out)
