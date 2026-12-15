#!/usr/bin/env node
/**
 * Prepare upstream jrouwe/JoltPhysics v5.7.0 for AAMF Stage 0 SCIP indexing and
 * C++ <-> Rust differential oracle runs.
 *
 * 1. Configures an out-of-tree CMake build in `.lore-compdb` targeting the
 *    portable deterministic CPU profile (`CROSS_PLATFORM_DETERMINISTIC=ON`,
 *    `DOUBLE_PRECISION=OFF`, GPU compute backends disabled, LTO disabled).
 * 2. Builds the C++ reference static library `libJolt.a`.
 * 3. Compiles the standalone C++ reference oracle driver (`jolt-oracle-ref`)
 *    into `.lore-compdb/jolt-oracle-ref` so `--capture` can execute under
 *    read-only source confinement without writing into the source tree.
 * 4. Emits a filtered `compile_commands.json` at the checkout root covering all
 *    in-scope `Jolt/` C++ translation units (excluding `Compute/`, `Shaders/`,
 *    and `Physics/Hair/`) and validates it with `@jafreck/lore`.
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { cpus } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverCompilationDatabase, loadCompilationDatabase } from '@jafreck/lore';

const JOLT_VERSION = process.env.JOLT_VERSION ?? '5.7.0';

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with status ${result.status ?? 'unknown'}`);
  }
}

function capture(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} exited with status ${result.status ?? 'unknown'}: ${result.stderr}`);
  }
  return result.stdout;
}

function isWithin(root, candidate) {
  const rel = relative(root, candidate);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

/**
 * Self-contained C++17 reference oracle runner linked against `libJolt.a`.
 * Mirrors the exact 12 deterministic scenarios and JSON output schema that the
 * Rust `jolt-oracle` binary must reproduce.
 */
