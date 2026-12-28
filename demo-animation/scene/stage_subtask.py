from mathutils import Vector

from scene.animation import (
    animate_along_cubic,
    key_alpha_track,
    key_color_track,
    key_location_track,
    key_pop_scale,
    key_scale_track,
    key_visibility,
    key_visibility_all,
)
from scene.geometry import (
    create_checkmark,
    create_cross_mark,
    create_diamond,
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


SUB_FOOTER_PILL_STYLE = PillStyle(
    width=0.86,
    height=0.17,
    radius=0.08,
    slab_depth=0.01,
    rim_tube=0.009,
    rim_dz=0.006,
    dot_radius=0.032,
    dot_depth=0.01,
    dot_dx=-0.32,
    dot_dz=0.010,
    dot_segs=16,
    txt_size=0.086,
    txt_dx=-0.24,
    txt_dz=0.012,
    init_rim_strength=1.1,
    init_dot_strength=1.1,
    init_txt_strength=1.1,
)


def build_stage_subtask_zoom(ctx: SceneContext) -> None:
    col = ctx.collection("05b_Stage4_SubtaskZoom")

    scrim_mat = ctx.animated_emissive_mat("SubFocusScrimMat", "bg", strength=1.0, alpha=0.0, blended=True)
    scrim = create_rounded_slab(ctx, "SubFocusScrim", 9.0, 5.5, 0.01, 0.008, col, scrim_mat, (15.70, 0.0, 0.148), bevel_w=0.0)
    key_alpha_track(scrim_mat, ((624, 0.0), (646, 0.86), (808, 0.86), (830, 0.0)))
    key_visibility(scrim, 624, 832)

    sub_root = make_empty("EngineSubtaskInterior", col, location=(15.70, 0.04, 0.185))
    sub_body_mat = ctx.card_mat("card_bg", roughness=0.68)
    sub_rim_mat = ctx.animated_emissive_mat("SubInteriorRim", "running", strength=1.8)
    sub_slab = create_rounded_slab(ctx, "SubInteriorSlab", 3.52, 1.66, 0.12, 0.06, col, sub_body_mat, (0.0, 0.0, 0.0), bevel_w=0.01, parent=sub_root)
    sub_rim = create_rounded_frame("SubInteriorRim", 3.52, 1.66, 0.12, 0.015, col, sub_rim_mat, (0.0, 0.0, 0.036), parent=sub_root)

    key_scale_track(
        sub_root,
        (
            (626, (0.46, 0.46, 0.46)),
            (648, (1.0, 1.0, 1.0)),
            (810, (1.0, 1.0, 1.0)),
            (832, (0.46, 0.46, 0.46)),
        ),
    )
    key_visibility_all((sub_root, sub_slab, sub_rim), 626, 834)
    key_color_track(
        ctx,
        sub_rim_mat,
        (
            (646, "running", 1.8),
            (700, "running", 1.8),
            (706, "failed", 2.3),
            (720, "repair", 2.1),
            (772, "repair", 2.0),
            (780, "done", 2.0),
        ),
    )

    sub_hdr = create_text(
        ctx,
        "SubHdrTitle",
        "UNIT: engine",
        0.125,
        "bold",
        col,
        ctx.static_emissive_mat("fg", strength=1.2),
        (-1.56, 0.66, 0.042),
        align_x="LEFT",
        align_y="CENTER",
        parent=sub_root,
    )
    lbadge_bg = create_rounded_slab(
        ctx, "SubLangBg", 0.90, 0.18, 0.085, 0.01, col, ctx.static_emissive_mat("card_dark", strength=0.95), (1.13, 0.66, 0.038), bevel_w=0.0, parent=sub_root
    )
    lbadge_rim = create_rounded_frame(
        "SubLangRim", 0.90, 0.18, 0.085, 0.0085, col, ctx.static_emissive_mat("accent", strength=1.5), (1.13, 0.66, 0.044), parent=sub_root
    )
    badge_arr_mat = ctx.static_emissive_mat("muted", strength=1.2)
    lbadge_c = create_text(ctx, "SubLangTxtC", "C", 0.095, "mono", col, ctx.static_emissive_mat("source", strength=1.5), (0.86, 0.66, 0.048), parent=sub_root)
    lbadge_arr = create_text(ctx, "SubLangTxtArr", "->", 0.085, "mono", col, badge_arr_mat, (1.04, 0.66, 0.048), parent=sub_root)
    lbadge_rs = create_text(ctx, "SubLangTxtRS", "RUST", 0.095, "mono", col, ctx.static_emissive_mat("done", strength=1.6), (1.33, 0.66, 0.048), parent=sub_root)
    key_visibility_all((sub_hdr, lbadge_bg, lbadge_rim, lbadge_c, lbadge_arr, lbadge_rs), 626, 834)

    subtask_specs = (
        ("T1", "eval.c", "eval.rs", 0.39, 650, 680, 688, False),
        ("T2", "exec.c", "exec.rs", 0.11, 656, 686, 694, False),
        ("T3", "plan.c", "plan.rs", -0.17, 664, 694, 704, True),
    )
    sub_row_body_mat = ctx.static_emissive_mat("card_dark", strength=0.95)
    sub_pill_c_mat = ctx.static_emissive_mat("source", strength=1.55)
    sub_txt_mat = ctx.static_emissive_mat("fg", strength=1.15)
    sub_track_mat = ctx.static_emissive_mat("card_border", strength=0.9)
    unit_check_mat = ctx.static_emissive_mat("done", strength=2.2)
    unit_warn_mat = ctx.static_emissive_mat("failed", strength=2.5)

    for s_id, src_f, tgt_f, sy, f_t0, f_t1, f_rev, fails_rev in subtask_specs:
        r_rim_mat = ctx.animated_emissive_mat(f"SubRim_{s_id}", "card_border", strength=1.1)
        r_rs_mat = ctx.animated_emissive_mat(f"SubRs_{s_id}", "muted", strength=1.1)
        r_prog_mat = ctx.animated_emissive_mat(f"SubProg_{s_id}", "running", strength=1.9)

        row_bg = create_rounded_slab(ctx, f"SubBg_{s_id}", 2.02, 0.225, 0.06, 0.012, col, sub_row_body_mat, (-0.54, sy, 0.038), bevel_w=0.0, parent=sub_root)
        row_rim = create_rounded_frame(f"SubRim_{s_id}", 2.02, 0.225, 0.06, 0.009, col, r_rim_mat, (-0.54, sy, 0.044), parent=sub_root)
        t_src = create_text(ctx, f"SubSrc_{s_id}", src_f, 0.095, "mono", col, sub_pill_c_mat, (-1.46, sy, 0.048), align_x="LEFT", align_y="CENTER", parent=sub_root)
        t_arr = create_text(ctx, f"SubArr_{s_id}", "->", 0.082, "mono", col, badge_arr_mat, (-0.98, sy, 0.048), align_x="CENTER", align_y="CENTER", parent=sub_root)
        t_tgt = create_text(ctx, f"SubTgt_{s_id}", tgt_f, 0.095, "mono", col, r_rs_mat, (-0.84, sy, 0.048), align_x="LEFT", align_y="CENTER", parent=sub_root)

        prog = create_progress_bar(
            ctx,
            f"SubProg_{s_id}",
            0.44,
            0.048,
            0.022,
            0.044,
            0.020,
            0.01,
            col,
            sub_track_mat,
            r_prog_mat,
            (0.06, sy, 0.044),
            fill_dz=0.006,
            parent=sub_root,
        )
        schk = create_checkmark(f"SubChk_{s_id}", 0.44, col, unit_check_mat, (0.37, sy, 0.054), parent=sub_root)
        key_visibility_all((row_bg, row_rim, t_src, t_arr, t_tgt, prog.track, prog.fill), 626, 834)

        key_scale_track(prog.pivot, ((626, (0.001, 1.0, 1.0)), (f_t0, (0.001, 1.0, 1.0)), (f_t1, (1.0, 1.0, 1.0))))
        key_color_track(ctx, r_rim_mat, ((f_t0 - 2, "card_border", 1.1), (f_t0 + 4, "running", 2.0)))
        key_color_track(ctx, r_rs_mat, ((f_t0 - 2, "muted", 1.0), (f_t0 + 4, "running", 1.65)))
        key_color_track(ctx, r_prog_mat, ((f_t0, "running", 1.9),))

        if not fails_rev:
            key_color_track(ctx, r_rim_mat, ((f_rev - 2, "running", 2.0), (f_rev + 4, "done", 1.85)))
            key_color_track(ctx, r_rs_mat, ((f_rev + 4, "done", 1.7),))
            key_color_track(ctx, r_prog_mat, ((f_rev + 4, "done", 1.75),))
            key_pop_scale(schk, f_rev, f_rev + 8, overshoot=1.2)
            key_visibility(schk, f_rev, 834)
        else:
            key_color_track(
                ctx,
                r_rim_mat,
                (
                    (f_rev - 2, "running", 2.0),
                    (f_rev + 4, "failed", 2.5),
                    (728, "failed", 2.4),
                    (736, "repair", 2.5),
                    (758, "repair", 2.4),
                    (774, "done", 2.0),
                ),
            )
            key_color_track(ctx, r_rs_mat, ((f_rev + 4, "failed", 1.9), (736, "repair", 1.9), (774, "done", 1.8)))
            key_color_track(ctx, r_prog_mat, ((f_rev + 4, "failed", 2.2), (736, "repair", 2.2), (762, "done", 1.85)))
            key_scale_track(prog.pivot, ((732, (1.0, 1.0, 1.0)), (738, (0.28, 1.0, 1.0)), (762, (1.0, 1.0, 1.0))))

            swarn = create_cross_mark("SubWarn_T3", 0.46, col, unit_warn_mat, (0.37, sy, 0.056), parent=sub_root)
            key_pop_scale(swarn, f_rev + 2, f_rev + 9, overshoot=1.22)
            key_scale_track(swarn, ((756, (1.0, 1.0, 1.0)), (763, (0.001, 0.001, 0.001))))
            key_visibility(swarn, f_rev + 2, 765)

            key_pop_scale(schk, 772, 780, overshoot=1.25)
            key_visibility(schk, 772, 834)

        fp0 = Vector((0.48, sy, 0.044))
        fp3 = Vector((0.75, 0.11 + (sy - 0.11) * 0.72, 0.044))
        fp1 = Vector((0.58, sy, 0.044))
        fp2 = Vector((0.66, fp3.y, 0.044))
        fmat = ctx.animated_emissive_mat(f"SubEdge_{s_id}", "card_border", strength=1.2)
        f_color_track = (
            ((f_t1 - 2, "card_border", 1.1), (f_t1 + 4, "running", 1.8), (f_rev + 4, "done", 1.7))
            if not fails_rev
            else (
                (f_t1 - 2, "card_border", 1.1),
                (f_t1 + 4, "running", 1.8),
                (f_rev + 4, "failed", 2.2),
                (764, "done", 1.9),
            )
        )
        pulses = [PulseSpec(f"SubSubmit_{s_id}", f_t1, f_t1 + 8, 0.032, "running", strength=3.4)]
        if fails_rev:
            pulses.append(PulseSpec("SubResubmit_T3", 762, 772, 0.035, "done", strength=3.6))
        create_animated_edge(
            ctx,
            f"SubEdge_{s_id}",
            fp0,
            fp1,
            fp2,
            fp3,
            0.009,
            col,
            fmat,
            parent=sub_root,
            visible_window=(626, 834),
            arrow_size=0.048,
            arrow_tip_offset=Vector((0.02, 0.0, 0.0)),
            arrow_visible_window=(626, 834),
            color_track=f_color_track,
            pulses=pulses,
        )

    rev_rim_mat = ctx.animated_emissive_mat("SubReviewRim", "accent", strength=1.7)
    rev_icon_mat = ctx.animated_emissive_mat("SubReviewIcon", "accent", strength=1.9)
    rev_bg = create_rounded_slab(ctx, "SubReviewBg", 0.78, 0.78, 0.08, 0.016, col, sub_row_body_mat, (1.18, 0.11, 0.038), bevel_w=0.0, parent=sub_root)
    rev_rim = create_rounded_frame("SubReviewRim", 0.78, 0.78, 0.08, 0.011, col, rev_rim_mat, (1.18, 0.11, 0.046), parent=sub_root)
    rev_icon = create_ring("SubReviewRing", 0.135, 0.014, col, rev_icon_mat, (1.18, 0.24, 0.052), parent=sub_root)
    rev_core = create_diamond(ctx, "SubReviewCore", 0.055, col, rev_icon_mat, (1.18, 0.24, 0.054), parent=sub_root)
    rev_lbl = create_text(ctx, "SubReviewLbl", "REVIEW", 0.105, "bold", col, sub_txt_mat, (1.18, -0.05, 0.052), parent=sub_root)
    key_visibility_all((rev_bg, rev_rim, rev_icon, rev_core, rev_lbl), 626, 834)
    key_scale_track(rev_core, ((768, (1.0, 1.0, 1.0)), (774, (0.001, 0.001, 0.001))))
    key_color_track(
        ctx,
        (rev_rim_mat, rev_icon_mat),
        (
            (650, "accent", 1.7),
            (684, "running", 1.9),
            (700, "running", 1.9),
            (706, "failed", 2.6),
            (722, "repair", 2.1),
            (768, "repair", 2.0),
            (776, "done", 2.2),
        ),
    )

    rev_chk = create_checkmark("SubReviewPassChk", 0.66, col, unit_check_mat, (1.18, 0.24, 0.062), parent=sub_root)
    key_pop_scale(rev_chk, 774, 782, overshoot=1.22)
    key_visibility(rev_chk, 774, 834)

    srep_p0 = Vector((1.18, -0.30, 0.048))
    srep_p3 = Vector((-0.54, -0.30, 0.048))
    srep_p1 = Vector((0.92, -0.52, 0.055))
    srep_p2 = Vector((-0.28, -0.52, 0.055))
    srep_mat = ctx.animated_emissive_mat("SubRepairArcMat", "repair", strength=2.2)
    create_animated_edge(
        ctx,
        "SubRepair",
        srep_p0,
        srep_p1,
        srep_p2,
        srep_p3,
        0.013,
        col,
        srep_mat,
        res=28,
        parent=sub_root,
        draw_window=(714, 728),
        visible_window=(714, 834),
        arrow_size=0.056,
        arrow_tip_offset=0.02,
        arrow_pop=(724, 730, 1.2),
        arrow_visible_window=(724, 834),
        color_track=((714, "repair", 2.2), (772, "repair", 1.9), (782, "done", 1.3)),
    )

    srep_lbl_mat = ctx.animated_emissive_mat("SubRepairLblMat", "repair", strength=1.7)
    srep_lbl = create_text(ctx, "SubRepairLbl", "REPAIR LOOP", 0.088, "bold", col, srep_lbl_mat, (0.34, -0.38, 0.054), parent=sub_root)
    key_pop_scale(srep_lbl, 718, 726, overshoot=1.08)
    key_color_track(ctx, srep_lbl_mat, ((772, "repair", 1.6), (782, "done", 1.3)))
    key_visibility(srep_lbl, 718, 834)

    sub_rep_orb = create_agent_orb(ctx, "SubRepairOrb", "repair", col, scale_s=0.42, parent=sub_root)
    animate_along_cubic(sub_rep_orb, srep_p0, srep_p1, srep_p2, srep_p3, 718, 736, steps=12, z_offset=0.14)
    key_location_track(sub_rep_orb, ((740, (-0.54, -0.34, 0.16)), (760, (-0.54, -0.34, 0.16))))
    key_pop_scale(sub_rep_orb, 716, 722, overshoot=1.18)
    key_scale_track(sub_rep_orb, ((760, (1.0, 1.0, 1.0)), (768, (0.001, 0.001, 0.001))))
    key_visibility(sub_rep_orb, 716, 770)

    div_bar = create_rounded_slab(
        ctx,
        "SubFootDiv",
        3.16,
        0.008,
        0.004,
        0.005,
        col,
        ctx.static_emissive_mat("card_border", strength=0.85, alpha=0.6),
        (0.0, -0.535, 0.042),
        bevel_w=0.0,
        parent=sub_root,
    )
    key_visibility(div_bar, 626, 834)

    for fv_label, fvx, fv0, fv1 in (("UNIT BUILD", -0.50, 780, 792), ("UNIT TESTS", 0.50, 792, 804)):
        pill = create_status_pill(
            ctx,
            f"SubFoot_{fv_label}",
            fv_label,
            SUB_FOOTER_PILL_STYLE,
            col,
            (fvx, -0.675, 0.038),
            parent=sub_root,
        )
        key_visibility_all(pill.objects, 626, 834)
        animate_verify_pill(ctx, pill, fv0, fv1, done_rim_strength=1.9, done_txt_strength=1.55)
