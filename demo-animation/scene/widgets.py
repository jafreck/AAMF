from dataclasses import dataclass
import math
from typing import Any, Sequence
from mathutils import Euler, Vector

from scene.animation import (
    eval_cubic_tangent,
    key_alpha_track,
    key_color_track,
    key_pop_scale,
    key_visibility,
    key_visibility_all,
    set_linear_fcurves,
)
from scene.geometry import (
    animate_pulse_along_cubic,
    create_arrowhead,
    create_bezier_edge,
    create_diamond,
    create_disc,
    create_ring,
    create_rounded_frame,
    create_rounded_slab,
    create_text,
    make_empty,
)
from scene.theme import SceneContext


@dataclass(frozen=True)
class PillStyle:
    width: float
    height: float
    radius: float
    slab_depth: float
    rim_tube: float
    rim_dz: float
    dot_radius: float
    dot_depth: float
    dot_dx: float
    dot_dz: float
    dot_segs: int
    txt_size: float
    txt_dx: float
    txt_dz: float
    bg_color: str = "card_dark"
    init_rim_strength: float = 1.0
    init_dot_strength: float = 1.0
    init_txt_strength: float = 1.0


@dataclass(frozen=True)
class StatusPill:
    bg: Any
    rim: Any
    dot: Any
    text: Any
    rim_mat: Any
    dot_mat: Any
    txt_mat: Any

    @property
    def objects(self) -> tuple[Any, Any, Any, Any]:
        return (self.bg, self.rim, self.dot, self.text)


def create_status_pill(
    ctx: SceneContext,
    name_prefix: str,
    label: str,
    style: PillStyle,
    col: Any,
    location: tuple[float, float, float],
    parent: Any = None,
) -> StatusPill:
    x, y, z = location
    bg_mat = ctx.static_emissive_mat(style.bg_color, strength=0.95)
    rim_mat = ctx.animated_emissive_mat(f"{name_prefix}_RimMat", "card_border", strength=style.init_rim_strength)
    dot_mat = ctx.animated_emissive_mat(f"{name_prefix}_DotMat", "card_border", strength=style.init_dot_strength)
    txt_mat = ctx.animated_emissive_mat(f"{name_prefix}_TxtMat", "muted", strength=style.init_txt_strength)

    bg = create_rounded_slab(
        ctx,
        f"{name_prefix}_Bg",
        style.width,
        style.height,
        style.radius,
        style.slab_depth,
        col,
        bg_mat,
        (x, y, z),
        bevel_w=0.0,
        parent=parent,
    )
    rim = create_rounded_frame(
        f"{name_prefix}_Rim",
        style.width,
        style.height,
        style.radius,
        style.rim_tube,
        col,
        rim_mat,
        (x, y, z + style.rim_dz),
        parent=parent,
    )
    dot = create_disc(
        ctx,
        f"{name_prefix}_Dot",
        style.dot_radius,
        style.dot_depth,
        col,
        dot_mat,
        (x + style.dot_dx, y, z + style.dot_dz),
        segs=style.dot_segs,
        parent=parent,
    )
    text = create_text(
        ctx,
        f"{name_prefix}_Txt",
        label,
        style.txt_size,
        "bold",
        col,
        txt_mat,
        (x + style.txt_dx, y, z + style.txt_dz),
        align_x="LEFT",
        align_y="CENTER",
        parent=parent,
    )
    return StatusPill(bg=bg, rim=rim, dot=dot, text=text, rim_mat=rim_mat, dot_mat=dot_mat, txt_mat=txt_mat)


def animate_verify_pill(
    ctx: SceneContext,
    pill: StatusPill,
    f_start: int,
    f_end: int,
    *,
    done_rim_strength: float = 1.85,
    done_txt_strength: float = 1.45,
) -> None:
    key_color_track(
        ctx,
        (pill.rim_mat, pill.dot_mat),
        (
            (max(1, f_start - 2), "card_border", 1.0),
            (f_start + 2, "running", 2.0),
            (f_end - 1, "running", 2.0),
            (f_end + 3, "done", done_rim_strength),
        ),
    )
    key_color_track(
        ctx,
        pill.txt_mat,
        (
            (max(1, f_start - 2), "muted", 1.0),
            (f_start + 2, "fg", 1.15),
            (f_end + 3, "done", done_txt_strength),
        ),
    )


@dataclass(frozen=True)
class ProgressBar:
    track: Any
    pivot: Any
    fill: Any
    mat: Any


