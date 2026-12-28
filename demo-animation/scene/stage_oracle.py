from mathutils import Vector

from scene.animation import (
    animate_along_cubic,
    key_alpha_track,
    key_bounce_z,
    key_color_track,
    key_location_track,
    key_pop_scale,
    key_scale_track,
    key_visibility,
)
from scene.geometry import (
    create_checkmark,
    create_cross_mark,
    create_disc,
    create_rounded_frame,
    create_rounded_slab,
    create_shield,
    create_text,
    make_empty,
)
from scene.theme import SceneContext
from scene.timeline import TIMELINE
from scene.widgets import FileCardStyle, PulseSpec, create_agent_orb, create_animated_edge, create_file_card


TGT_FILE_CARD_STYLE = FileCardStyle(
    width=1.18,
    height=0.78,
    radius=0.10,
    depth=0.07,
    rim_tube=0.016,
    rim_z=0.04,
    label_pos=(-0.47, 0.22, 0.046),
    label_size=0.155,
    line_widths=(0.74, 0.52, 0.64),
    line_x0=-0.45,
    line_y0=0.03,
    line_dy=0.12,
    line_h=0.05,
    line_r=0.022,
    line_depth=0.014,
    line_z=0.044,
)


def build_stage_oracle(ctx: SceneContext) -> None:
    col = ctx.collection("06_Stage5_Oracle_Repair")
    t0 = TIMELINE.oracle
    tgt_x, tgt_y = 21.35, 0.0
    oracle_x, oracle_y = 26.45, 0.0

    dag_out_p0 = Vector((18.85, 0.0, 0.05))
    dag_out_p3 = Vector((19.78, 0.0, 0.05))
    dag_out_p1 = Vector((19.15, 0.0, 0.05))
    dag_out_p2 = Vector((19.48, 0.0, 0.05))
    create_animated_edge(
        ctx,
        "DagToTarget",
        dag_out_p0,
        dag_out_p1,
        dag_out_p2,
        dag_out_p3,
        0.024,
        col,
        ctx.static_emissive_mat("done", strength=1.9),
        draw_window=(t0 - 4, t0 + 8),
        visible_window=(t0 - 4, None),
        arrow_size=0.13,
        arrow_tip_offset=Vector((0.04, 0.0, 0.0)),
        arrow_pop=(t0 + 4, t0 + 11, 1.18),
        arrow_visible_window=(t0 + 4, None),
        pulses=(PulseSpec("DagToTargetPulse", t0 + 2, t0 + 14, 0.075, "done", strength=3.8),),
    )

    tgt_header_mat = ctx.animated_emissive_mat("TgtHeaderMat", "done", strength=1.25, alpha=0.0)
    tgt_header = create_text(ctx, "Stage5_TgtHeader", "TARGET CODEBASE", 0.26, "bold", col, tgt_header_mat, (tgt_x, 2.00, 0.02))
    key_alpha_track(tgt_header_mat, ((t0 + 2, 0.0), (t0 + 18, 1.0)))
    key_visibility(tgt_header, t0 + 2, None)

    tgt_root = make_empty("TargetCodebase", col, location=(tgt_x, tgt_y, 0.04))
    tgt_bg_mat = ctx.static_emissive_mat("tgt_bg", strength=0.35, alpha=ctx.theme.tgt_bg_alpha, blended=True)
    tgt_rim_mat = ctx.animated_emissive_mat("TgtBoxRim", "done", strength=1.55)
    create_rounded_slab(ctx, "TgtBoxBg", 3.00, 3.22, 0.18, 0.025, col, tgt_bg_mat, (0.0, 0.0, -0.04), bevel_w=0.0, parent=tgt_root)
    create_rounded_frame("TgtBoxRim", 3.00, 3.22, 0.18, 0.022, col, tgt_rim_mat, (0.0, 0.0, 0.0), parent=tgt_root)
    key_pop_scale(tgt_root, t0 + 2, t0 + 20, overshoot=1.04)
    key_visibility(tgt_root, t0 + 2, None)
    key_color_track(
        ctx,
        tgt_rim_mat,
        (
            (t0 + 52, "done", 1.55),
            (t0 + 62, "failed", 2.3),
            (t0 + 82, "repair", 2.2),
            (t0 + 118, "repair", 2.0),
            (t0 + 128, "done", 2.1),
        ),
    )

    tgt_files = (
        ("types.rs", (-0.68, 0.96), False),
        ("io.rs", (0.68, 0.96), False),
        ("parser.rs", (-0.68, 0.00), False),
        ("store.rs", (0.68, 0.00), True),
        ("engine.rs", (-0.68, -0.96), False),
        ("cli.rs", (0.68, -0.96), False),
    )
    tgt_card_body_mat = ctx.card_mat("card_bg", roughness=0.68)
    tgt_line_muted_mat = ctx.static_emissive_mat("card_border", strength=1.0)
    tgt_lbl_mat = ctx.static_emissive_mat("fg", strength=1.15)
    unit_check_mat = ctx.static_emissive_mat("done", strength=2.2)
    unit_warn_mat = ctx.static_emissive_mat("failed", strength=2.5)
    tgt_store_world_pos = Vector((tgt_x + 0.68, tgt_y, 0.08))

    for idx, (fname, (fx, fy), is_store) in enumerate(tgt_files):
        f_rim_mat = (
            ctx.animated_emissive_mat(f"TgtFileRim_{idx}", "done", strength=1.5)
            if is_store
            else ctx.static_emissive_mat("done", strength=1.5)
        )
        f_hi_mat = (
            ctx.animated_emissive_mat(f"TgtCodeHi_{idx}", "done", strength=1.6)
            if is_store
            else ctx.static_emissive_mat("done", strength=1.6)
        )
        f_root = create_file_card(
            ctx,
            f"TgtFile_{idx}",
            fname,
            TGT_FILE_CARD_STYLE,
            col,
            tgt_card_body_mat,
            f_rim_mat,
            f_hi_mat,
            tgt_line_muted_mat,
            tgt_lbl_mat,
            (fx, fy, 0.04),
            parent=tgt_root,
        )
        chk = create_checkmark(f"TgtChk_{idx}", 0.62, col, unit_check_mat, (0.44, 0.22, 0.052), parent=f_root)

        f_in = t0 + 6 + idx * 3
        key_pop_scale(f_root, f_in, f_in + 12, overshoot=1.06)

        if is_store:
            warn_x = create_cross_mark("TgtWarn_store", 0.72, col, unit_warn_mat, (0.44, 0.22, 0.058), parent=f_root)
            key_pop_scale(warn_x, t0 + 58, t0 + 66, overshoot=1.22)
            key_scale_track(warn_x, ((t0 + 112, (1.0, 1.0, 1.0)), (t0 + 120, (0.001, 0.001, 0.001))))
            key_visibility(warn_x, t0 + 58, t0 + 122)

            key_scale_track(chk, ((t0 + 54, (1.0, 1.0, 1.0)), (t0 + 60, (0.001, 0.001, 0.001))))
            key_pop_scale(chk, t0 + 118, t0 + 128, overshoot=1.25)

            key_color_track(
                ctx,
                (f_rim_mat, f_hi_mat),
                (
                    (t0 + 54, "done", 1.55),
                    (t0 + 62, "failed", 2.7),
                    (t0 + 84, "failed", 2.5),
                    (t0 + 92, "repair", 2.7),
                    (t0 + 114, "repair", 2.6),
                    (t0 + 124, "done", 2.1),
                ),
            )
            key_bounce_z(f_root, (fx, fy), 0.04, 0.20, t0 + 116, t0 + 123, t0 + 132)

    oracle_root = make_empty("OracleGate", col, location=(oracle_x, oracle_y, 0.05))
    oracle_body_mat = ctx.card_mat("card_bg", roughness=0.68, metallic=0.06)
    oracle_rim_mat = ctx.animated_emissive_mat("OracleRimMat", "running", strength=1.6)
    oracle_shield_mat = ctx.animated_emissive_mat("OracleShieldMat", "running", strength=1.9)
    create_rounded_slab(ctx, "OracleSlab", 2.42, 3.22, 0.18, 0.12, col, oracle_body_mat, (0.0, 0.0, 0.0), parent=oracle_root)
    create_rounded_frame("OracleRim", 2.42, 3.22, 0.18, 0.024, col, oracle_rim_mat, (0.0, 0.0, 0.066), parent=oracle_root)
    create_shield("OracleShieldIcon", 1.18, col, oracle_shield_mat, (0.0, 0.98, 0.072), parent=oracle_root)
    create_text(ctx, "OracleTitle", "ORACLE", 0.25, "bold", col, ctx.static_emissive_mat("fg", strength=1.25), (0.0, 0.36, 0.072), parent=oracle_root)

    o_big_chk = create_checkmark("OracleBigCheck", 1.55, col, ctx.static_emissive_mat("done", strength=2.6), (0.0, 0.98, 0.08), parent=oracle_root)
    key_pop_scale(o_big_chk, t0 + 154, t0 + 168, overshoot=1.22)
    key_visibility(o_big_chk, t0 + 154, None)

    key_pop_scale(oracle_root, t0 + 6, t0 + 22, overshoot=1.05)
    key_visibility(oracle_root, t0 + 6, None)
    key_color_track(
        ctx,
        (oracle_rim_mat, oracle_shield_mat),
        (
            (t0 + 8, "accent", 1.55),
            (t0 + 28, "running", 2.0),
            (t0 + 48, "running", 2.0),
            (t0 + 54, "failed", 2.6),
            (t0 + 76, "repair", 2.0),
            (t0 + 144, "repair", 1.9),
            (t0 + 156, "done", 2.4),
        ),
    )

    oracle_checks = (
        ("BUILD", -0.02, t0 + 32, False),
        ("LINT", -0.44, t0 + 38, False),
        ("TESTS", -0.86, t0 + 44, False),
        ("PARITY", -1.28, t0 + 52, True),
    )
    chk_row_bg_mat = ctx.static_emissive_mat("card_dark", strength=0.9)
    chk_lbl_mat = ctx.static_emissive_mat("fg", strength=1.1)

    for cname, ry, f_eval, fails_first in oracle_checks:
        create_rounded_slab(ctx, f"OracleRow_{cname}", 1.94, 0.31, 0.06, 0.018, col, chk_row_bg_mat, (0.0, ry, 0.068), bevel_w=0.0, parent=oracle_root)
        create_text(ctx, f"OracleLbl_{cname}", cname, 0.165, "mono", col, chk_lbl_mat, (-0.82, ry, 0.082), align_x="LEFT", align_y="CENTER", parent=oracle_root)

        bar_mat = ctx.animated_emissive_mat(f"OracleBar_{cname}", "card_border", strength=1.2)
        dot_mat = ctx.animated_emissive_mat(f"OracleDot_{cname}", "card_border", strength=1.2)
        create_rounded_slab(ctx, f"OracleBar_{cname}", 0.56, 0.085, 0.04, 0.018, col, bar_mat, (0.37, ry, 0.08), bevel_w=0.0, parent=oracle_root)
        create_disc(ctx, f"OracleDot_{cname}", 0.066, 0.018, col, dot_mat, (0.78, ry, 0.08), segs=20, parent=oracle_root)

        if not fails_first:
            key_color_track(ctx, (bar_mat, dot_mat), ((f_eval - 4, "card_border", 1.1), (f_eval + 5, "done", 2.0)))
        else:
            key_color_track(
                ctx,
                (bar_mat, dot_mat),
                (
                    (f_eval - 4, "card_border", 1.1),
                    (f_eval + 4, "failed", 2.7),
                    (t0 + 136, "failed", 2.5),
                    (t0 + 144, "repair", 2.3),
                    (t0 + 154, "done", 2.3),
                ),
            )

    ver_p0 = Vector((tgt_x + 1.54, 0.56, 0.06))
    ver_p3 = Vector((oracle_x - 1.28, 0.56, 0.06))
    ver_p1 = Vector((tgt_x + 2.25, 1.22, 0.08))
    ver_p2 = Vector((oracle_x - 1.99, 1.22, 0.08))
    ver_mat = ctx.animated_emissive_mat("VerifyArcMat", "running", strength=1.9)
    create_animated_edge(
        ctx,
        "VerifyArc",
        ver_p0,
        ver_p1,
        ver_p2,
        ver_p3,
        0.026,
        col,
        ver_mat,
        res=32,
        draw_window=(t0 + 16, t0 + 28),
        visible_window=(t0 + 16, None),
        arrow_size=0.145,
        arrow_tip_offset=0.05,
        arrow_pop=(t0 + 24, t0 + 31, 1.18),
        arrow_visible_window=(t0 + 24, None),
        color_track=((t0 + 28, "running", 1.9), (t0 + 124, "running", 1.8), (t0 + 140, "done", 2.1)),
        pulses=(
            PulseSpec("OraclePass1Pulse", t0 + 24, t0 + 36, 0.08, "running", strength=3.8),
            PulseSpec("ReverifyPass2Pulse", t0 + 128, t0 + 144, 0.084, "done", strength=4.2),
        ),
    )

    ver_lbl_mat = ctx.animated_emissive_mat("VerifyLblMat", "running", strength=1.45, alpha=0.0)
    ver_lbl = create_text(ctx, "VerifyArcLabel", "TEST & VERIFY", 0.195, "bold", col, ver_lbl_mat, ((tgt_x + oracle_x) * 0.5 + 0.12, 1.36, 0.08))
    key_alpha_track(ver_lbl_mat, ((t0 + 18, 0.0), (t0 + 30, 1.0)))
    key_color_track(ctx, ver_lbl_mat, ((t0 + 132, "running", 1.45), (t0 + 148, "done", 1.55)))
    key_visibility(ver_lbl, t0 + 18, None)

    rep_p0 = Vector((oracle_x - 1.28, -0.56, 0.06))
    rep_p3 = Vector((tgt_x + 1.54, -0.56, 0.06))
    rep_p1 = Vector((oracle_x - 1.99, -1.24, 0.08))
    rep_p2 = Vector((tgt_x + 2.25, -1.24, 0.08))
    rep_mat = ctx.animated_emissive_mat("RepairLoopMat", "repair", strength=2.2)
    create_animated_edge(
        ctx,
        "RepairLoop",
        rep_p0,
        rep_p1,
        rep_p2,
        rep_p3,
        0.028,
        col,
        rep_mat,
        res=32,
        draw_window=(t0 + 64, t0 + 80),
        visible_window=(t0 + 64, None),
        arrow_size=0.145,
        arrow_tip_offset=0.05,
        arrow_pop=(t0 + 76, t0 + 83, 1.2),
        arrow_visible_window=(t0 + 76, None),
        color_track=((t0 + 64, "repair", 2.2), (t0 + 148, "repair", 1.9), (t0 + 162, "done", 1.15)),
    )

    rep_lbl_mat = ctx.animated_emissive_mat("RepairLoopLblMat", "repair", strength=1.55, alpha=0.0)
    rep_lbl = create_text(ctx, "RepairLoopLabel", "REPAIR LOOP", 0.195, "bold", col, rep_lbl_mat, ((tgt_x + oracle_x) * 0.5 + 0.12, -1.40, 0.08))
    key_alpha_track(rep_lbl_mat, ((t0 + 68, 0.0), (t0 + 80, 1.0)))
    key_color_track(ctx, rep_lbl_mat, ((t0 + 148, "repair", 1.55), (t0 + 162, "done", 1.2)))
    key_visibility(rep_lbl, t0 + 68, None)

    rep_agent = create_agent_orb(ctx, "RepairAgentOrb", "repair", col)
    animate_along_cubic(rep_agent, rep_p0, rep_p1, rep_p2, rep_p3, t0 + 70, t0 + 88, steps=14, z_offset=0.34)
    key_location_track(
        rep_agent,
        (
            (t0 + 94, (tgt_store_world_pos.x + 0.38, tgt_store_world_pos.y - 0.52, 0.42)),
            (t0 + 116, (tgt_store_world_pos.x + 0.38, tgt_store_world_pos.y - 0.52, 0.42)),
            (t0 + 126, (tgt_store_world_pos.x + 0.55, tgt_store_world_pos.y - 0.72, 0.75)),
        ),
    )
    key_pop_scale(rep_agent, t0 + 68, t0 + 76, overshoot=1.18)
    key_scale_track(rep_agent, ((t0 + 118, (1.0, 1.0, 1.0)), (t0 + 126, (0.001, 0.001, 0.001))))
    key_visibility(rep_agent, t0 + 68, t0 + 128)