const JOLT_ORACLE_REF_CPP = `
#include <Jolt/Jolt.h>
#include <Jolt/RegisterTypes.h>
#include <Jolt/Core/Factory.h>
#include <Jolt/Core/TempAllocator.h>
#include <Jolt/Core/JobSystemSingleThreaded.h>
#include <Jolt/Physics/PhysicsSettings.h>
#include <Jolt/Physics/PhysicsSystem.h>
#include <Jolt/Physics/Collision/Shape/BoxShape.h>
#include <Jolt/Physics/Collision/Shape/SphereShape.h>
#include <Jolt/Physics/Collision/Shape/CapsuleShape.h>
#include <Jolt/Physics/Collision/Shape/CylinderShape.h>
#include <Jolt/Physics/Collision/Shape/ConvexHullShape.h>
#include <Jolt/Physics/Collision/Shape/StaticCompoundShape.h>
#include <Jolt/Physics/Collision/Shape/MeshShape.h>
#include <Jolt/Physics/Collision/Shape/HeightFieldShape.h>
#include <Jolt/Physics/Collision/RayCast.h>
#include <Jolt/Physics/Collision/CastResult.h>
#include <Jolt/Physics/Collision/ShapeCast.h>
#include <Jolt/Physics/Collision/CollisionCollectorImpl.h>
#include <Jolt/Physics/Body/BodyCreationSettings.h>
#include <Jolt/Physics/Body/BodyActivationListener.h>
#include <Jolt/Physics/Constraints/HingeConstraint.h>
#include <Jolt/Physics/Constraints/DistanceConstraint.h>
#include <Jolt/Physics/Constraints/FixedConstraint.h>
#include <Jolt/Physics/Constraints/SixDOFConstraint.h>
#include <Jolt/Physics/Constraints/SliderConstraint.h>
#include <Jolt/Physics/Character/CharacterVirtual.h>
#include <Jolt/Physics/Vehicle/VehicleConstraint.h>
#include <Jolt/Physics/Vehicle/WheeledVehicleController.h>
#include <Jolt/Physics/SoftBody/SoftBodyCreationSettings.h>
#include <Jolt/Physics/SoftBody/SoftBodySharedSettings.h>
#include <Jolt/Physics/SoftBody/SoftBodyMotionProperties.h>

#include <cmath>
#include <cstdio>
#include <cstring>
#include <iomanip>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

JPH_SUPPRESS_WARNINGS
using namespace JPH;

namespace Layers {
  static constexpr ObjectLayer NON_MOVING = 0;
  static constexpr ObjectLayer MOVING = 1;
  static constexpr ObjectLayer NUM_LAYERS = 2;
}

namespace BroadPhaseLayers {
  static constexpr BroadPhaseLayer NON_MOVING(0);
  static constexpr BroadPhaseLayer MOVING(1);
  static constexpr uint NUM_LAYERS = 2;
}

class BPLayerInterfaceImpl final : public BroadPhaseLayerInterface {
public:
  BPLayerInterfaceImpl() {
    mMap[Layers::NON_MOVING] = BroadPhaseLayers::NON_MOVING;
    mMap[Layers::MOVING] = BroadPhaseLayers::MOVING;
  }
  uint GetNumBroadPhaseLayers() const override { return BroadPhaseLayers::NUM_LAYERS; }
  BroadPhaseLayer GetBroadPhaseLayer(ObjectLayer inLayer) const override { return mMap[inLayer]; }
#if defined(JPH_EXTERNAL_PROFILE) || defined(JPH_PROFILE_ENABLED)
  const char *GetBroadPhaseLayerName(BroadPhaseLayer inLayer) const override {
    return inLayer == BroadPhaseLayers::NON_MOVING ? "NON_MOVING" : "MOVING";
  }
#endif
private:
  BroadPhaseLayer mMap[Layers::NUM_LAYERS];
};

class ObjVsBPLayerFilterImpl : public ObjectVsBroadPhaseLayerFilter {
public:
  bool ShouldCollide(ObjectLayer inL1, BroadPhaseLayer inL2) const override {
    if (inL1 == Layers::NON_MOVING) return inL2 == BroadPhaseLayers::MOVING;
    return true;
  }
};

class ObjLayerPairFilterImpl : public ObjectLayerPairFilter {
public:
  bool ShouldCollide(ObjectLayer inL1, ObjectLayer inL2) const override {
    if (inL1 == Layers::NON_MOVING) return inL2 == Layers::MOVING;
    return true;
  }
};

struct World {
  TempAllocatorImpl temp{16 * 1024 * 1024};
  JobSystemSingleThreaded jobs{cMaxPhysicsJobs};
  BPLayerInterfaceImpl bpInterface;
  ObjVsBPLayerFilterImpl objVsBp;
  ObjLayerPairFilterImpl objPair;
  PhysicsSystem system;

  World() {
    system.Init(1024, 0, 2048, 2048, bpInterface, objVsBp, objPair);
    system.SetGravity(Vec3(0.0f, -9.81f, 0.0f));
  }

  BodyID addFloor(float y = -1.0f, float halfExtent = 50.0f, float friction = 0.5f, float restitution = 0.0f) {
    BodyCreationSettings bcs(new BoxShape(Vec3(halfExtent, 1.0f, halfExtent)), RVec3(0.0, y, 0.0), Quat::sIdentity(), EMotionType::Static, Layers::NON_MOVING);
    bcs.mFriction = friction;
    bcs.mRestitution = restitution;
    return system.GetBodyInterface().CreateAndAddBody(bcs, EActivation::DontActivate);
  }

  void step(int count, float dt = 1.0f / 60.0f) {
    for (int i = 0; i < count; ++i) {
      system.Update(dt, 1, &temp, &jobs);
    }
  }
};

static std::string fmtFloat(double v) {
  if (!std::isfinite(v)) return "null";
  if (std::fabs(v) < 1e-12) v = 0.0;
  std::ostringstream os;
  os << std::setprecision(9) << v;
  return os.str();
}

static std::string snapshotBody(const Body &b, const std::string &name) {
  RVec3 p = b.GetCenterOfMassPosition();
  Quat q = b.GetRotation();
  Vec3 lv = b.GetLinearVelocity();
  Vec3 av = b.GetAngularVelocity();
  AABox bounds = b.GetWorldSpaceBounds();
  std::ostringstream os;
  os << "{\\"name\\":\\"" << name << "\\","
     << "\\"active\\":" << (b.IsActive() ? "true" : "false") << ","
     << "\\"pos\\":[" << fmtFloat(p.GetX()) << "," << fmtFloat(p.GetY()) << "," << fmtFloat(p.GetZ()) << "],"
     << "\\"rot\\":[" << fmtFloat(q.GetX()) << "," << fmtFloat(q.GetY()) << "," << fmtFloat(q.GetZ()) << "," << fmtFloat(q.GetW()) << "],"
     << "\\"linVel\\":[" << fmtFloat(lv.GetX()) << "," << fmtFloat(lv.GetY()) << "," << fmtFloat(lv.GetZ()) << "],"
     << "\\"angVel\\":[" << fmtFloat(av.GetX()) << "," << fmtFloat(av.GetY()) << "," << fmtFloat(av.GetZ()) << "],"
     << "\\"boundsMin\\":[" << fmtFloat(bounds.mMin.GetX()) << "," << fmtFloat(bounds.mMin.GetY()) << "," << fmtFloat(bounds.mMin.GetZ()) << "],"
     << "\\"boundsMax\\":[" << fmtFloat(bounds.mMax.GetX()) << "," << fmtFloat(bounds.mMax.GetY()) << "," << fmtFloat(bounds.mMax.GetZ()) << "]}";
  return os.str();
}

static std::string recordSteps(
    World &w,
    const std::vector<std::pair<std::string, BodyID>> &tracked,
    const std::vector<int> &checkpoints,
    float dt = 1.0f / 60.0f) {
  std::ostringstream os;
  os << "[";
  int currentStep = 0;
  for (size_t c = 0; c < checkpoints.size(); ++c) {
    int target = checkpoints[c];
    if (target > currentStep) {
      w.step(target - currentStep, dt);
      currentStep = target;
    }
    if (c > 0) os << ",";
    os << "{\\"step\\":" << currentStep << ",\\"bodies\\":[";
    for (size_t i = 0; i < tracked.size(); ++i) {
      if (i > 0) os << ",";
      BodyLockRead lock(w.system.GetBodyLockInterface(), tracked[i].second);
      os << snapshotBody(lock.GetBody(), tracked[i].first);
    }
    os << "]}";
  }
  os << "]";
  return os.str();
}

static std::string runScenario(const std::string &id) {
  const float dt = 1.0f / 60.0f;
  const std::vector<int> cp = {0, 30, 60, 120};
  std::ostringstream out;
  out << "{\\"id\\":\\"" << id << "\\",";

  if (id == "freefall-bounce-sphere") {
    World w;
    w.addFloor(-1.0f, 50.0f, 0.5f, 0.6f);
    BodyCreationSettings s(new SphereShape(0.5f), RVec3(0.0, 5.0, 0.0), Quat::sIdentity(), EMotionType::Dynamic, Layers::MOVING);
    s.mRestitution = 0.6f;
    s.mFriction = 0.3f;
    s.mLinearVelocity = Vec3(1.5f, 0.0f, -0.5f);
    BodyID bid = w.system.GetBodyInterface().CreateAndAddBody(s, EActivation::Activate);
    w.system.OptimizeBroadPhase();
    out << "\\"snapshots\\":" << recordSteps(w, {{"sphere", bid}}, cp, dt);
  } else if (id == "box-stack-stability") {
    World w;
    w.addFloor(-1.0f, 50.0f, 0.7f, 0.0f);
    std::vector<std::pair<std::string, BodyID>> tracked;
    for (int i = 0; i < 6; ++i) {
      BodyCreationSettings b(new BoxShape(Vec3(0.5f, 0.5f, 0.5f)), RVec3(0.0, 0.55 + i * 1.02, 0.0), Quat::sIdentity(), EMotionType::Dynamic, Layers::MOVING);
      b.mFriction = 0.7f;
      BodyID bid = w.system.GetBodyInterface().CreateAndAddBody(b, EActivation::Activate);
      tracked.push_back({"box_" + std::to_string(i), bid});
    }
    w.system.OptimizeBroadPhase();
    out << "\\"snapshots\\":" << recordSteps(w, tracked, cp, dt);
  } else if (id == "grid-boxes-determinism") {
    World w;
    w.addFloor(-1.0f, 50.0f, 0.6f, 0.2f);
    std::vector<std::pair<std::string, BodyID>> tracked;
    int idx = 0;
    for (int y = 0; y < 2; ++y) {
      for (int x = -1; x <= 1; ++x) {
        for (int z = -1; z <= 1; ++z) {
          BodyCreationSettings b(new BoxShape(Vec3(0.45f, 0.45f, 0.45f)),
            RVec3(x * 1.15, 1.5 + y * 1.3, z * 1.15),
            Quat::sRotation(Vec3(0.0f, 1.0f, 0.0f), 0.1f * float(idx)),
            EMotionType::Dynamic, Layers::MOVING);
          b.mRestitution = 0.05f * float(idx % 5);
          b.mFriction = 0.4f + 0.05f * float(idx % 4);
          BodyID bid = w.system.GetBodyInterface().CreateAndAddBody(b, EActivation::Activate);
          tracked.push_back({"grid_" + std::to_string(idx++), bid});
        }
      }
    }
    w.system.OptimizeBroadPhase();
    out << "\\"snapshots\\":" << recordSteps(w, tracked, {0, 30, 60, 90}, dt);
  } else if (id == "convex-hull-capsule-cylinder") {
    World w;
    BodyCreationSettings ramp(new BoxShape(Vec3(12.0f, 0.5f, 6.0f)), RVec3(0.0, 0.0, 0.0),
      Quat::sRotation(Vec3(0.0f, 0.0f, 1.0f), -0.25f), EMotionType::Static, Layers::NON_MOVING);
    ramp.mFriction = 0.35f;
    w.system.GetBodyInterface().CreateAndAddBody(ramp, EActivation::DontActivate);
    Array<Vec3> pts = {
      Vec3(-0.5f,-0.5f,-0.5f), Vec3(0.5f,-0.5f,-0.5f), Vec3(-0.5f,0.5f,-0.5f), Vec3(0.5f,0.5f,-0.5f),
      Vec3(-0.4f,-0.4f,0.6f), Vec3(0.4f,-0.4f,0.6f), Vec3(0.0f,0.7f,0.4f)
    };
    ShapeRefC hull = ConvexHullShapeSettings(pts).Create().Get();
    BodyCreationSettings bHull(hull, RVec3(-3.0, 3.0, 0.0), Quat::sIdentity(), EMotionType::Dynamic, Layers::MOVING);
    BodyCreationSettings bCap(new CapsuleShape(0.6f, 0.35f), RVec3(0.0, 3.0, 1.5), Quat::sRotation(Vec3(1.0f, 0.0f, 0.0f), 0.4f), EMotionType::Dynamic, Layers::MOVING);
    BodyCreationSettings bCyl(new CylinderShape(0.5f, 0.4f), RVec3(0.0, 3.0, -1.5), Quat::sIdentity(), EMotionType::Dynamic, Layers::MOVING);
    BodyID idH = w.system.GetBodyInterface().CreateAndAddBody(bHull, EActivation::Activate);
    BodyID idC = w.system.GetBodyInterface().CreateAndAddBody(bCap, EActivation::Activate);
    BodyID idY = w.system.GetBodyInterface().CreateAndAddBody(bCyl, EActivation::Activate);
    w.system.OptimizeBroadPhase();
    out << "\\"snapshots\\":" << recordSteps(w, {{"hull", idH}, {"capsule", idC}, {"cylinder", idY}}, cp, dt);
  } else if (id == "compound-and-mesh-terrain") {
    World w;
    TriangleList tris;
    const int N = 6;
    const float S = 2.0f;
    auto h = [](int ix, int iz) { float dx = float(ix - 3), dz = float(iz - 3); return 0.08f * (dx * dx + dz * dz); };
    for (int ix = 0; ix < N; ++ix) {
      for (int iz = 0; iz < N; ++iz) {
        Float3 v00((ix - 3) * S, h(ix, iz), (iz - 3) * S);
        Float3 v10((ix - 2) * S, h(ix + 1, iz), (iz - 3) * S);
        Float3 v01((ix - 3) * S, h(ix, iz + 1), (iz - 2) * S);
        Float3 v11((ix - 2) * S, h(ix + 1, iz + 1), (iz - 2) * S);
        tris.push_back(Triangle(v00, v01, v11));
        tris.push_back(Triangle(v00, v11, v10));
      }
    }
    ShapeRefC mesh = MeshShapeSettings(tris).Create().Get();
    BodyCreationSettings terrain(mesh, RVec3::sZero(), Quat::sIdentity(), EMotionType::Static, Layers::NON_MOVING);
    w.system.GetBodyInterface().CreateAndAddBody(terrain, EActivation::DontActivate);
    StaticCompoundShapeSettings comp;
    comp.AddShape(Vec3(-0.5f, 0.0f, 0.0f), Quat::sIdentity(), new BoxShape(Vec3(0.4f, 0.3f, 0.3f)));
    comp.AddShape(Vec3(0.5f, 0.2f, 0.0f), Quat::sIdentity(), new SphereShape(0.35f));
    BodyCreationSettings body(comp.Create().Get(), RVec3(-2.5, 4.0, -1.5), Quat::sIdentity(), EMotionType::Dynamic, Layers::MOVING);
    BodyID bid = w.system.GetBodyInterface().CreateAndAddBody(body, EActivation::Activate);
    w.system.OptimizeBroadPhase();
    out << "\\"snapshots\\":" << recordSteps(w, {{"compound", bid}}, cp, dt);
  } else if (id == "heightfield-collision") {
    World w;
    const int N = 16;
    std::vector<float> samples(N * N);
    for (int z = 0; z < N; ++z) {
      for (int x = 0; x < N; ++x) {
        samples[z * N + x] = 0.5f * std::sin(0.4f * float(x)) + 0.3f * std::cos(0.4f * float(z));
      }
    }
    HeightFieldShapeSettings hfs(samples.data(), Vec3(-8.0f, 0.0f, -8.0f), Vec3(1.0f, 1.0f, 1.0f), N);
    BodyCreationSettings terrain(hfs.Create().Get(), RVec3::sZero(), Quat::sIdentity(), EMotionType::Static, Layers::NON_MOVING);
    w.system.GetBodyInterface().CreateAndAddBody(terrain, EActivation::DontActivate);
    BodyCreationSettings s1(new SphereShape(0.5f), RVec3(-2.0, 3.5, 0.0), Quat::sIdentity(), EMotionType::Dynamic, Layers::MOVING);
    BodyCreationSettings s2(new BoxShape(Vec3(0.4f, 0.4f, 0.4f)), RVec3(2.0, 3.5, 1.0), Quat::sIdentity(), EMotionType::Dynamic, Layers::MOVING);
    BodyID id1 = w.system.GetBodyInterface().CreateAndAddBody(s1, EActivation::Activate);
    BodyID id2 = w.system.GetBodyInterface().CreateAndAddBody(s2, EActivation::Activate);
    w.system.OptimizeBroadPhase();
    out << "\\"snapshots\\":" << recordSteps(w, {{"hf_sphere", id1}, {"hf_box", id2}}, cp, dt);
  } else if (id == "hinge-and-distance-pendulum") {
    World w;
    BodyCreationSettings anchorCfg(new BoxShape(Vec3(0.3f, 0.3f, 0.3f)), RVec3(0.0, 6.0, 0.0), Quat::sIdentity(), EMotionType::Static, Layers::NON_MOVING);
    BodyCreationSettings link1Cfg(new BoxShape(Vec3(0.8f, 0.2f, 0.2f)), RVec3(0.8, 6.0, 0.0), Quat::sIdentity(), EMotionType::Dynamic, Layers::MOVING);
    BodyCreationSettings bobCfg(new SphereShape(0.4f), RVec3(2.6, 5.2, 0.0), Quat::sIdentity(), EMotionType::Dynamic, Layers::MOVING);
    Body *anchor = w.system.GetBodyInterface().CreateBody(anchorCfg);
    Body *link1 = w.system.GetBodyInterface().CreateBody(link1Cfg);
    Body *bob = w.system.GetBodyInterface().CreateBody(bobCfg);
    w.system.GetBodyInterface().AddBody(anchor->GetID(), EActivation::DontActivate);
    w.system.GetBodyInterface().AddBody(link1->GetID(), EActivation::Activate);
    w.system.GetBodyInterface().AddBody(bob->GetID(), EActivation::Activate);
    HingeConstraintSettings hinge;
    hinge.mPoint1 = hinge.mPoint2 = RVec3(0.0, 6.0, 0.0);
    hinge.mHingeAxis1 = hinge.mHingeAxis2 = Vec3::sAxisZ();
    hinge.mNormalAxis1 = hinge.mNormalAxis2 = Vec3::sAxisX();
    w.system.AddConstraint(hinge.Create(*anchor, *link1));
    DistanceConstraintSettings dist;
    dist.mPoint1 = RVec3(1.6, 6.0, 0.0);
    dist.mPoint2 = RVec3(2.6, 5.2, 0.0);
    w.system.AddConstraint(dist.Create(*link1, *bob));
    w.system.OptimizeBroadPhase();
    out << "\\"snapshots\\":" << recordSteps(w, {{"link1", link1->GetID()}, {"bob", bob->GetID()}}, cp, dt);
  } else if (id == "sixdof-and-slider-mechanism") {
    World w;
    BodyCreationSettings baseCfg(new BoxShape(Vec3(0.4f, 0.4f, 0.4f)), RVec3(0.0, 4.0, 0.0), Quat::sIdentity(), EMotionType::Static, Layers::NON_MOVING);
    BodyCreationSettings sliderCfg(new BoxShape(Vec3(0.4f, 0.4f, 0.4f)), RVec3(1.5, 4.0, 0.0), Quat::sIdentity(), EMotionType::Dynamic, Layers::MOVING);
    BodyCreationSettings massCfg(new SphereShape(0.35f), RVec3(1.5, 2.5, 0.0), Quat::sIdentity(), EMotionType::Dynamic, Layers::MOVING);
    Body *base = w.system.GetBodyInterface().CreateBody(baseCfg);
    Body *slider = w.system.GetBodyInterface().CreateBody(sliderCfg);
    Body *mass = w.system.GetBodyInterface().CreateBody(massCfg);
    w.system.GetBodyInterface().AddBody(base->GetID(), EActivation::DontActivate);
    w.system.GetBodyInterface().AddBody(slider->GetID(), EActivation::Activate);
    w.system.GetBodyInterface().AddBody(mass->GetID(), EActivation::Activate);
    SliderConstraintSettings sc;
    sc.mAutoDetectPoint = true;
    sc.SetSliderAxis(Vec3(1.0f, -0.3f, 0.0f).Normalized());
    sc.mLimitsMin = -2.0f;
    sc.mLimitsMax = 2.0f;
    sc.mLimitsSpringSettings.mFrequency = 2.0f;
    sc.mLimitsSpringSettings.mDamping = 0.2f;
    w.system.AddConstraint(sc.Create(*base, *slider));
    SixDOFConstraintSettings sd;
    sd.mPosition1 = sd.mPosition2 = RVec3(1.5, 3.2, 0.0);
    sd.MakeFixedAxis(SixDOFConstraintSettings::TranslationX);
    sd.MakeFixedAxis(SixDOFConstraintSettings::TranslationZ);
    sd.SetLimitedAxis(SixDOFConstraintSettings::TranslationY, -0.8f, 0.8f);
    sd.mLimitsSpringSettings[SixDOFConstraintSettings::TranslationY].mFrequency = 3.0f;
    sd.mLimitsSpringSettings[SixDOFConstraintSettings::TranslationY].mDamping = 0.15f;
    w.system.AddConstraint(sd.Create(*slider, *mass));
    w.system.OptimizeBroadPhase();
    out << "\\"snapshots\\":" << recordSteps(w, {{"slider", slider->GetID()}, {"mass", mass->GetID()}}, cp, dt);
  } else if (id == "raycast-and-shapecast-queries") {
    World w;
    w.addFloor(-1.0f, 50.0f);
    BodyCreationSettings b(new BoxShape(Vec3(1.0f, 1.0f, 1.0f)), RVec3(0.0, 2.0, 0.0), Quat::sIdentity(), EMotionType::Static, Layers::NON_MOVING);
    BodyCreationSettings s(new SphereShape(0.75f), RVec3(3.0, 2.0, 0.0), Quat::sIdentity(), EMotionType::Static, Layers::NON_MOVING);
    w.system.GetBodyInterface().CreateAndAddBody(b, EActivation::DontActivate);
    w.system.GetBodyInterface().CreateAndAddBody(s, EActivation::DontActivate);
    w.system.OptimizeBroadPhase();
    RRayCast ray1{RVec3(-5.0, 2.0, 0.0), Vec3(10.0f, 0.0f, 0.0f)};
    RayCastResult hit1;
    bool ok1 = w.system.GetNarrowPhaseQuery().CastRay(ray1, hit1);
    RRayCast ray2{RVec3(3.0, 6.0, 0.0), Vec3(0.0f, -10.0f, 0.0f)};
    RayCastResult hit2;
    bool ok2 = w.system.GetNarrowPhaseQuery().CastRay(ray2, hit2);
    RefConst<Shape> castSphere = new SphereShape(0.4f);
    RShapeCast sc = RShapeCast::sFromWorldTransform(castSphere, Vec3::sReplicate(1.0f), RMat44::sTranslation(RVec3(0.0, 6.0, 0.0)), Vec3(0.0f, -8.0f, 0.0f));
    ClosestHitCollisionCollector<CastShapeCollector> scCol;
    w.system.GetNarrowPhaseQuery().CastShape(sc, ShapeCastSettings(), RVec3::sZero(), scCol);
    out << "\\"queries\\":{"
        << "\\"ray1Hit\\":" << (ok1 ? "true" : "false") << ",\\"ray1Fraction\\":" << fmtFloat(ok1 ? hit1.mFraction : -1.0) << ","
        << "\\"ray2Hit\\":" << (ok2 ? "true" : "false") << ",\\"ray2Fraction\\":" << fmtFloat(ok2 ? hit2.mFraction : -1.0) << ","
        << "\\"shapeCastHit\\":" << (scCol.HadHit() ? "true" : "false") << ",\\"shapeCastFraction\\":" << fmtFloat(scCol.HadHit() ? scCol.mHit.mFraction : -1.0)
        << "}";
  } else if (id == "character-virtual-walk") {
    World w;
    w.addFloor(-1.0f, 50.0f);
    BodyCreationSettings stepBox(new BoxShape(Vec3(2.0f, 0.15f, 4.0f)), RVec3(3.0, 0.15, 0.0), Quat::sIdentity(), EMotionType::Static, Layers::NON_MOVING);
    w.system.GetBodyInterface().CreateAndAddBody(stepBox, EActivation::DontActivate);
    w.system.OptimizeBroadPhase();
    CharacterVirtualSettings cvs;
    cvs.mShape = new CapsuleShape(0.6f, 0.3f);
    cvs.mMaxSlopeAngle = DegreesToRadians(45.0f);
    Ref<CharacterVirtual> ch = new CharacterVirtual(&cvs, RVec3(0.0, 1.0, 0.0), Quat::sIdentity(), &w.system);
    CharacterVirtual::ExtendedUpdateSettings ext;
    out << "\\"snapshots\\":[";
    int cur = 0;
    for (size_t c = 0; c < cp.size(); ++c) {
      while (cur < cp[c]) {
        Vec3 vel = ch->GetLinearVelocity();
        vel.SetX(3.0f);
        vel.SetY(ch->GetGroundState() == CharacterBase::EGroundState::OnGround ? 0.0f : vel.GetY() - 9.81f * dt);
        vel.SetZ(0.0f);
        ch->SetLinearVelocity(vel);
        ch->ExtendedUpdate(dt, w.system.GetGravity(), ext, w.system.GetDefaultBroadPhaseLayerFilter(Layers::MOVING), w.system.GetDefaultLayerFilter(Layers::MOVING), {}, {}, w.temp);
        ++cur;
      }
      if (c > 0) out << ",";
      RVec3 p = ch->GetPosition();
      Vec3 v = ch->GetLinearVelocity();
      out << "{\\"step\\":" << cur << ",\\"bodies\\":[{\\"name\\":\\"character\\",\\"active\\":true,"
          << "\\"pos\\":[" << fmtFloat(p.GetX()) << "," << fmtFloat(p.GetY()) << "," << fmtFloat(p.GetZ()) << "],"
          << "\\"rot\\":[0,0,0,1],"
          << "\\"linVel\\":[" << fmtFloat(v.GetX()) << "," << fmtFloat(v.GetY()) << "," << fmtFloat(v.GetZ()) << "],"
          << "\\"angVel\\":[0,0,0],\\"boundsMin\\":[0,0,0],\\"boundsMax\\":[0,0,0]}]}";
    }
    out << "]";
  } else if (id == "wheeled-vehicle-drive") {
    World w;
    w.addFloor(-1.0f, 200.0f, 1.0f, 0.0f);
    BodyCreationSettings carCfg(new BoxShape(Vec3(0.9f, 0.4f, 2.0f)), RVec3(0.0, 1.0, 0.0), Quat::sIdentity(), EMotionType::Dynamic, Layers::MOVING);
    carCfg.mOverrideMassProperties = EOverrideMassProperties::CalculateInertia;
    carCfg.mMassPropertiesOverride.mMass = 1200.0f;
    Body *car = w.system.GetBodyInterface().CreateBody(carCfg);
    w.system.GetBodyInterface().AddBody(car->GetID(), EActivation::Activate);
    VehicleConstraintSettings vcs;
    auto makeWheel = [](Vec3 pos, bool steer) {
      WheelSettingsWV *ws = new WheelSettingsWV();
      ws->mPosition = pos;
      ws->mSuspensionDirection = Vec3(0.0f, -1.0f, 0.0f);
      ws->mSuspensionMinLength = 0.2f;
      ws->mSuspensionMaxLength = 0.5f;
      ws->mRadius = 0.35f;
      ws->mWidth = 0.2f;
      ws->mMaxSteerAngle = steer ? DegreesToRadians(30.0f) : 0.0f;
      return ws;
    };
    vcs.mWheels = {
      makeWheel(Vec3(-0.85f, -0.2f, 1.4f), true),
      makeWheel(Vec3( 0.85f, -0.2f, 1.4f), true),
      makeWheel(Vec3(-0.85f, -0.2f,-1.4f), false),
      makeWheel(Vec3( 0.85f, -0.2f,-1.4f), false),
    };
    WheeledVehicleControllerSettings *ctrl = new WheeledVehicleControllerSettings();
    ctrl->mDifferentials.resize(1);
    ctrl->mDifferentials[0].mLeftWheel = 2;
    ctrl->mDifferentials[0].mRightWheel = 3;
    vcs.mController = ctrl;
    Ref<VehicleConstraint> vc = new VehicleConstraint(*car, vcs);
    vc->SetVehicleCollisionTester(new VehicleCollisionTesterRay(Layers::MOVING));
    w.system.AddConstraint(vc);
    w.system.AddStepListener(vc);
    static_cast<WheeledVehicleController *>(vc->GetController())->SetDriverInput(0.75f, 0.1f, 0.0f, 0.0f);
    w.system.OptimizeBroadPhase();
    out << "\\"snapshots\\":" << recordSteps(w, {{"chassis", car->GetID()}}, cp, dt);
  } else if (id == "softbody-drop") {
    World w;
    w.addFloor(-1.0f, 50.0f, 0.6f, 0.0f);
    Ref<SoftBodySharedSettings> sbs = SoftBodySharedSettings::sCreateCube(3, 0.5f);
    SoftBodyCreationSettings sbcs(sbs, RVec3(0.0, 3.0, 0.0), Quat::sIdentity(), Layers::MOVING);
    sbcs.mNumIterations = 5;
    BodyID sbid = w.system.GetBodyInterface().CreateAndAddSoftBody(sbcs, EActivation::Activate);
    w.system.OptimizeBroadPhase();
    out << "\\"snapshots\\":" << recordSteps(w, {{"soft_cube", sbid}}, cp, dt);
  } else {
    std::cerr << "Unknown scenario: " << id << "\\n";
    std::exit(2);
  }

  out << "}";
  return out.str();
}

int main(int argc, char **argv) {
  std::string scenario = "all";
  for (int i = 1; i < argc; ++i) {
    if (std::strcmp(argv[i], "--scenario") == 0 && i + 1 < argc) {
      scenario = argv[++i];
    }
  }

  RegisterDefaultAllocator();
  Factory::sInstance = new Factory();
  RegisterTypes();

  const std::vector<std::string> all = {
    "freefall-bounce-sphere",
    "box-stack-stability",
    "grid-boxes-determinism",
    "convex-hull-capsule-cylinder",
    "compound-and-mesh-terrain",
    "heightfield-collision",
    "hinge-and-distance-pendulum",
    "sixdof-and-slider-mechanism",
    "raycast-and-shapecast-queries",
    "character-virtual-walk",
    "wheeled-vehicle-drive",
    "softbody-drop",
  };

  std::vector<std::string> selected = (scenario == "all") ? all : std::vector<std::string>{scenario};
  std::cout << "{\\"engine\\":\\"jolt-cpp\\",\\"version\\":\\"5.7.0\\",\\"scenarios\\":[";
  for (size_t i = 0; i < selected.size(); ++i) {
    if (i > 0) std::cout << ",";
    std::cout << runScenario(selected[i]);
  }
  std::cout << "]}\\n";

  UnregisterTypes();
  delete Factory::sInstance;
  Factory::sInstance = nullptr;
  return 0;
}
`;