def create_progress_bar(
    ctx: SceneContext,
    name_prefix: str,
    width: float,
    track_h: float,
    track_r: float,
    fill_h: float,
    fill_r: float,
    depth: float,
    col: Any,
    track_mat: Any,
    fill_mat: Any,
    location: tuple[float, float, float],
    fill_dz: float,
    parent: Any = None,
) -> ProgressBar:
    x, y, z = location
    track = create_rounded_slab(
        ctx,
        f"{name_prefix}_Track",
        width,
        track_h,
        track_r,
        depth,
        col,
        track_mat,
        (x, y, z),
        bevel_w=0.0,
        parent=parent,
    )
    pivot = make_empty(f"{name_prefix}_Pivot", col, (x - width * 0.5, y, z + fill_dz), parent=parent)
    fill = create_rounded_slab(
        ctx,
        f"{name_prefix}_Fill",
        width,
        fill_h,
        fill_r,
        depth,
        col,
        fill_mat,
        (width * 0.5, 0.0, 0.0),
        bevel_w=0.0,
        parent=pivot,
    )
    return ProgressBar(track=track, pivot=pivot, fill=fill, mat=fill_mat)


@dataclass(frozen=True)
class FileCardStyle:
    width: float
    height: float
    radius: float
    depth: float
    rim_tube: float
    rim_z: float
    label_pos: tuple[float, float, float]
    label_size: float
    line_widths: tuple[float, ...]
    line_x0: float
    line_y0: float
    line_dy: float
    line_h: float
    line_r: float
    line_depth: float
    line_z: float


def create_file_card(
    ctx: SceneContext,
    name_prefix: str,
    filename: str,
    style: FileCardStyle,
    col: Any,
    body_mat: Any,
    rim_mat: Any,
    hi_line_mat: Any,
    line_mat: Any,
    label_mat: Any,
    location: tuple[float, float, float],
    parent: Any = None,
) -> Any:
    root = make_empty(name_prefix, col, location, parent=parent)
    create_rounded_slab(
        ctx,
        f"{name_prefix}_Card",
        style.width,
        style.height,
        style.radius,
        style.depth,
        col,
        body_mat,
        (0.0, 0.0, 0.0),
        parent=root,
    )
    create_rounded_frame(
        f"{name_prefix}_Rim",
        style.width,
        style.height,
        style.radius,
        style.rim_tube,
        col,
        rim_mat,
        (0.0, 0.0, style.rim_z),
        parent=root,
    )
    create_text(
        ctx,
        f"{name_prefix}_Lbl",
        filename,
        style.label_size,
        "mono",
        col,
        label_mat,
        style.label_pos,
        align_x="LEFT",
        align_y="CENTER",
        parent=root,
    )
    for li, lw in enumerate(style.line_widths):
        ly = style.line_y0 - li * style.line_dy
        lmat = hi_line_mat if li == 0 else line_mat
        create_rounded_slab(
            ctx,
            f"{name_prefix}_Line_{li}",
            lw,
            style.line_h,
            style.line_r,
            style.line_depth,
            col,
            lmat,
            (style.line_x0 + lw * 0.5, ly, style.line_z),
            bevel_w=0.0,
            parent=root,
        )
    return root


@dataclass(frozen=True)
class PulseSpec:
    name: str
    f_start: int
    f_end: int
    radius: float
    color: str
    strength: float = 3.4


def create_animated_edge(
    ctx: SceneContext,
    name_prefix: str,
    p0: Vector,
    p1: Vector,
    p2: Vector,
    p3: Vector,
    radius: float,
    col: Any,
    mat: Any,
    *,
    res: int = 24,
    parent: Any = None,
    draw_window: tuple[int, int] | None = None,
    visible_window: tuple[int, int | None] | None = None,
    arrow_size: float | None = None,
    arrow_tip_offset: float | Vector = 0.0,
    arrow_pop: tuple[int, int, float] | None = None,
    arrow_visible_window: tuple[int, int | None] | None = None,
    color_track: Sequence[tuple[int, str, float | None]] = (),
    alpha_track: Sequence[tuple[int, float]] = (),
    pulses: Sequence[PulseSpec] = (),
) -> tuple[Any, Any | None]:
    edge = create_bezier_edge(f"{name_prefix}_Edge", p0, p1, p2, p3, radius, col, mat, res=res, parent=parent)
    if draw_window is not None:
        f_draw0, f_draw1 = draw_window
        edge.data.bevel_factor_end = 0.0
        edge.data.keyframe_insert("bevel_factor_end", frame=f_draw0)
        edge.data.bevel_factor_end = 1.0
        edge.data.keyframe_insert("bevel_factor_end", frame=f_draw1)
    if visible_window is not None:
        key_visibility(edge, visible_window[0], visible_window[1])

    arrow = None
    if arrow_size is not None:
        tang = eval_cubic_tangent(p0, p1, p2, p3, 1.0)
        tip = p3 + (arrow_tip_offset if isinstance(arrow_tip_offset, Vector) else tang * arrow_tip_offset)
        arrow = create_arrowhead(ctx, f"{name_prefix}_Arrow", tip, tang, arrow_size, col, mat, parent=parent)
        if arrow_pop is not None:
            key_pop_scale(arrow, arrow_pop[0], arrow_pop[1], overshoot=arrow_pop[2])
        if arrow_visible_window is not None:
            key_visibility(arrow, arrow_visible_window[0], arrow_visible_window[1])

    if color_track:
        key_color_track(ctx, mat, color_track)
    if alpha_track:
        key_alpha_track(mat, alpha_track)

    for pulse in pulses:
        animate_pulse_along_cubic(
            ctx,
            pulse.name,
            p0,
            p1,
            p2,
            p3,
            pulse.f_start,
            pulse.f_end,
            pulse.radius,
            pulse.color,
            col,
            strength=pulse.strength,
            parent=parent,
        )

    return edge, arrow


