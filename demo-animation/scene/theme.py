from dataclasses import dataclass, field
import os
import sys
from typing import Any, Callable
import bpy


@dataclass(frozen=True)
class Palette:
    bg: str
    grid_dot: str
    card_bg: str
    card_dark: str
    card_border: str
    band_tint: str
    zone_bg: str
    tgt_bg: str
    fg: str
    muted: str
    source: str
    source_dim: str
    accent: str
    running: str
    done: str
    failed: str
    repair: str
    edge_idle: str

    def resolve(self, color: str) -> str:
        if color.startswith("#"):
            return color
        return getattr(self, color)


@dataclass(frozen=True)
class LightSpec:
    name: str
    location: tuple[float, float, float]
    rotation_deg: tuple[float, float, float]
    energy: float
    size_x: float
    size_y: float
    color_hex: str


@dataclass(frozen=True)
class Theme:
    name: str
    palette: Palette
    is_light: bool
    card_emit: float
    dot_strength: float
    zone_bg_alpha: float
    tgt_bg_alpha: float
    band_alpha: float
    scan_alpha: float
    lights: tuple[LightSpec, ...]

    def resolve_emit_strength(self, strength: float) -> float:
        if not self.is_light:
            return strength
        return 1.06 if strength >= 3.0 else 1.0


THEMES: dict[str, Theme] = {
    "dark": Theme(
        name="dark",
        palette=Palette(
            bg="#0B1018",
            grid_dot="#223045",
            card_bg="#151E2C",
            card_dark="#101722",
            card_border="#2C3B52",
            band_tint="#2C3B52",
            zone_bg="#9E86FF",
            tgt_bg="#38D399",
            fg="#F0F5FA",
            muted="#8A9BB5",
            source="#4CC9C0",
            source_dim="#2B6A6E",
            accent="#9E86FF",
            running="#4DA3FF",
            done="#38D399",
            failed="#FF6464",
            repair="#F5AE3B",
            edge_idle="#384A63",
        ),
        is_light=False,
        card_emit=0.0,
        dot_strength=0.75,
        zone_bg_alpha=0.10,
        tgt_bg_alpha=0.08,
        band_alpha=0.14,
        scan_alpha=0.22,
        lights=(
            LightSpec("KeyLight", (13.0, -4.0, 21.0), (10, -4, 0), 1100, 46, 22, "#DCE8FF"),
            LightSpec("RimLightViolet", (13.0, 9.0, 14.0), (-26, 0, 0), 580, 46, 12, "#9E86FF"),
            LightSpec("FillLightCool", (24.0, -7.0, 15.0), (20, 6, 0), 520, 28, 14, "#4CC9C0"),
        ),
    ),
    "light": Theme(
        name="light",
        palette=Palette(
            bg="#EFF3F9",
            grid_dot="#BCC8DA",
            card_bg="#FFFFFF",
            card_dark="#E6ECF5",
            card_border="#B8C5D8",
            band_tint="#E1E8F3",
            zone_bg="#E7E1FC",
            tgt_bg="#DEF7EC",
            fg="#0F172A",
            muted="#475569",
            source="#0B857F",
            source_dim="#5E9B97",
            accent="#5B3CE6",
            running="#1D66D8",
            done="#0F8A5F",
            failed="#D63333",
            repair="#C97604",
            edge_idle="#A9B8CD",
        ),
        is_light=True,
        card_emit=0.96,
        dot_strength=1.0,
        zone_bg_alpha=0.65,
        tgt_bg_alpha=0.62,
        band_alpha=0.85,
        scan_alpha=0.24,
        lights=(
            LightSpec("KeyLight", (13.0, -3.5, 22.0), (9, -4, 0), 380, 46, 22, "#FFFFFF"),
            LightSpec("RimLightViolet", (13.0, 9.0, 16.0), (-22, 0, 0), 120, 46, 14, "#EDE9FE"),
            LightSpec("FillLightCool", (24.0, -7.0, 16.0), (18, 6, 0), 140, 28, 14, "#F0F7FF"),
        ),
    ),
}


FONT_CANDIDATES: dict[str, tuple[str, ...]] = {
    "bold": (
        "/System/Library/Fonts/Avenir Next.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "C:/Windows/Fonts/segoeuib.ttf",
    ),
    "regular": (
        "/System/Library/Fonts/SFNS.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "C:/Windows/Fonts/segoeui.ttf",
    ),
    "mono": (
        "/System/Library/Fonts/Menlo.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        "C:/Windows/Fonts/consola.ttf",
    ),
}


@dataclass(frozen=True)
class Fonts:
    bold: Any
    regular: Any
    mono: Any

    def get(self, role: str) -> Any:
        return getattr(self, role)


def load_font_role(role: str) -> Any:
    for path in FONT_CANDIDATES[role]:
        if not os.path.exists(path):
            continue
        try:
            return bpy.data.fonts.load(path, check_existing=True)
        except (OSError, RuntimeError) as err:
            print(f"Warning: failed to load {role} font '{path}': {err}", file=sys.stderr)
    print(f"Warning: no system font found for role '{role}'; falling back to Bfont", file=sys.stderr)
    return bpy.data.fonts.get("Bfont")


