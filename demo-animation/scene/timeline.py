from dataclasses import dataclass


FPS = 30
FRAME_START = 1
FRAME_END = 1110
RES_X = 1920
RES_Y = 1080
SAMPLES = 8

DEFAULT_STILL_FRAMES: tuple[int, ...] = (28, 175, 280, 542, 676, 735, 798, 995, 1080)


@dataclass(frozen=True)
class Timeline:
    intro: int = 1
    index: int = 45
    project: int = 195
    dag: int = 355
    rewrite: int = 485
    subtask_zoom: int = 620
    subtask_repair: int = 716
    subtask_zoom_out: int = 808
    oracle: int = 895
    oracle_repair: int = 963
    verified: int = 1040
    outro: int = 1070
    end: int = FRAME_END


TIMELINE = Timeline()


@dataclass(frozen=True)
class StageSpec:
    number: str
    short_label: str
    title: str
    subtitle: str
    start: int
    end: int
    color_key: str


STAGES: tuple[StageSpec, ...] = (
    StageSpec("1", "INDEX", "Index Source Code", "Extract symbols & call dependencies", TIMELINE.index, TIMELINE.project, "source"),
    StageSpec("2", "PROJECT", "Project Target Design", "Map source graph to target architecture", TIMELINE.project, TIMELINE.dag, "accent"),
    StageSpec("3", "DAG", "Construct Unit DAG", "Order target units by dependency layers", TIMELINE.dag, TIMELINE.rewrite, "accent"),
    StageSpec("4", "REWRITE", "Iterative DAG Rewrite", "Port units in parallel with build & test gates", TIMELINE.rewrite, TIMELINE.oracle, "running"),
    StageSpec("5", "ORACLE", "Oracle & Repair Loop", "Test & repair target codebase until parity passes", TIMELINE.oracle, TIMELINE.outro, "running"),
)


MARKERS: tuple[tuple[int, str], ...] = (
    (TIMELINE.intro, "00_Intro"),
    (TIMELINE.index, "01_Index"),
    (TIMELINE.project, "02_Project"),
    (TIMELINE.dag, "03_UnitDAG"),
    (TIMELINE.rewrite, "04_Rewrite"),
    (TIMELINE.subtask_zoom, "04b_SubtaskZoomIn"),
    (TIMELINE.subtask_repair, "04c_SubtaskRepairLoop"),
    (TIMELINE.subtask_zoom_out, "04d_ZoomOut"),
    (TIMELINE.oracle, "05_OraclePass1"),
    (TIMELINE.oracle_repair, "05b_RepairLoop"),
    (TIMELINE.verified, "05c_Verified"),
)


CAMERA_KEYFRAMES: tuple[tuple[int, tuple[float, float], float], ...] = (
    (TIMELINE.intro, (-1.9, -0.08), 1.02),
    (TIMELINE.index, (-1.5, -0.08), 1.00),
    (95, (0.3, -0.08), 1.00),
    (185, (1.0, -0.08), 1.02),
    (240, (6.35, -0.08), 1.13),
    (345, (6.50, -0.08), 1.12),
    (410, (14.55, -0.08), 1.03),
    (TIMELINE.rewrite, (14.55, -0.08), 1.01),
    (560, (14.55, -0.08), 1.01),
    (618, (14.95, -0.06), 1.01),
    (648, (15.70, -0.02), 0.415),
    (806, (15.70, -0.02), 0.415),
    (838, (15.10, -0.08), 1.01),
    (890, (15.55, -0.08), 1.03),
    (937, (23.35, -0.05), 1.06),
    (980, (23.45, -0.08), 1.06),
    (1035, (23.45, -0.05), 1.06),
    (1073, (23.15, -0.05), 1.09),
    (TIMELINE.end, (23.00, -0.05), 1.10),
)