const fixtureRoot = realpathSync(dirname(fileURLToPath(import.meta.url)));
const candidateSource = resolve(fixtureRoot, 'jolt-src', `JoltPhysics-${JOLT_VERSION}`);
if (!existsSync(candidateSource)) {
  throw new Error(
    `JoltPhysics v${JOLT_VERSION} source checkout not found at ${candidateSource}. ` +
    'Follow tests/fixtures/joltphysics-rust-project/README.md to download and extract the pinned release first.',
  );
}
const sourceRoot = realpathSync(candidateSource);
if (sourceRoot === fixtureRoot || !isWithin(fixtureRoot, sourceRoot)) {
  throw new Error(`Refusing to prepare a JoltPhysics checkout outside the fixture: ${sourceRoot}`);
}

const buildDir = resolve(sourceRoot, '.lore-compdb');
const rootCompdbPath = resolve(sourceRoot, 'compile_commands.json');

await rm(rootCompdbPath, { force: true });
await mkdir(buildDir, { recursive: true });

run('cmake', [
  '-S', join(sourceRoot, 'Build'),
  '-B', buildDir,
  '-DCMAKE_BUILD_TYPE=Release',
  '-DCMAKE_EXPORT_COMPILE_COMMANDS=ON',
  '-DCMAKE_CXX_COMPILER=clang++',
  '-DCROSS_PLATFORM_DETERMINISTIC=ON',
  '-DDOUBLE_PRECISION=OFF',
  '-DUSE_ASSERTS=OFF',
  '-DENABLE_OBJECT_STREAM=ON',
  '-DDEBUG_RENDERER_IN_DEBUG_AND_RELEASE=ON',
  '-DDISABLE_CUSTOM_ALLOCATOR=ON',
  '-DINTERPROCEDURAL_OPTIMIZATION=OFF',
  '-DJPH_USE_DX12=OFF',
  '-DJPH_USE_VK=OFF',
  '-DJPH_USE_MTL=OFF',
  '-DJPH_USE_CPU_COMPUTE=OFF',
  '-DTARGET_UNIT_TESTS=OFF',
  '-DTARGET_HELLO_WORLD=OFF',
  '-DTARGET_PERFORMANCE_TEST=OFF',
  '-DTARGET_SAMPLES=OFF',
  '-DTARGET_VIEWER=OFF',
], sourceRoot);

