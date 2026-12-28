import math
from typing import Any
import bpy
import bmesh
from mathutils import Vector

from scene.animation import animate_along_cubic, key_alpha_track, key_visibility
from scene.theme import SceneContext


def link_obj(obj: Any, col: Any, parent: Any = None) -> Any:
    for existing in list(obj.users_collection):
        existing.objects.unlink(obj)
    col.objects.link(obj)
    if parent is not None:
        obj.parent = parent
    return obj


def make_empty(
    name: str,
    col: Any,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    parent: Any = None,
) -> Any:
    obj = bpy.data.objects.new(name, None)
    obj.location = location
    return link_obj(obj, col, parent)


def _bind_object_material(obj: Any, mat: Any) -> None:
    obj.material_slots[0].link = "OBJECT"
    obj.material_slots[0].material = mat


def rounded_rect_points(w: float, h: float, r: float, segs: int = 8) -> list[tuple[float, float]]:
    r = min(r, w * 0.48, h * 0.48)
    hw, hh = w * 0.5, h * 0.5
    corners = (
        (hw - r, hh - r, 0.0, math.pi * 0.5),
        (-hw + r, hh - r, math.pi * 0.5, math.pi),
        (-hw + r, -hh + r, math.pi, math.pi * 1.5),
        (hw - r, -hh + r, math.pi * 1.5, math.pi * 2.0),
    )
    pts = []
    for cx, cy, a0, a1 in corners:
        for i in range(segs + 1):
            a = a0 + (a1 - a0) * (i / segs)
            pts.append((cx + math.cos(a) * r, cy + math.sin(a) * r))
    return pts


def create_rounded_slab(
    ctx: SceneContext,
    name: str,
    w: float,
    h: float,
    r: float,
    depth: float,
    col: Any,
    mat: Any,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    bevel_w: float = 0.014,
    parent: Any = None,
) -> Any:
    def _build() -> Any:
        pts = rounded_rect_points(w, h, r, segs=6)
        bm = bmesh.new()
        verts = [bm.verts.new((x, y, -depth * 0.5)) for x, y in pts]
        face = bm.faces.new(verts)
        ret = bmesh.ops.extrude_face_region(bm, geom=[face])
        ext_verts = [g for g in ret["geom"] if isinstance(g, bmesh.types.BMVert)]
        bmesh.ops.translate(bm, verts=ext_verts, vec=(0.0, 0.0, depth))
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
        mesh = bpy.data.meshes.new(f"{name}_Mesh")
        bm.to_mesh(mesh)
        bm.free()
        for poly in mesh.polygons:
            poly.use_smooth = True
        return mesh

    mesh = ctx.shared_mesh(("slab", w, h, r, depth, bevel_w), f"SlabMesh_{w}_{h}", _build)
    obj = bpy.data.objects.new(name, mesh)
    obj.location = location
    _bind_object_material(obj, mat)
    return link_obj(obj, col, parent)


def create_rounded_frame(
    name: str,
    w: float,
    h: float,
    r: float,
    tube_r: float,
    col: Any,
    mat: Any,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    parent: Any = None,
) -> Any:
    pts = rounded_rect_points(w, h, r, segs=6)
    cd = bpy.data.curves.new(f"{name}_Curve", "CURVE")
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
    return link_obj(obj, col, parent)


def create_disc(
    ctx: SceneContext,
    name: str,
    radius: float,
    depth: float,
    col: Any,
    mat: Any,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    segs: int = 36,
    parent: Any = None,
) -> Any:
    def _build() -> Any:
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
        bmesh.ops.bevel(
            bm,
            geom=list(bm.edges),
            offset=min(0.012, depth * 0.35),
            segments=2,
            affect="EDGES",
            clamp_overlap=True,
        )
        mesh = bpy.data.meshes.new(f"{name}_Mesh")
        bm.to_mesh(mesh)
        bm.free()
        for poly in mesh.polygons:
            poly.use_smooth = True
        return mesh

    mesh = ctx.shared_mesh(("disc", radius, depth, segs), f"DiscMesh_{radius}_{segs}", _build)
    obj = bpy.data.objects.new(name, mesh)
    obj.location = location
    _bind_object_material(obj, mat)
    return link_obj(obj, col, parent)


