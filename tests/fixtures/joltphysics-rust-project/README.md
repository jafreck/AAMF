# JoltPhysics C++ to Safe Rust fixture

This is a manual, large-codebase showcase migration fixture for porting
[JoltPhysics v5.7.0](https://github.com/jrouwe/JoltPhysics/releases/tag/v5.7.0)
(~110k LOC of zero-dependency C++17 across `Jolt/`) to idiomatic, safe Rust.
Upstream source code is not vendored, offline tests do not download it, and paid
agent runs are never launched automatically.

## Scope and Safe-Rust Policy

- **In-scope portable CPU engine (`Jolt/`):** `Core`, `Math`, `Geometry`,
  `AABBTree`, `TriangleSplitter`, `Skeleton`, `ObjectStream`, `Renderer`
  (data/trait recorder only), and all of `Physics` (`Body`, `Collision` shapes &
  `BroadPhaseQuadTree`, `Constraints` & `ContactConstraintManager`,
  `PhysicsSystem`, `IslandBuilder`, `StateRecorderImpl`, `Character`, `Vehicle`,
  `Ragdoll`, and `SoftBody`).
- **Excluded subsystems (`W-JOLT-GPU-COMPUTE`):** Platform GPU compute backends
  (`Jolt/Compute/{DX12,MTL,VK,WGPU}`, `Jolt/Compute/CPU`), HLSL shaders
  (`Jolt/Shaders/`), and the shader-macro-coupled `Jolt/Physics/Hair/` subsystem.
  Neither `RegisterTypes.cpp` nor `PhysicsSystem.cpp` depends on them.
- **Safe-Rust core + bounded unsafe allowance (`W-JOLT-CONTAINED-UNSAFE`):**
  - Every core physics crate MUST be **100% safe Rust** (`#![forbid(unsafe_code)]`).
  - At most **two small foundational crates** — `crates/jolt-simd` (optional
    `std::arch` SIMD vector/matrix kernels) and/or `crates/jolt-lowlevel`
    (optional aligned/atomic scratch or slot primitives) — may contain `unsafe`.
  - Every allowlisted crate using `unsafe` is deterministically checked by
    `verify-joltphysics-rust.mjs --policy` for:
    1. **100% safe public API** (zero `pub unsafe fn` or `pub unsafe trait`),
    2. `#![deny(unsafe_op_in_unsafe_fn)]` in `src/lib.rs`,
    3. a `// SAFETY:` justification comment on every `unsafe` block/impl,
    4. bounded size (`<= 2,500` production LOC and `<= 50` `unsafe` occurrences),
    5. focused unit tests (`#[test]`).
  - Zero `extern "C"`, zero `#[link(...)]`, zero C/C++ physics wrapper crates.

## Prepare the Source

Download and extract the pinned **v5.7.0** release archive from the AAMF
repository root:

```bash
mkdir -p tests/fixtures/joltphysics-rust-project/jolt-src
curl -fL https://github.com/jrouwe/JoltPhysics/archive/refs/tags/v5.7.0.tar.gz \
  -o tests/fixtures/joltphysics-rust-project/jolt-src/v5.7.0.tar.gz
tar -xzf tests/fixtures/joltphysics-rust-project/jolt-src/v5.7.0.tar.gz \
  -C tests/fixtures/joltphysics-rust-project/jolt-src
```

Build the deterministic C++ reference library (`libJolt.a`), standalone C++
oracle runner (`.lore-compdb/jolt-oracle-ref`), and Lore-validated
`compile_commands.json`:

```bash
node tests/fixtures/joltphysics-rust-project/prepare-joltphysics-source.mjs
```

Optionally capture and inspect the C++ reference oracle baseline standalone:

```bash
node tests/fixtures/joltphysics-rust-project/verify-joltphysics-rust.mjs --capture
```

## Differential Oracle Scenarios

`verify-joltphysics-rust.mjs` runs 12 deterministic scenarios at `dt = 1/60s`
(`JPH_CROSS_PLATFORM_DETERMINISTIC`, FMA disabled) across both C++ `jolt-oracle-ref`
and the migrated Rust `jolt-oracle` binary:

| Scenario | Subsystems Exercised |
|---|---|
| `freefall-bounce-sphere` | `SphereShape`, restitution, friction, contact settling |
| `box-stack-stability` | 6-box stack, `ContactConstraintManager`, warm-starting, sleeping |
| `grid-boxes-determinism` | 18-body 3×3×2 falling box grid with varied materials |
| `convex-hull-capsule-cylinder` | `ConvexHullShape`, `CapsuleShape`, `CylinderShape`, GJK/EPA, inclined ramp |
| `compound-and-mesh-terrain` | `StaticCompoundShape`, `MeshShape` BVH, active edges |
| `heightfield-collision` | `HeightFieldShape` grid terrain vs dynamic sphere & box |
| `hinge-and-distance-pendulum` | `HingeConstraint` + `DistanceConstraint` articulated chain |
| `sixdof-and-slider-mechanism` | `SixDOFConstraint` + `SliderConstraint` + `SpringSettings` |
| `raycast-and-shapecast-queries` | `NarrowPhaseQuery::CastRay` & `CastShape` hit fractions |
| `character-virtual-walk` | `CharacterVirtual` ground/step traversal & slope handling |
| `wheeled-vehicle-drive` | `VehicleConstraint` + `WheeledVehicleController` suspension & drive |
| `softbody-drop` | `SoftBody` XPBD deformable cube vs static floor |

## Validate and Run

```bash
npm run build
node dist/index.js preflight -c tests/fixtures/joltphysics-rust-project/migration.config.json --json

# Stage 0–1: index with Lore and produce the architecture plan for review
node dist/index.js run -c tests/fixtures/joltphysics-rust-project/migration.config.json --until plan
node dist/index.js visualize -c tests/fixtures/joltphysics-rust-project/migration.config.json

# Resume through Stage 2–4 (skeleton, parallel unit migration, full verification & oracle)
node dist/index.js resume -c tests/fixtures/joltphysics-rust-project/migration.config.json
node dist/index.js visualize -c tests/fixtures/joltphysics-rust-project/migration.config.json
node dist/index.js inspect -c tests/fixtures/joltphysics-rust-project/migration.config.json
```