def load_fonts() -> Fonts:
    return Fonts(
        bold=load_font_role("bold"),
        regular=load_font_role("regular"),
        mono=load_font_role("mono"),
    )


def srgb_to_linear(channel: float) -> float:
    if channel <= 0.04045:
        return channel / 12.92
    return ((channel + 0.055) / 1.055) ** 2.4


def hex_rgba(hex_code: str, alpha: float = 1.0) -> tuple[float, float, float, float]:
    h = hex_code.lstrip("#")
    r = srgb_to_linear(int(h[0:2], 16) / 255.0)
    g = srgb_to_linear(int(h[2:4], 16) / 255.0)
    b = srgb_to_linear(int(h[4:6], 16) / 255.0)
    return (r, g, b, alpha)


def _build_emissive_material(
    theme: Theme,
    name: str,
    hex_code: str,
    strength: float,
    alpha: float,
    blended: bool,
) -> Any:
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
    emit.inputs["Strength"].default_value = theme.resolve_emit_strength(strength)
    nt.links.new(trans.outputs["BSDF"], mix.inputs[1])
    nt.links.new(emit.outputs["Emission"], mix.inputs[2])
    nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])
    return mat


def _build_card_material(
    theme: Theme,
    name: str,
    hex_code: str,
    roughness: float,
    metallic: float,
) -> Any:
    mat = bpy.data.materials.new(name)
    eff_emit = theme.card_emit if theme.is_light else 0.0
    eff_rough = 0.86 if theme.is_light else roughness
    eff_metal = 0.0 if theme.is_light else metallic
    eff_spec = 0.08 if theme.is_light else 0.18
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    mix = nt.nodes.new("ShaderNodeMixShader")
    mix.name = "AlphaMix"
    mix.inputs["Fac"].default_value = 1.0
    trans = nt.nodes.new("ShaderNodeBsdfTransparent")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.name = "BSDF"
    bsdf.inputs["Base Color"].default_value = hex_rgba(hex_code, 1.0)
    bsdf.inputs["Roughness"].default_value = eff_rough
    bsdf.inputs["Metallic"].default_value = eff_metal
    bsdf.inputs["Specular IOR Level"].default_value = eff_spec
    bsdf.inputs["Emission Color"].default_value = hex_rgba(hex_code, 1.0)
    bsdf.inputs["Emission Strength"].default_value = eff_emit
    nt.links.new(trans.outputs["BSDF"], mix.inputs[1])
    nt.links.new(bsdf.outputs["BSDF"], mix.inputs[2])
    nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])
    return mat


@dataclass
class SceneContext:
    scene: Any
    theme: Theme
    fonts: Fonts
    collections: dict[str, Any] = field(default_factory=dict)
    _static_emissive: dict[tuple[str, float, float, bool], Any] = field(default_factory=dict)
    _static_card: dict[tuple[str, float, float], Any] = field(default_factory=dict)
    _meshes: dict[tuple[Any, ...], Any] = field(default_factory=dict)

    @property
    def palette(self) -> Palette:
        return self.theme.palette

    def collection(self, name: str) -> Any:
        col = self.collections.get(name)
        if col is not None:
            return col
        if name in bpy.data.collections:
            col = bpy.data.collections[name]
        else:
            col = bpy.data.collections.new(name)
            self.scene.collection.children.link(col)
        self.collections[name] = col
        return col

    def static_emissive_mat(
        self,
        color: str,
        strength: float = 1.0,
        alpha: float = 1.0,
        blended: bool = False,
    ) -> Any:
        hex_code = self.palette.resolve(color)
        key = (hex_code, strength, alpha, blended)
        mat = self._static_emissive.get(key)
        if mat is None:
            mat = _build_emissive_material(
                self.theme,
                f"StaticEmit_{len(self._static_emissive)}",
                hex_code,
                strength,
                alpha,
                blended,
            )
            self._static_emissive[key] = mat
        return mat

    def animated_emissive_mat(
        self,
        name: str,
        color: str,
        strength: float = 1.0,
        alpha: float = 1.0,
        blended: bool = False,
    ) -> Any:
        return _build_emissive_material(
            self.theme,
            name,
            self.palette.resolve(color),
            strength,
            alpha,
            blended,
        )

    def card_mat(
        self,
        color: str,
        roughness: float = 0.70,
        metallic: float = 0.05,
    ) -> Any:
        hex_code = self.palette.resolve(color)
        key = (hex_code, roughness, metallic)
        mat = self._static_card.get(key)
        if mat is None:
            mat = _build_card_material(
                self.theme,
                f"CardMat_{len(self._static_card)}",
                hex_code,
                roughness,
                metallic,
            )
            self._static_card[key] = mat
        return mat

    def shared_mesh(self, key: tuple[Any, ...], name: str, builder: Callable[[], Any]) -> Any:
        mesh = self._meshes.get(key)
        if mesh is None:
            mesh = builder()
            mesh.name = name
            if len(mesh.materials) == 0:
                mesh.materials.append(None)
            self._meshes[key] = mesh
        return mesh