def create_ring(
    name: str,
    radius: float,
    tube_r: float,
    col: Any,
    mat: Any,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    segs: int = 48,
    parent: Any = None,
) -> Any:
    cd = bpy.data.curves.new(f"{name}_Curve", "CURVE")
    cd.dimensions = "3D"
    cd.bevel_depth = tube_r
    cd.bevel_resolution = 3
    sp = cd.splines.new("POLY")
    sp.points.add(segs - 1)
    for i in range(segs):
        t = i / segs
        a = math.pi * 0.5 - t * math.pi * 2.0
        sp.points[i].co = (math.cos(a) * radius, math.sin(a) * radius, 0.0, 1.0)
    sp.use_cyclic_u = True
    obj = bpy.data.objects.new(name, cd)
    obj.location = location
    obj.data.materials.append(mat)
    return link_obj(obj, col, parent)


def create_text(
    ctx: SceneContext,
    name: str,
    body: str,
    size: float,
    font_role: str,
    col: Any,
    mat: Any,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    align_x: str = "CENTER",
    align_y: str = "CENTER",
    parent: Any = None,
) -> Any:
    td = bpy.data.curves.new(f"{name}_Txt", "FONT")
    td.body = body
    td.size = size
    td.align_x = align_x
    td.align_y = align_y
    font = ctx.fonts.get(font_role)
    if font:
        td.font = font
        if ctx.theme.is_light and font_role == "mono":
            td.offset = 0.0022
    obj = bpy.data.objects.new(name, td)
    obj.location = location
    obj.data.materials.append(mat)
    return link_obj(obj, col, parent)


def create_bezier_edge(
    name: str,
    p0: Vector,
    p1: Vector,
    p2: Vector,
    p3: Vector,
    radius: float,
    col: Any,
    mat: Any,
    res: int = 24,
    parent: Any = None,
) -> Any:
    cd = bpy.data.curves.new(f"{name}_Curve", "CURVE")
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
    return link_obj(obj, col, parent)


def create_arrowhead(
    ctx: SceneContext,
    name: str,
    tip_pos: Vector,
    direction: Vector,
    size: float,
    col: Any,
    mat: Any,
    parent: Any = None,
) -> Any:
    def _build() -> Any:
        bm = bmesh.new()
        bmesh.ops.create_cone(
            bm,
            cap_ends=True,
            cap_tris=False,
            segments=16,
            radius1=size * 0.55,
            radius2=0.0,
            depth=size * 1.45,
        )
        mesh = bpy.data.meshes.new(f"{name}_Mesh")
        bm.to_mesh(mesh)
        bm.free()
        return mesh

    mesh = ctx.shared_mesh(("arrowhead", size), f"ArrowheadMesh_{size}", _build)
    obj = bpy.data.objects.new(name, mesh)
    d = direction.normalized()
    obj.rotation_mode = "QUATERNION"
    obj.rotation_quaternion = Vector((0.0, 0.0, 1.0)).rotation_difference(d)
    obj.location = tip_pos - d * (size * 0.65)
    _bind_object_material(obj, mat)
    return link_obj(obj, col, parent)


def create_checkmark(
    name: str,
    scale_s: float,
    col: Any,
    mat: Any,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    parent: Any = None,
) -> Any:
    cd = bpy.data.curves.new(f"{name}_Curve", "CURVE")
    cd.dimensions = "3D"
    cd.bevel_depth = 0.022 * scale_s
    cd.bevel_resolution = 3
    sp = cd.splines.new("POLY")
    pts = (
        (-0.11 * scale_s, 0.005 * scale_s, 0.0),
        (-0.03 * scale_s, -0.08 * scale_s, 0.0),
        (0.12 * scale_s, 0.095 * scale_s, 0.0),
    )
    sp.points.add(len(pts) - 1)
    for i, p in enumerate(pts):
        sp.points[i].co = (p[0], p[1], p[2], 1.0)
    obj = bpy.data.objects.new(name, cd)
    obj.location = location
    obj.data.materials.append(mat)
    return link_obj(obj, col, parent)


