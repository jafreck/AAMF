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
  - **C++ core (`scip-clang`):** `c10/{core,util,macros}`, `aten/src/ATen` core,
    `TensorIterator`, `Dispatcher`, core `ATen/native/*.cpp` operator semantics,
    and `torch/csrc/autograd` (reverse-mode engine, `Node`/`Edge`/`SavedVariable`,
    version counters, custom `Function`).
  - **Python high-level API (`scip-python`):** `torch/autograd`, `torch/nn`,
    `torch/optim`, and `torch/utils/data`.
  - **Schema assets:** `aten/src/ATen/native/native_functions.yaml` and
    `tools/autograd/derivatives.yaml` are tracked as `schema` assets in the
    Obligation Ledger.
  - **Excluded (`W-PYTORCH-EXCLUDED-SUBSYSTEMS`):** `TorchDynamo`, `TorchInductor`,
    `torch/jit`, `torch/fx`, `torch/onnx`, `torch/export`, `torch/distributed`,
    and vendor/architecture-specific kernel trees (`native/{cpu,cuda,cudnn,hip,miopen,mps,metal,mkl,mkldnn,xnnpack,vulkan,quantized}`).
- **Safe-Rust "brain" (all core crates):**
  - Every core crate (`torch-c10`, `torch-aten-core`, `torch-aten-ops`,
    `torch-autograd`, `torch-nn`, `torch-optim`, `torch-data`,
    `torch-serialize`, `torch`, `torch-oracle`) MUST be **100% safe Rust**
    (`#![forbid(unsafe_code)]`, zero `unsafe`, zero `extern "C"`, zero `#[link]`,
    zero native FFI dependencies).
- **Isolated FFI "muscle" (`crates/torch-ffi`, `W-PYTORCH-FFI-MUSCLE`):**
  - Strictly isolated adapter crate wrapping CPU BLAS/LAPACK (Apple `Accelerate`
    on macOS, `OpenBLAS` on Linux, with a pure-Rust fallback so `cargo test`
    works everywhere) and optional feature-gated GPU backends (`metal` for Apple
    Metal/MPS, `cuda` for NVIDIA CUDA/cuBLAS/cuDNN).
  - Enforced by `verify-pytorch-rust.mjs --policy`:
    1. **100% safe public Rust API** (zero `pub unsafe fn` or `pub unsafe trait`),
    2. `#![deny(unsafe_op_in_unsafe_fn)]` in `src/lib.rs`,
    3. a `// SAFETY:` justification comment on every `unsafe` block/impl,
    4. focused unit tests (`#[test]`),
    5. strictly forbidden from linking or wrapping `libtorch`, `torch_cpu`,
       `torch_cuda`, `c10`, or `ATen`.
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

Prerequisites: Clang, CMake, Ninja, Python 3.10+ (with `pyyaml` and `typing_extensions`
for `torchgen`, plus upstream `torch` installed in your reference Python
environment for `--capture`), Rust stable (`rustfmt`, `clippy`), `scip-clang`,
`scip-python`, Node.js 24+, and an authenticated Copilot CLI.

Generate the CPU reference CMake build metadata, generated ATen headers, and
Lore-validated `compile_commands.json`:

```bash
node tests/fixtures/pytorch-rust-project/prepare-pytorch-source.mjs
```

Optionally capture and inspect the upstream PyTorch differential oracle baseline
standalone (requires a Python interpreter with `torch` installed, configurable
via `PYTORCH_ORACLE_PYTHON`):

```bash
# Fast 4-scenario smoke check
node tests/fixtures/pytorch-rust-project/verify-pytorch-rust.mjs --capture --suite smoke

# Full 12-scenario reference baseline
node tests/fixtures/pytorch-rust-project/verify-pytorch-rust.mjs --capture --suite full
```

## Differential Oracle Scenarios

`verify-pytorch-rust.mjs` executes 12 deterministic scenarios on both upstream
PyTorch (`--capture`) and the migrated Rust `torch-oracle` binary
(`--differential`) and compares shapes, strides, forward outputs, backward
`.grad` tensors, in-place mutation version-counter errors, and training loss
trajectories with calibrated per-scenario `atol`/`rtol` tolerances:

| Scenario | Subsystems Exercised |
|---|---|
| `tensor-views-and-strides` | `c10` / `ATen` views (`reshape`, `transpose`, `permute`, `expand`, `slice`, `as_strided`, strides) |
| `elementwise-and-broadcast` | Arithmetic, transcendentals, multi-dim broadcasting, `where`, `clamp`, dtype promotion |
| `reductions-and-softmax` | `sum`/`mean`/`var`/`std`/`max`/`argmax`, `softmax`, `log_softmax`, `keepdim` |
| `indexing-gather-scatter` | `index_select`, `gather`, `scatter`, `scatter_add`, `masked_select`, `cat`, `stack`, `split` |
| `blas-matmul-and-bmm` | FFI muscle: `mm`, `bmm`, `addmm`, batched broadcast `matmul`, transposed GEMM |
| `lapack-linalg-decompositions` | FFI muscle: `solve`, `cholesky`, `qr`, `svd` singular values, `det`, `inv` |
| `conv2d-and-pooling` | `Conv2d` (stride/padding/dilation/groups), `MaxPool2d`, `AvgPool2d`, `AdaptiveAvgPool2d` + grads |
| `autograd-dag-and-versioning` | Diamond DAG grad accumulation, `detach`, `no_grad`, double backward, version-counter in-place error |
| `nn-norms-and-activations` | `LayerNorm`, `BatchNorm2d`, `RMSNorm`, `Embedding`, `GELU`, `SiLU`, `CrossEntropyLoss`, `MSELoss` |
| `attention-and-transformer-block` | Causal scaled dot-product attention, `MultiheadAttention`, Transformer encoder block + grads |
| `optim-mlp-training-loop` | 10-step deterministic `MLP` training with `SGD` (momentum) and `AdamW` (weight decay) |
| `dataloader-and-serialization` | Deterministic `TensorDataset` + `DataLoader` batching and `state_dict`/SafeTensors round-trip |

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
