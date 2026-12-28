from typing import Sequence
from mathutils import Vector

from scene.animation import (
    key_alpha_track,
    key_color_track,
    key_location_track,
    key_pop_scale,
    key_scale_track,
    key_visibility,
    key_visibility_all,
)
from scene.geometry import (
    create_diamond,
    create_disc,
    create_ring,
    create_rounded_frame,
    create_rounded_slab,
    create_text,
    make_empty,
)
from scene.stage_dag import UnitSpec
from scene.theme import SceneContext
from scene.widgets import FileCardStyle, PulseSpec, create_animated_edge, create_file_card


SRC_FILE_CARD_STYLE = FileCardStyle(
    width=1.02,
    height=0.86,
    radius=0.12,
    depth=0.08,
    rim_tube=0.016,
    rim_z=0.045,
    label_pos=(-0.38, 0.27, 0.052),
    label_size=0.16,
    line_widths=(0.62, 0.44, 0.56),
    line_x0=-0.36,
    line_y0=0.08,
    line_dy=0.13,
    line_h=0.055,
    line_r=0.025,
    line_depth=0.015,
    line_z=0.048,
)


def build_stage_index(ctx: SceneContext) -> dict[str, Vector]:
    col = ctx.collection("02_Stage1_Index")

    src_files = (
        ("lexer.c", (-3.35, 1.05)),
        ("parser.c", (-2.05, 1.05)),
        ("types.c", (-3.35, -0.05)),
        ("store.c", (-2.05, -0.05)),
        ("engine.c", (-3.35, -1.15)),
        ("cli.c", (-2.05, -1.15)),
    )

    create_text(
        ctx,
        "Stage1_SrcHeader",
        "SOURCE CODEBASE",
        0.26,
        "bold",
        col,
        ctx.static_emissive_mat("source", strength=1.2),
        (-2.70, 1.94, 0.02),
    )

    body_mat = ctx.card_mat("card_bg", roughness=0.45)
    line_mat = ctx.static_emissive_mat("card_border", strength=1.0)
    line_hi_mat = ctx.static_emissive_mat("source", strength=1.3)
    label_mat = ctx.static_emissive_mat("fg", strength=1.1)

    for idx, (fname, (fx, fy)) in enumerate(src_files):
        rim_mat = ctx.animated_emissive_mat(f"SrcRim_{idx}", "card_border", strength=1.0)
        f_root = create_file_card(
            ctx,
            f"SrcFile_{idx}",
            fname,
            SRC_FILE_CARD_STYLE,
            col,
            body_mat,
            rim_mat,
            line_hi_mat,
            line_mat,
            label_mat,
            (fx, fy, 0.0),
        )
        f_in = 4 + idx * 3
        key_pop_scale(f_root, f_in, f_in + 12, overshoot=1.05)

        scan_f = 62 if fx < -2.7 else 88
        key_color_track(
            ctx,
            rim_mat,
            ((scan_f - 4, "card_border", 1.0), (scan_f + 4, "accent", 2.3), (scan_f + 22, "source", 1.35)),
        )

    beam_mat = ctx.animated_emissive_mat("ScanBeamMat", "accent", strength=1.8, alpha=0.0)
    beam_edge_mat = ctx.animated_emissive_mat("ScanBeamEdgeMat", "accent", strength=3.0, alpha=0.0)
    beam_root = make_empty("ScannerBeam", col)
    beam_plane = create_rounded_slab(
        ctx, "ScanPlane", 0.28, 3.65, 0.04, 0.012, col, beam_mat, (-0.12, -0.05, 0.16), bevel_w=0.0, parent=beam_root
    )
    beam_bar = create_rounded_slab(
        ctx, "ScanLeadingEdge", 0.045, 3.72, 0.02, 0.03, col, beam_edge_mat, (0.02, -0.05, 0.18), bevel_w=0.0, parent=beam_root
    )
    key_location_track(beam_root, ((52, (-4.15, 0.0, 0.0)), (112, (-1.15, 0.0, 0.0))))
    key_alpha_track(beam_mat, ((50, 0.0), (58, ctx.theme.scan_alpha), (104, ctx.theme.scan_alpha), (114, 0.0)))
    key_alpha_track(beam_edge_mat, ((50, 0.0), (56, 0.95), (106, 0.95), (114, 0.0)))
    key_visibility_all((beam_root, beam_plane, beam_bar), 50, 116)

    idx_header_mat = ctx.animated_emissive_mat("IdxHeaderMat", "accent", strength=1.2, alpha=0.0)
    idx_header = create_text(ctx, "Stage1_IdxHeader", "INDEXED SYMBOL GRAPH", 0.26, "bold", col, idx_header_mat, (2.25, 1.94, 0.02))
    key_alpha_track(idx_header_mat, ((76, 0.0), (94, 1.0)))
    key_visibility(idx_header, 76, None)

    sym_nodes = (
        ("tok", (0.75, 1.25), (-3.35, 1.05), 74, "fn"),
        ("ast", (0.85, 0.15), (-3.35, -0.05), 80, "ty"),
        ("buf", (0.75, -1.05), (-3.35, -1.15), 86, "ty"),
        ("parse", (2.15, 1.15), (-2.05, 1.05), 96, "fn"),
        ("schema", (2.15, 0.05), (-2.05, -0.05), 102, "ty"),
        ("io_rd", (2.05, -1.15), (-2.05, -1.15), 106, "fn"),
        ("eval", (3.55, 0.65), (-2.05, 1.05), 112, "fn"),
        ("cache", (3.55, -0.50), (-2.05, -0.05), 116, "ty"),
        ("main", (4.55, 0.05), (-2.05, -1.15), 120, "fn"),
    )

    sym_positions: dict[str, Vector] = {}
    sym_body_mat = ctx.card_mat("card_bg", roughness=0.4)
    sym_txt_mat = ctx.static_emissive_mat("fg", strength=1.15)
    sym_icon_fn_mat = ctx.static_emissive_mat("source", strength=1.6)
    sym_icon_ty_mat = ctx.static_emissive_mat("accent", strength=1.6)

    for sname, (sx, sy), (ox, oy), f_birth, kind in sym_nodes:
        sym_positions[sname] = Vector((sx, sy, 0.05))
        n_root = make_empty(f"SymNode_{sname}", col)
        create_disc(ctx, f"SymDisc_{sname}", 0.34, 0.08, col, sym_body_mat, (0.0, 0.0, 0.0), parent=n_root)
        ring_mat = ctx.static_emissive_mat("source" if kind == "fn" else "accent", strength=1.7)
        create_ring(f"SymRing_{sname}", 0.34, 0.017, col, ring_mat, (0.0, 0.0, 0.044), parent=n_root)
        if kind == "fn":
            create_ring(f"SymGlyph_{sname}", 0.065, 0.013, col, sym_icon_fn_mat, (0.0, 0.11, 0.05), parent=n_root)
        else:
            create_diamond(ctx, f"SymGlyph_{sname}", 0.068, col, sym_icon_ty_mat, (0.0, 0.11, 0.05), parent=n_root)
        create_text(ctx, f"SymLbl_{sname}", sname, 0.15, "mono", col, sym_txt_mat, (0.0, -0.09, 0.052), parent=n_root)

        key_location_track(n_root, ((f_birth, (ox, oy, 0.05)), (f_birth + 24, (sx, sy, 0.05))))
        key_pop_scale(n_root, f_birth, f_birth + 20, overshoot=1.08)
        key_visibility(n_root, f_birth, None)

    sym_edges = (
        ("tok", "parse", 118, False),
        ("ast", "parse", 122, False),
        ("ast", "schema", 126, False),
        ("buf", "io_rd", 130, False),
        ("parse", "eval", 134, False),
        ("schema", "cache", 138, False),
        ("io_rd", "cache", 142, False),
        ("eval", "main", 148, False),
        ("cache", "main", 152, False),
        ("cache", "parse", 158, True),
    )

    for idx, (a, b, f_draw, is_tangle) in enumerate(sym_edges):
        pa, pb = sym_positions[a], sym_positions[b]
        dn = (pb - pa).normalized()
        p0 = pa + dn * 0.37
        p3 = pb - dn * 0.37
        perp = Vector((-dn.y, dn.x, 0.0))
        curve_bend = 0.55 if is_tangle else (0.14 if idx % 2 == 0 else -0.14)
        p1 = p0.lerp(p3, 0.33) + perp * curve_bend
        p2 = p0.lerp(p3, 0.67) + perp * curve_bend

        emat = (
            ctx.animated_emissive_mat(f"SymEdgeMat_{idx}", "repair", strength=1.5)
            if is_tangle
            else ctx.static_emissive_mat("source_dim", strength=1.25)
        )
        create_animated_edge(
            ctx,
            f"SymEdge_{a}_{b}",
            p0,
            p1,
            p2,
            p3,
            0.015 if is_tangle else 0.012,
            col,
            emat,
            draw_window=(f_draw, f_draw + 18),
            visible_window=(f_draw, None),
            alpha_track=((255, 1.0), (285, 0.12)) if is_tangle else (),
        )

    return sym_positions