def create_agent_orb(
    ctx: SceneContext,
    name: str,
    color: str,
    col: Any,
    scale_s: float = 1.0,
    parent: Any = None,
) -> Any:
    root = make_empty(name, col, parent=parent)
    core_mat = ctx.static_emissive_mat(color, strength=3.2)
    ring_mat = ctx.static_emissive_mat(color, strength=2.2)
    create_diamond(ctx, f"{name}_Core", 0.13 * scale_s, col, core_mat, (0.0, 0.0, 0.0), parent=root)
    r1 = create_ring(f"{name}_Ring1", 0.24 * scale_s, 0.017 * scale_s, col, ring_mat, (0.0, 0.0, 0.0), parent=root)
    r1.rotation_euler = Euler((math.radians(52), 0.0, 0.0), "XYZ")
    r2 = create_ring(f"{name}_Ring2", 0.21 * scale_s, 0.013 * scale_s, col, ring_mat, (0.0, 0.0, 0.0), parent=root)
    r2.rotation_euler = Euler((math.radians(-52), math.radians(30), 0.0), "XYZ")

    for ring_obj, speed in ((r1, 18), (r2, -14)):
        ring_obj.rotation_euler.z = 0.0
        ring_obj.keyframe_insert("rotation_euler", index=2, frame=480)
        ring_obj.rotation_euler.z = math.pi * 2.0 * speed
        ring_obj.keyframe_insert("rotation_euler", index=2, frame=1080)
        set_linear_fcurves(ring_obj)
    return root


def add_hud_caption(
    ctx: SceneContext,
    hud_root: Any,
    col: Any,
    name_prefix: str,
    title: str,
    subtitle: str,
    bar_color: str,
    alpha_keys: Sequence[tuple[int, float]],
    vis_window: tuple[int, int | None],
    *,
    hud_w: float,
    cap_y: float,
    title_color: str = "fg",
    sub_color: str = "muted",
    title_size: float = 0.142,
    title_strength: float = 1.25,
    bar_strength: float = 1.6,
    bar_color_track: Sequence[tuple[int, str, float | None]] = (),
) -> None:
    title_mat = ctx.animated_emissive_mat(f"{name_prefix}_TitleMat", title_color, strength=title_strength, alpha=0.0)
    sub_mat = ctx.animated_emissive_mat(f"{name_prefix}_SubMat", sub_color, strength=1.05, alpha=0.0)
    bar_mat = ctx.animated_emissive_mat(f"{name_prefix}_BarMat", bar_color, strength=bar_strength, alpha=0.0)
    if bar_color_track:
        key_color_track(ctx, bar_mat, bar_color_track)

    bar = create_rounded_slab(
        ctx,
        f"{name_prefix}_Bar",
        0.032,
        0.235,
        0.015,
        0.004,
        col,
        bar_mat,
        (-hud_w * 0.450, cap_y - 0.005, 0.0),
        bevel_w=0.0,
        parent=hud_root,
    )
    title_obj = create_text(
        ctx,
        f"{name_prefix}_Title",
        title,
        title_size,
        "bold",
        col,
        title_mat,
        (-hud_w * 0.422, cap_y + 0.056, 0.0),
        align_x="LEFT",
        align_y="CENTER",
        parent=hud_root,
    )
    sub_obj = create_text(
        ctx,
        f"{name_prefix}_Sub",
        subtitle,
        0.090,
        "regular",
        col,
        sub_mat,
        (-hud_w * 0.422, cap_y - 0.068, 0.0),
        align_x="LEFT",
        align_y="CENTER",
        parent=hud_root,
    )

    key_alpha_track((title_mat, sub_mat, bar_mat), alpha_keys)
    key_visibility_all((bar, title_obj, sub_obj), vis_window[0], vis_window[1])
