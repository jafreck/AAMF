from dataclasses import dataclass
from typing import Sequence
from mathutils import Vector

from scene.animation import (
    key_alpha_track,
    key_bounce_z,
    key_color_track,
    key_location_track,
    key_pop_scale,
    key_scale_track,
    key_visibility,
    key_visibility_all,
)
from scene.geometry import (
    create_checkmark,
    create_ring,
    create_rounded_frame,
    create_rounded_slab,
    create_text,
    make_empty,
)
from scene.theme import SceneContext
from scene.widgets import (
    PillStyle,
    PulseSpec,
    animate_verify_pill,
    create_agent_orb,
    create_animated_edge,
    create_progress_bar,
    create_status_pill,
)


@dataclass(frozen=True)
class UnitSpec:
    uid: str
    label: str
    stage2_xy: tuple[float, float]
    dag_xy: tuple[float, float]
    rw_start: int
    rw_end: int
    build_end: int
    test_end: int


UNITS_SPEC: tuple[UnitSpec, ...] = (
    UnitSpec("types", "types", (7.50, 0.75), (11.1, 1.05), 492, 534, 541, 548),
    UnitSpec("io", "io", (7.50, -0.75), (11.1, -1.05), 496, 538, 545, 552),
    UnitSpec("parser", "parser", (9.65, 0.88), (13.4, 1.05), 558, 598, 605, 612),
    UnitSpec("store", "store", (9.65, -0.02), (13.4, -1.05), 562, 602, 609, 616),
    UnitSpec("engine", "engine", (9.65, -0.92), (15.7, 0.00), 620, 780, 792, 804),
    UnitSpec("cli", "cli", (11.75, 0.00), (18.0, 0.00), 844, 874, 881, 888),
)

UNIT_VERIFY_PILL_STYLE = PillStyle(
    width=0.67,
    height=0.23,
    radius=0.105,
    slab_depth=0.012,
    rim_tube=0.012,
    rim_dz=0.007,
    dot_radius=0.038,
    dot_depth=0.012,
    dot_dx=-0.235,
    dot_dz=0.009,
    dot_segs=16,
    txt_size=0.115,
    txt_dx=-0.155,
    txt_dz=0.013,
)