def build_stage_projection(
    ctx: SceneContext,
    sym_positions: dict[str, Vector],
    units: Sequence[UnitSpec],
) -> None:
    col = ctx.collection("03_Stage2_Projection")

    proj_header_mat = ctx.animated_emissive_mat("ProjHeaderMat", "accent", strength=1.25, alpha=0.0)
    proj_header = create_text(ctx, "Stage2_ProjHeader", "TARGET ARCHITECTURE", 0.26, "bold", col, proj_header_mat, (9.45, 2.02, 0.02))
    key_alpha_track(proj_header_mat, ((200, 0.0), (218, 1.0), (350, 1.0), (368, 0.0)))
    key_visibility(proj_header, 200, 370)

    blueprint_zones = (
        ("core", (7.50, 0.0), 1.95, 3.05, 204),
        ("engine", (9.65, 0.0), 1.95, 3.05, 212),
        ("app", (11.75, 0.0), 1.80, 1.65, 220),
    )
    z_lbl_mat = ctx.static_emissive_mat("accent", strength=1.2)
    for zname, (zx, zy), zw, zh, f_in in blueprint_zones:
        z_bg_mat = ctx.animated_emissive_mat(f"ZoneBg_{zname}", "zone_bg", strength=0.45, alpha=0.0)
        z_rim_mat = ctx.animated_emissive_mat(f"ZoneRim_{zname}", "accent", strength=1.35, alpha=0.0)

        z_bg = create_rounded_slab(ctx, f"ZoneBg_{zname}", zw, zh, 0.16, 0.02, col, z_bg_mat, (zx, zy, -0.05), bevel_w=0.0)
        z_rim = create_rounded_frame(f"ZoneRim_{zname}", zw, zh, 0.16, 0.015, col, z_rim_mat, (zx, zy, -0.02))
        z_lbl = create_text(ctx, f"ZoneLbl_{zname}", zname.upper(), 0.18, "bold", col, z_lbl_mat, (zx, zy + zh * 0.5 - 0.22, 0.06))

        key_alpha_track(z_bg_mat, ((f_in, 0.0), (f_in + 16, ctx.theme.zone_bg_alpha), (348, ctx.theme.zone_bg_alpha), (370, 0.0)))
        key_alpha_track(z_rim_mat, ((f_in, 0.0), (f_in + 16, 0.92), (348, 0.92), (370, 0.0)))
        key_pop_scale(z_lbl, f_in, f_in + 14, overshoot=1.06)
        key_scale_track(z_lbl, ((350, (1.0, 1.0, 1.0)), (368, (0.001, 0.001, 0.001))))
        key_visibility_all((z_bg, z_rim, z_lbl), f_in, 372)

    proj_mappings = (
        ("ast", "types", 224),
        ("tok", "parser", 232),
        ("buf", "io", 236),
        ("io_rd", "io", 240),
        ("parse", "parser", 246),
        ("schema", "store", 252),
        ("cache", "store", 258),
        ("eval", "engine", 264),
        ("main", "cli", 270),
    )
    unit_s2_pos = {u.uid: Vector((u.stage2_xy[0], u.stage2_xy[1], 0.05)) for u in units}

    for idx, (sname, uname, f_arc) in enumerate(proj_mappings):
        p0 = sym_positions[sname] + Vector((0.36, 0.0, 0.0))
        p3 = unit_s2_pos[uname] + Vector((-0.68, 0.0, 0.0))
        dx = p3.x - p0.x
        arc_z = 0.72 + (idx % 3) * 0.14
        p1 = Vector((p0.x + dx * 0.36, p0.y, arc_z))
        p2 = Vector((p0.x + dx * 0.68, p3.y, arc_z))

        amat = ctx.animated_emissive_mat(f"ProjArcMat_{idx}", "accent", strength=1.4, alpha=0.65)
        create_animated_edge(
            ctx,
            f"ProjArc_{sname}_{uname}",
            p0,
            p1,
            p2,
            p3,
            0.011,
            col,
            amat,
            res=28,
            draw_window=(f_arc, f_arc + 20),
            visible_window=(f_arc, 370),
            alpha_track=((f_arc, 0.65), (344, 0.55), (368, 0.0)),
            pulses=(PulseSpec(f"ProjPulse_{idx}", f_arc + 4, f_arc + 28, 0.065, "accent", strength=3.6),),
        )
