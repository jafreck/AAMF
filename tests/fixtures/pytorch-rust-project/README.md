# PyTorch C++/Python to Rust (Brain + FFI Muscle) fixture

This is a manual, large-codebase polyglot showcase migration fixture for porting
[PyTorch v2.15.0](https://github.com/pytorch/pytorch/releases/tag/v2.15.0)'s
core runtime, tensor/operator engine, reverse-mode autograd, and high-level
`nn`/`optim`/`data` layers to idiomatic Rust, paired with an isolated FFI
adapter crate for vendor-tuned CPU BLAS/LAPACK and optional GPU backends, plus
isolated `PyO3` Python bindings.

Upstream source code is not vendored, offline tests do not download it, and paid
agent runs are never launched automatically.

## Scope & "Brain + Muscle" Architecture

- **Polyglot source scope (`["cpp", "c", "python"]` -> `rust`):**
  - **C++20 core (`scip-clang`):** `torch/headeronly/{core,util}` (real
    `ScalarType`, `Half`, `BFloat16`, `Float8_*`, `complex` definitions),
    `c10/{core,util}`, `aten/src/ATen` core, `TensorIterator`, `Dispatcher`,
    core `ATen/native/*.cpp` + portable CPU math kernels (`ATen/native/cpu/*.cpp`
    remapped from `.DEFAULT.cpp`), CPU `ATen/native/transformers` (SDPA/MHA),
    CPU `ATen/native/sparse` (COO/CSR/CSC/BSR), CPU `ATen/native/nested`, and
    `torch/csrc/autograd` (reverse- & forward-mode engine, `Node`/`Edge`/`SavedVariable`,
    version counters, custom `Function`).
  - **Python high-level API (`scip-python`, scoped via `pyrightconfig.json`):**
    `torch/_tensor.py`, `torch/functional.py`, `torch/random.py`,
    `torch/storage.py`, `torch/serialization.py`,
    `torch/_weights_only_unpickler.py`, `torch/autograd`, `torch/nn`,
    `torch/optim`, `torch/utils/data`, `torch/{linalg,fft,special,signal/windows}`,
    `torch/distributions`, `torch/amp`, `torch/sparse`, `torch/nested`, and
    eager `torch/func` (`vjp`/`jvp`/`jacrev`/`vmap`).
  - **Schema assets:** `aten/src/ATen/native/native_functions.yaml` and
    `tools/autograd/derivatives.yaml` are tracked as `schema` assets in the
    Obligation Ledger.
  - **Excluded (`W-PYTORCH-EXCLUDED-SUBSYSTEMS`):** `TorchDynamo`, `TorchInductor`,
    `torch/jit`, `torch/fx`, `torch/onnx`, `torch/export`, `torch/distributed`,
    `torch/nn/parallel`, `torch/nn/attention/flex_attention.py`, legacy
    quantization (`torch/ao`, `torch/quantization`, `torch/nn/{quantized,qat,quantizable,intrinsic}`),
    profiler hooks, C++ `torch/csrc/api`, and vendor/GPU kernel trees
    (`native/{cuda,cudnn,hip,miopen,mps,metal,mkl,mkldnn,xnnpack,kleidiai,vulkan,quantized}`).
- **Safe-Rust "brain" (all core crates):**
  - Every core crate (`torch-c10`, `torch-aten-core`, `torch-aten-ops`,
    `torch-sparse`, `torch-nested`, `torch-autograd`, `torch-amp`, `torch-nn`,
    `torch-optim`, `torch-distributions`, `torch-data`, `torch-serialize`,
    `torch`, `torch-oracle`) MUST declare `#![forbid(unsafe_code)]` in its crate
    root with zero `unsafe`, zero `extern "C"`, zero `#[link]`, and zero native
    FFI dependencies.
  - Enforced immediately during Stage 3 Tier 0 via `stub-and-ffi-policy`
    (`ffi:crates/torch-ffi` and `ffi:crates/torch-py` waivers) as well as Stage 4
    `verify-pytorch-rust.mjs --policy`.
- **Isolated FFI "muscle" (`crates/torch-ffi`, `W-PYTORCH-FFI-MUSCLE`):**
  - Strictly isolated adapter crate wrapping CPU BLAS/LAPACK (Apple `Accelerate`
    on macOS, `OpenBLAS` on Linux, with a pure-Rust fallback so `cargo test`
    works everywhere) and optional feature-gated GPU backends (`metal` for Apple
    Metal/MPS, `cuda` for NVIDIA CUDA/cuBLAS/cuDNN).
  - Enforced by `verify-pytorch-rust.mjs --policy`:
    1. **100% safe public Rust API** (zero `pub unsafe fn` or `pub unsafe trait`),
    2. `#![deny(unsafe_op_in_unsafe_fn)]` in `src/lib.rs`,
    3. a `// SAFETY:` justification comment on every `unsafe` block/impl/fn,
    4. focused unit tests (`#[test]`),
    5. strictly forbidden from linking or wrapping `libtorch`, `torch_cpu`,
       `torch_cuda`, `c10`, or `ATen` (`#[link]`, `cargo:rustc-link-lib=`,
       `cargo::rustc-link-lib=`, or aliased Cargo `package = "..."`).
- **Isolated Python bindings (`crates/torch-py`, `W-PYTORCH-PYO3-BINDINGS`):**
  - `pyo3` `cdylib` crate exposing a `torch`-compatible Python surface over the
    safe Rust engine crates; forbidden from importing upstream `torch` or
    linking `libtorch`.
- **Model routing:**
  - Stage 1 planning (`architect`) runs on **`gpt-6.2-astra`** at **`xhigh`**
    reasoning with **`long_context`** (1M).
  - All other roles (`implementer`, `auditor`, `resolver`, `e2e-tester`,
    `doc-writer`, `refactorer`) run on **`gemini-4-neon`** at **`high`**
    reasoning with **`long_context`** (1M).

## Prepare the Source

Clone the pinned **v2.15.0** release tag (with shallow submodules needed by
PyTorch's CMake configuration) from the AAMF repository root:

```bash
mkdir -p tests/fixtures/pytorch-rust-project/pytorch-src
git clone --depth 1 --branch v2.15.0 --recurse-submodules --shallow-submodules \
  https://github.com/pytorch/pytorch.git \
  tests/fixtures/pytorch-rust-project/pytorch-src/pytorch
```

Prerequisites: Clang (C++20), CMake, Ninja, Python 3.10+ (with `pyyaml` and
`typing_extensions` for `torchgen`), Rust stable (`rustfmt`, `clippy`),
`scip-clang`, `scip-python`, Node.js 24+, and an authenticated Copilot CLI.

Generate the CPU reference CMake build metadata, build `c10` + PyTorch's
`ATEN_CPU_FILES_GEN_TARGET` and `generate-torch-sources` codegen targets,
emit the Lore-validated `compile_commands.json` + scoped `pyrightconfig.json`,
pre-warm `~/.cargo/registry/cache` for `offline-verify` Cargo builds, and
optionally install upstream CPU `torch` into a confinement-safe
`.lore-compdb/oracle-venv`:

```bash
node tests/fixtures/pytorch-rust-project/prepare-pytorch-source.mjs --setup-oracle-venv
```

(Omit `--setup-oracle-venv` if upstream `torch` is already installed in a
system-readable Python environment.)

Optionally capture and inspect the upstream PyTorch differential oracle baseline
standalone:

```bash
# Fast 4-scenario smoke check
node tests/fixtures/pytorch-rust-project/verify-pytorch-rust.mjs --capture --suite smoke

# Full 16-scenario reference baseline
node tests/fixtures/pytorch-rust-project/verify-pytorch-rust.mjs --capture --suite full
```

## Differential Oracle Scenarios

`verify-pytorch-rust.mjs` executes **16 deterministic scenarios** on both
upstream PyTorch (`--capture`, running Python in isolated `-I` mode outside the
source checkout) and the migrated Rust `torch-oracle` binary (`--differential`,
honoring `CARGO_TARGET_DIR`), comparing shapes, exact view strides, forward
outputs, backward `.grad` tensors, QR orthogonality/triangularity, in-place
mutation version-counter errors, SafeTensors binary round-trips, and training
loss trajectories with calibrated per-scenario `atol`/`rtol` tolerances:

| Scenario | Subsystems Exercised |
|---|---|
| `tensor-views-and-strides` | Zero-copy `c10`/`ATen` views (`reshape`, `transpose`, `permute`, `expand`, `slice`, `as_strided`, exact stride parity) |
| `elementwise-and-broadcast` | Arithmetic, transcendentals, multi-dim broadcasting, `where`, `clamp`, `einsum`/`tensordot` |
| `reductions-and-softmax` | `sum`/`mean`/`var`/`std`/`max`/`argmax`, `softmax`, `log_softmax`, `keepdim` |
| `indexing-gather-scatter` | `index_select`, `gather`, `scatter`, `scatter_add`, `masked_select`, `cat`, `stack`, `split` |
| `blas-matmul-and-bmm` | FFI muscle: `mm`, `bmm`, `addmm`, batched broadcast `matmul`, transposed GEMM |
| `lapack-linalg-decompositions` | FFI muscle: `solve`, `cholesky`, `qr` (`Q@R`, `Q.T@Q=I`, upper-triangular `R`), `svdvals`, `det`, `inv` |
| `conv2d-and-pooling` | `Conv2d` (stride=1/2, padding, dilation=2, groups=2), `MaxPool2d`, `AvgPool2d`, `AdaptiveAvgPool2d` + grads |
| `autograd-dag-and-versioning` | Diamond DAG grad accumulation, `detach`, `no_grad`, double backward, version-counter in-place error |
| `nn-norms-and-activations` | `LayerNorm`, `BatchNorm2d`, `RMSNorm`, `Embedding`, `GELU`, `SiLU`, `CrossEntropyLoss`, `MSELoss` + grads |
| `attention-and-transformer-block` | Causal SDPA, `MultiheadAttention`, `TransformerEncoderLayer` forward + backward grads |
| `optim-mlp-training-loop` | 10-step deterministic `MLP` training with both `SGD` (momentum) and `AdamW` (weight decay) |
| `dataloader-and-serialization` | Deterministic `TensorDataset` + `DataLoader` batching, `state_dict`, and SafeTensors binary round-trip |
| `fft-special-and-signal-windows` | `torch.fft` (`rfft`/`irfft`/`fft`), `torch.special` (`erf`/`erfc`/`lgamma`/`digamma`/`i0`), `torch.signal.windows` (`hann`/`hamming`) |
| `distributions-and-kl` | `Normal`, `Categorical`, `Beta`, `Gamma`, `Dirichlet` (`log_prob`, `entropy`, `kl_divergence`, `rsample` grads) |
| `sparse-and-nested-tensors` | CPU COO `coalesce`, CSR SpMM (`matmul`), sparse `softmax`, and CPU nested/jagged tensor ops |
| `amp-and-functional-autograd` | `torch.amp` `GradScaler` + `autocast` fp16/bf16 policy, plus `torch.func` `vjp`/`jvp`/`jacrev`/`vmap` |

Set `PYTORCH_ORACLE_CHECK_PYO3=1` during `--differential` to also verify the
`crates/torch-py` Python extension module build and import parity.

## Validate and Run

```bash
npm run build
node dist/index.js preflight -c tests/fixtures/pytorch-rust-project/migration.config.json --json

# Stage 0–1: index C++ + Python with Lore and inspect the architecture plan
node dist/index.js run -c tests/fixtures/pytorch-rust-project/migration.config.json --until plan
node dist/index.js visualize -c tests/fixtures/pytorch-rust-project/migration.config.json

# Resume through Stage 2–4 (skeleton, parallel unit migration, verification & oracle)
node dist/index.js resume -c tests/fixtures/pytorch-rust-project/migration.config.json --visualize
node dist/index.js inspect -c tests/fixtures/pytorch-rust-project/migration.config.json
```

Offline configuration, model-routing, and policy-gate regression checks run with:

```bash
npm test -- tests/spec/showcase-fixtures.test.ts tests/agents/prompt-assembler.test.ts
```