def build_stage_dag(ctx: SceneContext, units: Sequence[UnitSpec]) -> None:
    col = ctx.collection("04_Stage3_4_DAG")

    dag_header_mat = ctx.animated_emissive_mat("DagHeaderMat", "fg", strength=1.15, alpha=0.0)
    dag_header = create_text(ctx, "Stage3_DagHeader", "UNIT DEPENDENCY DAG", 0.26, "bold", col, dag_header_mat, (14.55, 2.04, 0.02))
    key_alpha_track(dag_header_mat, ((380, 0.0), (400, 1.0)))
    key_visibility(dag_header, 380, None)

    for li, lx in enumerate((11.1, 13.4, 15.7, 18.0)):
        l_bg_mat = ctx.animated_emissive_mat(f"LayerBand_{li}", "band_tint", strength=0.5, alpha=0.0)
        l_lbl_mat = ctx.animated_emissive_mat(f"LayerLbl_{li}", "muted", strength=1.0, alpha=0.0)
        band = create_rounded_slab(ctx, f"LayerBand_{li}", 1.96, 3.35, 0.14, 0.015, col, l_bg_mat, (lx, 0.0, -0.06), bevel_w=0.0)
        llbl = create_text(ctx, f"LayerLbl_{li}", f"L{li + 1}", 0.18, "mono", col, l_lbl_mat, (lx, -1.84, 0.02))
        f_in = 382 + li * 6
        key_alpha_track(l_bg_mat, ((f_in, 0.0), (f_in + 16, ctx.theme.band_alpha)))
        key_alpha_track(l_lbl_mat, ((f_in, 0.0), (f_in + 16, 0.88)))
        key_visibility_all((band, llbl), f_in, None)

    unit_body_mat = ctx.card_mat("card_bg", roughness=0.40, metallic=0.08)
    unit_txt_mat = ctx.static_emissive_mat("fg", strength=1.2)
    unit_track_mat = ctx.static_emissive_mat("card_dark", strength=0.9)
    unit_check_mat = ctx.static_emissive_mat("done", strength=2.2)

    for idx, unit in enumerate(units):
        u_root = make_empty(f"Unit_{unit.uid}", col)
        rim_mat = ctx.animated_emissive_mat(f"UnitRim_{unit.uid}", "accent", strength=1.6)
        prog_mat = ctx.animated_emissive_mat(f"UnitProg_{unit.uid}", "running", strength=2.0)

        create_rounded_slab(ctx, f"UnitSlab_{unit.uid}", 1.66, 0.96, 0.12, 0.10, col, unit_body_mat, (0.0, 0.0, 0.0), parent=u_root)
        create_rounded_frame(f"UnitRim_{unit.uid}", 1.66, 0.96, 0.12, 0.019, col, rim_mat, (0.0, 0.0, 0.055), parent=u_root)
        create_ring(f"UnitIcon_{unit.uid}", 0.11, 0.017, col, rim_mat, (-0.56, 0.21, 0.06), parent=u_root)
        create_text(
            ctx,
            f"UnitLbl_{unit.uid}",
            unit.label,
            0.21,
            "mono",
            col,
            unit_txt_mat,
            (-0.36, 0.21, 0.062),
            align_x="LEFT",
            align_y="CENTER",
            parent=u_root,
        )

        prog = create_progress_bar(
            ctx,
            f"UnitProg_{unit.uid}",
            1.34,
            0.072,
            0.032,
            0.066,
            0.030,
            0.016,
            col,
            unit_track_mat,
            prog_mat,
            (0.0, -0.04, 0.054),
            fill_dz=0.010,
            parent=u_root,
        )

        for v_label, vx, vf0, vf1 in (
            ("BUILD", -0.365, unit.rw_end, unit.build_end),
            ("TEST", 0.365, unit.build_end, unit.test_end),
        ):
            pill = create_status_pill(
                ctx,
                f"UnitVer_{unit.uid}_{v_label}",
                v_label,
                UNIT_VERIFY_PILL_STYLE,
                col,
                (vx, -0.28, 0.055),
                parent=u_root,
            )
            animate_verify_pill(ctx, pill, vf0, vf1, done_rim_strength=1.85, done_txt_strength=1.45)

        chk = create_checkmark(f"UnitCheck_{unit.uid}", 0.92, col, unit_check_mat, (0.60, 0.22, 0.072), parent=u_root)

        f_birth = 248 + idx * 8
        f_glide = 360 + idx * 4
        f_snap = 404 + idx * 4
        s2_scale = (0.78, 0.78, 0.78)
        key_location_track(
            u_root,
            (
                (f_birth, (unit.stage2_xy[0], unit.stage2_xy[1], 0.05)),
                (f_glide, (unit.stage2_xy[0], unit.stage2_xy[1], 0.05)),
                (f_snap, (unit.dag_xy[0], unit.dag_xy[1], 0.05)),
            ),
        )
        key_pop_scale(u_root, f_birth, f_birth + 16, target=s2_scale, overshoot=1.08)
        key_scale_track(u_root, ((f_glide, s2_scale), (f_snap, (1.0, 1.0, 1.0))))
        key_visibility(u_root, f_birth, None)

        key_color_track(
            ctx,
            rim_mat,
            (
                (f_birth, "accent", 1.65),
                (f_snap, "accent", 1.35),
                (unit.rw_start - 4, "card_border", 1.1),
                (unit.rw_start + 4, "running", 2.4),
                (unit.test_end - 2, "running", 2.3),
                (unit.test_end + 5, "done", 1.95),
            ),
        )

        key_scale_track(
            prog.pivot,
            ((1, (0.001, 1.0, 1.0)), (unit.rw_start, (0.001, 1.0, 1.0)), (unit.rw_end, (1.0, 1.0, 1.0))),
        )
        key_visibility(prog.fill, unit.rw_start, None)
        key_color_track(
            ctx,
            prog_mat,
            ((unit.rw_start, "running", 2.1), (unit.rw_end - 2, "running", 2.1), (unit.rw_end + 6, "done", 1.75)),
        )

        key_pop_scale(chk, unit.test_end, unit.test_end + 10, overshoot=1.22)
        key_visibility(chk, unit.test_end, None)

        bounce_f = unit.test_end if unit.uid != "engine" else 832
        key_bounce_z(u_root, unit.dag_xy, 0.05, 0.22, bounce_f - 2, bounce_f + 5, bounce_f + 13)

    dag_edges_spec = (
        ("types", "parser", 418, 548, 0.14, 0.00),
        ("types", "store", 424, 550, -0.14, 0.14),
        ("io", "store", 430, 552, 0.00, -0.14),
        ("parser", "engine", 440, 612, 0.00, 0.16),
        ("store", "engine", 446, 616, 0.00, -0.16),
        ("engine", "cli", 458, 834, 0.00, 0.00),
    )
    unit_dag_pos = {u.uid: Vector((u.dag_xy[0], u.dag_xy[1], 0.05)) for u in units}

    for u_a, u_b, f_draw, f_pulse, dy_a, dy_b in dag_edges_spec:
        pa, pb = unit_dag_pos[u_a], unit_dag_pos[u_b]
        p0 = Vector((pa.x + 0.85, pa.y + dy_a, 0.05))
        p3 = Vector((pb.x - 0.89, pb.y + dy_b, 0.05))
        dx = p3.x - p0.x
        p1 = Vector((p0.x + dx * 0.45, p0.y, 0.05))
        p2 = Vector((p3.x - dx * 0.45, p3.y, 0.05))

        emat = ctx.animated_emissive_mat(f"DagEdgeMat_{u_a}_{u_b}", "accent", strength=1.25)
        create_animated_edge(
            ctx,
            f"DagEdge_{u_a}_{u_b}",
            p0,
            p1,
            p2,
            p3,
            0.020,
            col,
            emat,
            draw_window=(f_draw, f_draw + 16),
            visible_window=(f_draw, None),
            arrow_size=0.125,
            arrow_tip_offset=Vector((0.04, 0.0, 0.0)),
            arrow_pop=(f_draw + 12, f_draw + 19, 1.18),
            arrow_visible_window=(f_draw + 12, None),
            color_track=((f_pulse - 2, "accent", 1.25), (f_pulse + 12, "done", 1.85)),
            pulses=(PulseSpec(f"DagPulse_{u_a}_{u_b}", f_pulse, f_pulse + 14, 0.068, "done", strength=3.5),),
        )