const jobs = String(Math.max(1, cpus().length));
run('cmake', ['--build', buildDir, '--parallel', jobs, '--target', 'Jolt'], sourceRoot);

// Build the standalone C++ reference oracle driver inside `.lore-compdb`.
const refCppPath = join(buildDir, 'jolt-oracle-ref.cpp');
const refBinPath = join(buildDir, 'jolt-oracle-ref');
const libJoltPath = join(buildDir, 'libJolt.a');
if (!existsSync(libJoltPath)) {
  throw new Error(`Expected built Jolt static library at ${libJoltPath}`);
}
await writeFile(refCppPath, JOLT_ORACLE_REF_CPP, 'utf8');

const cxxArgs = [
  '-std=c++17',
  '-O2',
  '-DJPH_CROSS_PLATFORM_DETERMINISTIC',
  '-DJPH_OBJECT_LAYER_BITS=16',
  '-DJPH_OBJECT_STREAM',
  '-DJPH_DEBUG_RENDERER',
  '-DJPH_DISABLE_CUSTOM_ALLOCATOR',
  `-I${sourceRoot}`,
  refCppPath,
  libJoltPath,
  '-pthread',
  '-o', refBinPath,
];
run('clang++', cxxArgs, sourceRoot);

// Emit filtered root compile_commands.json covering only in-scope Jolt/ C++ TUs.
const rawCompdb = JSON.parse(await readFile(join(buildDir, 'compile_commands.json'), 'utf8'));
const macosSysroot = process.platform === 'darwin'
  ? capture('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], sourceRoot).trim()
  : undefined;

const EXCLUDED_SUBPATHS = [
  'Jolt/Compute/',
  'Jolt/Shaders/',
  'Jolt/Physics/Hair/',
];

const filteredEntries = [];
for (const entry of rawCompdb) {
  const absFile = resolve(entry.directory, entry.file);
  if (!isWithin(sourceRoot, absFile)) continue;
  const rel = relative(sourceRoot, absFile).replaceAll('\\', '/');
  if (!rel.startsWith('Jolt/')) continue;
  if (EXCLUDED_SUBPATHS.some((prefix) => rel.startsWith(prefix))) continue;

  let command = entry.command;
  if (macosSysroot && command && !command.includes('-isysroot')) {
    command = `${command} -isysroot ${macosSysroot}`;
  }
  filteredEntries.push({
    ...entry,
    file: absFile,
    ...(command ? { command } : {}),
  });
}

if (filteredEntries.length === 0) {
  throw new Error('Filtered compile_commands.json has zero in-scope Jolt/ translation units.');
}

await writeFile(rootCompdbPath, `${JSON.stringify(filteredEntries, null, 2)}\n`, 'utf8');

const discovered = discoverCompilationDatabase(sourceRoot);
if (!discovered) {
  throw new Error(`@jafreck/lore failed to discover ${rootCompdbPath}`);
}
const loaded = loadCompilationDatabase(discovered);
console.log(
  `Prepared JoltPhysics v${JOLT_VERSION}: ${filteredEntries.length} in-scope TUs ` +
  `(Lore validated ${loaded.entries.length} entries) and built ${refBinPath}`,
);
