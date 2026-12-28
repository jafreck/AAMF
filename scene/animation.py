from typing import Any, Iterable, Sequence
import bpy
from mathutils import Vector

from scene.theme import SceneContext, hex_rgba
from scene.timeline import FRAME_START


def clear_scene() -> None:
    bpy.ops.wm.read_factory_settings(use_empty=True)


def iter_fcurves(action: Any) -> list[Any]:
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


def smooth_all_keyframes(interp: str = "BEZIER") -> None:
    for action in bpy.data.actions:
        for fc in iter_fcurves(action):
            for kp in fc.keyframe_points:
                if kp.interpolation not in ("CONSTANT", "LINEAR"):
                    kp.interpolation = interp
                    kp.handle_left_type = "AUTO_CLAMPED"
                    kp.handle_right_type = "AUTO_CLAMPED"


def set_linear_fcurves(id_block: Any) -> None:
    ad = getattr(id_block, "animation_data", None)
    if not ad or not ad.action:
        return
    for fc in iter_fcurves(ad.action):
        for kp in fc.keyframe_points:
            kp.interpolation = "LINEAR"


def key_mat_alpha(mat: Any, frame: int, alpha: float) -> None:
    if alpha < 0.999:
        mat.surface_render_method = "BLENDED"
    mix = mat.node_tree.nodes["AlphaMix"]
    mix.inputs["Fac"].default_value = alpha
    mix.inputs["Fac"].keyframe_insert("default_value", frame=frame)


def key_alpha_track(mats: Any | Sequence[Any], keys: Sequence[tuple[int, float]]) -> None:
    mat_list = mats if isinstance(mats, (list, tuple)) else (mats,)
    for mat in mat_list:
        for frame, alpha in keys:
            key_mat_alpha(mat, frame, alpha)


def key_emit_color(
    ctx: SceneContext,
    mat: Any,
    frame: int,
    color: str,
    strength: float | None = None,
) -> None:
    hex_code = ctx.palette.resolve(color)
    node = mat.node_tree.nodes["Emit"]
    node.inputs["Color"].default_value = hex_rgba(hex_code, 1.0)
    node.inputs["Color"].keyframe_insert("default_value", frame=frame)
    if strength is not None:
        node.inputs["Strength"].default_value = ctx.theme.resolve_emit_strength(strength)
        node.inputs["Strength"].keyframe_insert("default_value", frame=frame)


def key_color_track(
    ctx: SceneContext,
    mats: Any | Sequence[Any],
    keys: Sequence[tuple[int, str, float | None]],
) -> None:
    mat_list = mats if isinstance(mats, (list, tuple)) else (mats,)
    for mat in mat_list:
        for frame, color, strength in keys:
            key_emit_color(ctx, mat, frame, color, strength)


def key_visibility(obj: Any, f_on: int, f_off: int | None = None) -> None:
    if f_on > FRAME_START:
        obj.hide_render = True
        obj.hide_viewport = True
        obj.keyframe_insert("hide_render", frame=f_on - 1)
        obj.keyframe_insert("hide_viewport", frame=f_on - 1)
    obj.hide_render = False
    obj.hide_viewport = False
    obj.keyframe_insert("hide_render", frame=f_on)
    obj.keyframe_insert("hide_viewport", frame=f_on)
    if f_off is not None:
        obj.hide_render = True
        obj.hide_viewport = True
        obj.keyframe_insert("hide_render", frame=f_off)
        obj.keyframe_insert("hide_viewport", frame=f_off)


def key_visibility_all(objs: Iterable[Any], f_on: int, f_off: int | None = None) -> None:
    for obj in objs:
        key_visibility(obj, f_on, f_off)


def key_pop_scale(
    obj: Any,
    f_start: int,
    f_end: int,
    target: tuple[float, float, float] = (1.0, 1.0, 1.0),
    overshoot: float = 1.08,
) -> None:
    mid = int(f_start + (f_end - f_start) * 0.72)
    obj.scale = (0.001, 0.001, 0.001)
    obj.keyframe_insert("scale", frame=f_start)
    obj.scale = (target[0] * overshoot, target[1] * overshoot, target[2] * overshoot)
    obj.keyframe_insert("scale", frame=mid)
    obj.scale = target
    obj.keyframe_insert("scale", frame=f_end)


def key_scale_track(obj: Any, keys: Sequence[tuple[int, tuple[float, float, float]]]) -> None:
    for frame, scale in keys:
        obj.scale = scale
        obj.keyframe_insert("scale", frame=frame)


def key_location_track(obj: Any, keys: Sequence[tuple[int, tuple[float, float, float]]]) -> None:
    for frame, loc in keys:
        obj.location = loc
        obj.keyframe_insert("location", frame=frame)


def key_bounce_z(
    obj: Any,
    xy: tuple[float, float],
    base_z: float,
    peak_z: float,
    f_start: int,
    f_peak: int,
    f_end: int,
) -> None:
    key_location_track(
        obj,
        (
            (f_start, (xy[0], xy[1], base_z)),
            (f_peak, (xy[0], xy[1], peak_z)),
            (f_end, (xy[0], xy[1], base_z)),
        ),
    )


def eval_cubic(p0: Vector, p1: Vector, p2: Vector, p3: Vector, t: float) -> Vector:
    u = 1.0 - t
    return (
        p0 * (u ** 3)
        + p1 * (3.0 * (u ** 2) * t)
        + p2 * (3.0 * u * (t ** 2))
        + p3 * (t ** 3)
    )


def eval_cubic_tangent(p0: Vector, p1: Vector, p2: Vector, p3: Vector, t: float) -> Vector:
    u = 1.0 - t
    v = (
        (p1 - p0) * (3.0 * u * u)
        + (p2 - p1) * (6.0 * u * t)
        + (p3 - p2) * (3.0 * t * t)
    )
    if v.length < 1e-6:
        return Vector((1.0, 0.0, 0.0))
    return v.normalized()


def animate_along_cubic(
    obj: Any,
    p0: Vector,
    p1: Vector,
    p2: Vector,
    p3: Vector,
    f_start: int,
    f_end: int,
    steps: int | None = None,
    z_offset: float = 0.0,
) -> None:
    step_count = steps if steps is not None else max(8, int((f_end - f_start) / 2))
    for i in range(step_count + 1):
        t = i / step_count
        eased = t * t * (3.0 - 2.0 * t)
        frame = int(round(f_start + (f_end - f_start) * t))
        pt = eval_cubic(p0, p1, p2, p3, eased)
        obj.location = (pt.x, pt.y, pt.z + z_offset)
        obj.keyframe_insert("location", frame=frame)