def build_stage_agents(ctx: SceneContext) -> None:
    col = ctx.collection("05_Stage4_Agents")

    agent1 = create_agent_orb(ctx, "AgentOrb_1", "running", col)
    key_location_track(
        agent1,
        (
            (482, (9.6, 1.72, 0.55)),
            (492, (11.1, 1.66, 0.45)),
            (542, (11.1, 1.66, 0.45)),
            (558, (13.4, 1.66, 0.45)),
            (606, (13.4, 1.66, 0.45)),
            (622, (15.7, 0.62, 0.45)),
            (836, (15.7, 0.62, 0.45)),
            (844, (18.0, 0.62, 0.45)),
            (882, (18.0, 0.62, 0.45)),
            (896, (18.6, 1.25, 0.65)),
        ),
    )
    key_pop_scale(agent1, 482, 492, overshoot=1.15)
    key_scale_track(
        agent1,
        (
            (624, (1.0, 1.0, 1.0)),
            (632, (0.001, 0.001, 0.001)),
            (828, (0.001, 0.001, 0.001)),
            (838, (1.0, 1.0, 1.0)),
            (886, (1.0, 1.0, 1.0)),
            (896, (0.001, 0.001, 0.001)),
        ),
    )
    key_visibility(agent1, 482, 898)

    agent2 = create_agent_orb(ctx, "AgentOrb_2", "running", col)
    key_location_track(
        agent2,
        (
            (486, (9.6, -1.72, 0.55)),
            (496, (11.1, -1.66, 0.45)),
            (546, (11.1, -1.66, 0.45)),
            (562, (13.4, -1.66, 0.45)),
            (610, (13.4, -1.66, 0.45)),
            (624, (14.4, -1.92, 0.65)),
        ),
    )
    key_pop_scale(agent2, 486, 496, overshoot=1.15)
    key_scale_track(agent2, ((614, (1.0, 1.0, 1.0)), (624, (0.001, 0.001, 0.001))))
    key_visibility(agent2, 486, 626)