def create_cross_mark(
    name: str,
    scale_s: float,
    col: Any,
    mat: Any,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    parent: Any = None,
) -> Any:
    cd = bpy.data.curves.new(f"{name}_Curve", "CURVE")
    cd.dimensions = "3D"
    cd.bevel_depth = 0.02 * scale_s
    cd.bevel_resolution = 3
    s = 0.08 * scale_s
    for a, b in (((-s, -s, 0.0), (s, s, 0.0)), ((-s, s, 0.0), (s, -s, 0.0))):
        sp = cd.splines.new("POLY")
        sp.points.add(1)
        sp.points[0].co = (*a, 1.0)
        sp.points[1].co = (*b, 1.0)
    obj = bpy.data.objects.new(name, cd)
    obj.location = location
    obj.data.materials.append(mat)
    return link_obj(obj, col, parent)


def create_diamond(
    ctx: SceneContext,
    name: str,
    radius: float,
    col: Any,
    mat: Any,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    parent: Any = None,
) -> Any:
    def _build() -> Any:
        bm = bmesh.new()
        bmesh.ops.create_icosphere(bm, subdivisions=1, radius=radius)
        for v in bm.verts:
            v.co.z *= 0.65
        mesh = bpy.data.meshes.new(f"{name}_Mesh")
        bm.to_mesh(mesh)
        bm.free()
        return mesh

    mesh = ctx.shared_mesh(("diamond", radius), f"DiamondMesh_{radius}", _build)
    obj = bpy.data.objects.new(name, mesh)
    obj.location = location
    _bind_object_material(obj, mat)
    return link_obj(obj, col, parent)


def create_shield(
    name: str,
    scale_s: float,
    col: Any,
    mat: Any,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    parent: Any = None,
) -> Any:
    cd = bpy.data.curves.new(f"{name}_Curve", "CURVE")
    cd.dimensions = "3D"
    cd.bevel_depth = 0.024 * scale_s
    cd.bevel_resolution = 3
    pts = (
        (0.0, 0.34),
        (0.28, 0.23),
        (0.26, -0.04),
        (0.16, -0.22),
        (0.0, -0.34),
        (-0.16, -0.22),
        (-0.26, -0.04),
        (-0.28, 0.23),
    )
    sp = cd.splines.new("POLY")
    sp.points.add(len(pts) - 1)
    for i, (x, y) in enumerate(pts):
        sp.points[i].co = (x * scale_s, y * scale_s, 0.0, 1.0)
    sp.use_cyclic_u = True
    obj = bpy.data.objects.new(name, cd)
    obj.location = location
    obj.data.materials.append(mat)
    return link_obj(obj, col, parent)


def animate_pulse_along_cubic(
    ctx: SceneContext,
    name: str,
    p0: Vector,
    p1: Vector,
    p2: Vector,
    p3: Vector,
    f_start: int,
    f_end: int,
    radius: float,
    color: str,
    col: Any,
    strength: float = 3.4,
    parent: Any = None,
) -> Any:
    mat = ctx.animated_emissive_mat(f"{name}_Mat", color, strength=strength, alpha=0.0)

    def _build() -> Any:
        bm = bmesh.new()
        bmesh.ops.create_uvsphere(bm, u_segments=16, v_segments=12, radius=radius)
        mesh = bpy.data.meshes.new(f"{name}_Mesh")
        bm.to_mesh(mesh)
        bm.free()
        for poly in mesh.polygons:
            poly.use_smooth = True
        return mesh

    mesh = ctx.shared_mesh(("pulse_sphere", radius), f"PulseMesh_{radius}", _build)
    obj = bpy.data.objects.new(name, mesh)
    _bind_object_material(obj, mat)
    link_obj(obj, col, parent)

    animate_along_cubic(obj, p0, p1, p2, p3, f_start, f_end)
    key_alpha_track(
        mat,
        (
            (max(1, f_start - 1), 0.0),
            (f_start + 2, 1.0),
            (max(f_start + 3, f_end - 3), 1.0),
            (f_end + 1, 0.0),
        ),
    )
    key_visibility(obj, max(1, f_start - 1), f_end + 2)
    return obj
