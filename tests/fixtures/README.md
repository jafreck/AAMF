# Migration fixture sources

Upstream projects are pinned to the latest stable releases verified on
**2026-12-12**. Source checkouts are prepared manually; upstream code is not
vendored and offline tests do not download it or launch migrations.

| Project | Release | Source archive | Extraction parent (relative to the AAMF root) |
| --- | --- | --- | --- |
| [jq](https://github.com/jqlang/jq/releases/tag/jq-1.8.2) | 1.8.2 | [jq-1.8.2.tar.gz](https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-1.8.2.tar.gz) | `tests/fixtures/jq-c-project/jq-src` |
| [LZ4](https://github.com/lz4/lz4/releases/tag/v1.11.1) | 1.11.1 | [lz4-1.11.1.tar.gz](https://github.com/lz4/lz4/releases/download/v1.11.1/lz4-1.11.1.tar.gz) | `tests/fixtures/lz4-c-project/lz4-src` |
| [Protobuf / upb](https://github.com/protocolbuffers/protobuf/releases/tag/v37.0) | 37.0 | [protobuf-37.0.tar.gz](https://github.com/protocolbuffers/protobuf/releases/download/v37.0/protobuf-37.0.tar.gz) | `tests/fixtures/protobuf-upb-project/protobuf-src` |
| [tmux](https://github.com/tmux/tmux/releases/tag/3.8a) | 3.8a | [tmux-3.8a.tar.gz](https://github.com/tmux/tmux/releases/download/3.8a/tmux-3.8a.tar.gz) | `.cache` |
| [Zstandard](https://github.com/meta/zstd/releases/tag/v1.6.0) | 1.6.0 | [zstd-1.6.0.tar.gz](https://github.com/meta/zstd/releases/download/v1.6.0/zstd-1.6.0.tar.gz) | `tests/fixtures/zstd-c-project/zstd-src` |
| [.NET CoreCLR](https://github.com/dotnet/runtime/releases/tag/v10.0.16) | 10.0.16 | Git tag `v10.0.16`; see [setup instructions](coreclr-cpp-project/README.md#prepare-the-source) | `tests/fixtures/coreclr-cpp-project/runtime-src` |
| [JoltPhysics](https://github.com/jrouwe/JoltPhysics/releases/tag/v5.7.0) | 5.7.0 | [v5.7.0.tar.gz](https://github.com/jrouwe/JoltPhysics/archive/refs/tags/v5.7.0.tar.gz) | `tests/fixtures/joltphysics-rust-project/jolt-src` |
| [MuJoCo](https://github.com/google-deepmind/mujoco/releases/tag/4.1.0) | 4.1.0 | [4.1.0.tar.gz](https://github.com/google-deepmind/mujoco/archive/refs/tags/4.1.0.tar.gz) | `tests/fixtures/mujoco-rust-project/mujoco-src` |
| [PyTorch](https://github.com/pytorch/pytorch/releases/tag/v2.15.0) | 2.15.0 | Git tag `v2.15.0`; see [setup instructions](pytorch-rust-project/README.md#prepare-the-source) | `tests/fixtures/pytorch-rust-project/pytorch-src` |

Both SQLite fixtures are deliberately unchanged while the SQLite migration is
ongoing. Their source checkouts, generated files, oracle baselines, and
checkpoints must remain fixed for resume consistency. The
[tiny Python fixture](tiny-python-project/) is local synthetic test code, not
an upstream project with releases.

## Prepare a fresh source

Download the listed archive and extract it into its extraction parent without
stripping the archive's top-level directory. For example:

```bash
mkdir -p tests/fixtures/zstd-c-project/zstd-src
curl -fL https://github.com/meta/zstd/releases/download/v1.6.0/zstd-1.6.0.tar.gz \
  -o tests/fixtures/zstd-c-project/zstd-src/zstd-1.6.0.tar.gz
tar -xzf tests/fixtures/zstd-c-project/zstd-src/zstd-1.6.0.tar.gz \
  -C tests/fixtures/zstd-c-project/zstd-src
node tests/fixtures/zstd-c-project/prepare-scip-index.mjs
```

The LZ4 full-project and KB-only configurations share the same extracted
release. The Protobuf fixture scopes migration to `protobuf-37.0/upb`, with
entry points `wire/decode.c` and `wire/encode.c`; there is no nested `upb/upb`
directory in this release.

Before refreshing any fixture, verify the upstream stable release (not a
prerelease or moving development branch), update every related configuration,
preparation helper, and this table, then regenerate its build/index inputs and
oracle baseline for a **fresh** migration. Never replace source files or reuse
checkpoints from another version during an ongoing migration.
