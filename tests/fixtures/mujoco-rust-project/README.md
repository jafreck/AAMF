# MuJoCo C/C++ to Safe Rust fixture

This is a manual, large-codebase showcase migration fixture for porting the
headless [MuJoCo 4.1.0](https://github.com/google-deepmind/mujoco/releases/tag/4.1.0)
physics simulator and MJCF/URDF compiler (~145k LOC across `src/engine/`,
`src/user/`, `src/xml/`, and `src/batch/`) to idiomatic, safe Rust. Upstream
source code is not vendored, offline tests do not download it, and paid agent
runs are never launched automatically.

## Scope and Safe-Rust Policy

- **In-scope headless engine & compiler:**
  - `src/engine/` (~94.5k LOC C11/C++20): kinematics, Composite Rigid Body
    inertia, sparse `L^T D L` factorization, RNE bias forces, BVH + primitive +
    native GJK/EPA (`engine_collision_gjk.c`) + SDF + mesh + heightfield + flex
    collision, constraint Jacobian & islands, IPC, PGS/CG/Newton/noslip solvers,
    `Euler`/`RK4`/`implicit`/`implicitfast` integrators, inverse dynamics,
    sensors, raycasting, sleep/wake, derivatives, `.mjb` I/O, threadpool, and
    headless `mjvScene` builders.
  - `src/user/` (~37.6k LOC C++20) & `src/xml/` (~10.8k LOC C++20): MJCF and
    URDF parsing/writing, model compilation, mesh processing, flexcomp, VFS, and
    `mjz`/`mjdb` providers.
  - `src/batch/` (~1.5k LOC C++20): batched simulation stepping.
- **Excluded subsystems (`W-MUJOCO-HEADLESS`, `W-MUJOCO-NO-DYNAMIC-DLOPEN`):**
  - OpenGL/GLAD (`src/render/classic`), Filament (`src/render/filament`,
    `src/experimental/filament`), OpenUSD (`src/experimental/usd`), and 2D UI
    (`src/ui/`).
  - Dynamic `dlopen`/`LoadLibrary` C plugin loading in `engine_plugin.cc` is
    replaced with a safe in-process Rust `PluginRegistry`.
- **Pure-Rust replacements for CMake FetchContent C/C++ dependencies:**
  - `tinyxml2` → `roxmltree` / `quick-xml`
  - `lodepng` → `png`
  - `tinyobjloader` → pure-Rust OBJ parser / `tobj` (+ built-in STL & GMSH)
  - `miniz` → `flate2` (`miniz_oxide`) / `zip`
  - `qhull` → pure-Rust 3D Quickhull + half-space intersection
  - `libccd` → MuJoCo's own native GJK/EPA (`engine_collision_gjk.c`)
  - `MarchingCubeCpp` → pure-Rust Marching Cubes
- **Safe-Rust core + bounded unsafe allowance (`W-MUJOCO-CONTAINED-UNSAFE`):**
  - Every core engine, compiler, and XML crate MUST be **100% safe Rust**
    (`#![forbid(unsafe_code)]`).
  - At most **two small foundational crates** — `crates/mujoco-simd` (optional
    `std::arch` BLAS kernels mirroring `engine_simd.h`) and/or
    `crates/mujoco-arena` (optional aligned scratch-arena primitives) — may
    contain `unsafe`, subject to deterministic enforcement by
    `verify-mujoco-rust.mjs --policy`:
    1. **100% safe public API** (zero `pub unsafe fn` or `pub unsafe trait`),
    2. `#![deny(unsafe_op_in_unsafe_fn)]` in `src/lib.rs`,
    3. a `// SAFETY:` justification comment on every `unsafe` block/impl,
    4. bounded size (`<= 2,500` production LOC and `<= 50` `unsafe` occurrences),
    5. focused unit tests (`#[test]`).
  - Zero `extern "C"`, zero `#[link(...)]`, zero `libloading`, zero C wrapper crates.

## Prepare the Source

Download and extract the pinned **4.1.0** release archive from the AAMF
repository root:

```bash
mkdir -p tests/fixtures/mujoco-rust-project/mujoco-src
curl -fL https://github.com/google-deepmind/mujoco/archive/refs/tags/4.1.0.tar.gz \
  -o tests/fixtures/mujoco-rust-project/mujoco-src/4.1.0.tar.gz
tar -xzf tests/fixtures/mujoco-rust-project/mujoco-src/4.1.0.tar.gz \
  -C tests/fixtures/mujoco-rust-project/mujoco-src
```

Build the headless IEEE-754 double-precision C/C++ reference library, standalone
oracle runner (`.lore-compdb/mujoco-oracle-ref`), and Lore-validated
`compile_commands.json`:

```bash
node tests/fixtures/mujoco-rust-project/prepare-mujoco-source.mjs
```

Optionally capture and inspect the C reference oracle baseline standalone:

```bash
node tests/fixtures/mujoco-rust-project/verify-mujoco-rust.mjs --capture
```

## Differential Oracle Corpus

`verify-mujoco-rust.mjs` runs **15 models** (11 official upstream `model/` MJCF
scenes + 4 synthetic MJCF/URDF models) through both C++ `mujoco-oracle-ref` and
the migrated Rust `mujoco-oracle` binary, verifying exact model dimensions plus
`qpos`, `qvel`, `qacc`, `qfrc_bias`, `qfrc_inverse`, `sensordata`, `energy`, and
`mj_ray` parity:

- **Official `model/` scenes:** `humanoid/humanoid.xml`, `tendon_arm/arm26.xml`,
  `car/car.xml`, `slider_crank/slider_crank.xml`, `cube/cube_3x3x3.xml`,
  `mug/mug.xml`, `hammock/hammock.xml`, `tendon/winch.xml`,
  `surfacevel/carousel.xml`, `sleep/dominos.xml`, `flex/softbox.xml`.
- **Synthetic coverage fixtures:** `RK4 + PGS` articulated pendulum with sensors,
  `implicitfast + CG` elliptic-cone contact stack, `implicit + Newton + noslip`
  inclined ramp cart, and a two-link URDF model.

## Validate and Run

```bash
npm run build
node dist/index.js preflight -c tests/fixtures/mujoco-rust-project/migration.config.json --json

# Stage 0–1: index with Lore and produce the architecture plan for review
node dist/index.js run -c tests/fixtures/mujoco-rust-project/migration.config.json --until plan
node dist/index.js visualize -c tests/fixtures/mujoco-rust-project/migration.config.json

# Resume through Stage 2–4 (skeleton, parallel unit migration, full verification & oracle)
node dist/index.js resume -c tests/fixtures/mujoco-rust-project/migration.config.json
node dist/index.js visualize -c tests/fixtures/mujoco-rust-project/migration.config.json
node dist/index.js inspect -c tests/fixtures/mujoco-rust-project/migration.config.json
```
