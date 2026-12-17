# Apache Celeborn Worker to Rust

## Verdict: GO for full Worker parity; production release is gated

**Honest value: 7/10 (thesis 9/10, readiness 4/10).** Port the production Worker, not just a local-disk demonstration. Unchanged JVM Masters, JVM Workers and upstream clients provide independent compatibility checks. Build incrementally, but no partial milestone qualifies for production. This is a plan, not a completed oracle or a parity claim.

## 1. Scope and release claim

Replace the **Celeborn 0.7.0 Worker** with Rust in production Linux deployments, without rewriting the Master, LifecycleManager or clients. Pin `v0.7.0` to [`90d79ff96ed26d3ce9ccac0b0d4f653601d73c23`](https://github.com/apache/celeborn/tree/90d79ff96ed26d3ce9ccac0b0d4f653601d73c23). Freeze the JVM/build toolchains, backend versions, kernel/runner images, artifact digests, configuration and seeds before capture. Spark 3.5.8 with the unchanged [Scala 2.12 client](https://repo.maven.apache.org/maven2/org/apache/celeborn/celeborn-client-spark-3-shaded_2.12/0.7.0/) is the first vertical slice, not the release compatibility boundary.

- **Data and control plane:** registration, heartbeat and re-registration with standalone and HA Masters; reserve, reduce/map push, merged push, replication, commit, fetch/chunk and credit streams, partition sorting and eviction, destroy and expiry; retry/revive, fencing, graceful drain and capacity/slot reporting. Verify default LZ4, Zstd and uncompressed traffic; preserve opaque bytes where the JVM Worker does.
- **Storage and recovery:** all released storage types (`MEMORY`, `HDD`, `SSD`, `HDFS`, `S3`, `OSS`), including S3/OSS multipart upload, configured tier placement and spill, remote credentials and cleanup. Same-directory Worker restart and crash recovery are mandatory release features, with metadata persistence and repair, plus the stronger configured fsync guarantees. Preserve recovery semantics, not just success after Spark recomputation. Don’t promise power-loss durability for volatile data or unsynced modes.
- **Production interfaces:** upstream client paths, TLS and authentication including internal-port behavior, the v1 REST API, metrics compatible with the shipped dashboards, health surfaces, configuration defaults and aliases, process signals, and the supported deployment lifecycle (binary, container image and Helm chart). Map JVM-only tunables to documented Rust behavior or reject them explicitly; do not silently ignore operational settings.
- **Compatibility inventory:** before Stage 2, account for every shipped Worker endpoint, setting, status, storage/persistence mode and operational contract. Record source citation, release applicability, owner, oracle case and supported/equivalent/not-applicable classification. Cover Spark 3 and 4 (row and columnar shuffle), Flink batch, MapReduce, Tez and the C++ client with unchanged binaries, and verify every version/profile in the release matrix. No untested versions or platforms are implicitly supported.
- **Rolling replacement:** rehearse JVM → Rust → JVM with in-flight workloads and shared remote storage. Drain nodes and use fresh local directories for cross-runtime replacement unless a separately verified format bridge exists. This is distinct from mandatory Rust same-directory crash recovery. Inventory existing RocksDB and deprecated LevelDB deployments; if a deployment cannot use drain-and-replace without losing promised data, block rollout until a verified migration/rollback path exists. Never point the JVM at Rust metadata without proving compatibility.

## 2. Live findings and technical risks (verified 2026-12-16)

### Structural risks

1. **This is a stateful service, not a protobuf port.** The pinned [Worker](https://github.com/apache/celeborn/blob/v0.7.0/worker/src/main/scala/org/apache/celeborn/service/deploy/worker/Worker.scala#L512) re-registers after a heartbeat response, and the [controller](https://github.com/apache/celeborn/blob/v0.7.0/worker/src/main/scala/org/apache/celeborn/service/deploy/worker/Controller.scala#L105) coordinates reserve/commit/destroy. Exact wire replies do not prove slot, file, replica, attempt or cleanup lifetimes. Those relationships must appear in both the charter and the oracle.
2. **The JVM baseline is already tuned.** The [0.7.0 release](https://celeborn.apache.org/community/release_notes/release_note_0.7.0/) includes native Netty sendfile ([apache/celeborn#3649](https://github.com/apache/celeborn/pull/3649)), parallel commit/open and durability work. Rust does not guarantee better throughput or tail latency on a disk-bound workload. Benchmark an unmodified JVM deployment profile; do not disable its native transport to manufacture a win.
3. **Mixed-worker deployment is the adoption path and the hardest boundary.** A new Master, client shim or protocol fork removes the main reason for operators to try the port. A managed port must earn trust under mixed replication, loss and rollback; registry installs cannot measure that trust.

### Fixable execution risks

1. **A default-profile green run skips important behavior.** The release defaults are [replication off](https://github.com/apache/celeborn/blob/v0.7.0/common/src/main/scala/org/apache/celeborn/common/CelebornConf.scala#L4903), [graceful shutdown off](https://github.com/apache/celeborn/blob/v0.7.0/common/src/main/scala/org/apache/celeborn/common/CelebornConf.scala#L4490), [commit fsync off](https://github.com/apache/celeborn/blob/v0.7.0/common/src/main/scala/org/apache/celeborn/common/CelebornConf.scala#L3837) and [LZ4 on](https://github.com/apache/celeborn/blob/v0.7.0/common/src/main/scala/org/apache/celeborn/common/CelebornConf.scala#L5342). Pin effective settings and prove they were exercised. Disable [Spark's shuffle fallback](https://github.com/apache/celeborn/blob/v0.7.0/README.md) with `spark.celeborn.client.spark.shuffle.fallback.policy=NEVER` and independently prove traffic and output provenance.
2. **Protobuf fixtures alone miss the real encoding.** The [Netty decoder](https://github.com/apache/celeborn/blob/v0.7.0/common/src/main/java/org/apache/celeborn/common/network/util/TransportFrameDecoder.java#L86) handles the envelope separately from the body, including split headers. Cover the actual framing and chunking used by the JVM, [both push types](https://github.com/apache/celeborn/blob/v0.7.0/worker/src/main/scala/org/apache/celeborn/service/deploy/worker/PushDataHandler.scala#L105) and the [fetch variants](https://github.com/apache/celeborn/blob/v0.7.0/worker/src/main/scala/org/apache/celeborn/service/deploy/worker/FetchHandler.scala#L111) emitted by the selected client. Do not infer bytes or error handling from `.proto` files.
3. **AAMF offline verification is not a cluster launcher.** [OracleRunner](../../src/verification/oracle.ts) always runs under `offline-verify`; the macOS Cadre profile denies networking. Qualify offline capture and replay in the actual confined environment, then require a separate release check in an isolated Linux test environment with private cluster networking and egress restricted to explicitly approved backend and identity endpoints for real-provider lanes. Never disable confinement or substitute a successful command that only checks for the existence of an external receipt.
4. **Scala/Java coverage must be demonstrated.** Lore supports `scip-java` for both, but a successful preflight is not a coverage proof. Require Stage 0 indexing of release build inputs and representative edges across Worker, `common` transport/config/storage types and protocol glue. Treat Master, JVM client and their tests as references, not Rust deliverables. Missing generated schemas, unmapped Scala sources or absent cross-module edges block the spike; do not use a syntax-only fallback.
5. **The JVM baseline has a crash-recovery window.** In 0.7.0, same-directory recovery is enabled only by `celeborn.worker.graceful.shutdown.enabled=true` (default `false`). The [StorageManager](https://github.com/apache/celeborn/blob/v0.7.0/worker/src/main/scala/org/apache/celeborn/service/deploy/worker/storage/StorageManager.scala#L298-L330) reloads committed file info from a RocksDB store at `graceful.shutdown.recoverPath`. That store is written on a background schedule (`saveCommittedFileInfo.interval=5s`, `saveCommittedFileInfo.sync=false`), not when a commit is acknowledged. Data fsync is a separate setting (`commitFiles.fsync=false`); see the [Worker settings](https://github.com/apache/celeborn/blob/v0.7.0/docs/configuration/worker.md). After a `SIGKILL`, the JVM can therefore lose commits it acknowledged in roughly the last interval, and after power loss it can lose more. Inspect [ShuffleRecoverHelper](https://github.com/apache/celeborn/blob/v0.7.0/worker/src/main/java/org/apache/celeborn/service/deploy/worker/ShuffleRecoverHelper.java) and the [RocksDB recovery tests](https://github.com/apache/celeborn/blob/v0.7.0/worker/src/test/java/org/apache/celeborn/service/deploy/worker/shuffledb/RocksDBRecoverySuiteJ.java). The parity floor is to recover everything the JVM recovers at every crash point and never publish partial or stale data. The recommended production contract (§4) closes the window instead of reproducing it.
6. **Remote backends are different contracts.** The pinned [StorageInfo](https://github.com/apache/celeborn/blob/v0.7.0/common/src/main/java/org/apache/celeborn/common/protocol/StorageInfo.java#L25-L30) defines `MEMORY`, `HDD`, `SSD`, `HDFS`, `OSS` and `S3`. S3 and OSS multipart writes live in separate [`multipart-uploader`](https://github.com/apache/celeborn/tree/v0.7.0/multipart-uploader) modules, not the Worker tree, and must be in scope. HDFS close and visibility, and S3/OSS publication, credential and cleanup semantics, must each be tested against the real service. A shared adapter or emulator passing is not enough. [`object_store`](https://crates.io/crates/object_store) has no OSS backend, so OSS needs either a proven S3-compatible profile or a dedicated client.
7. **The production surface is wider than the RPC handlers.** The Worker serves a versioned REST API ([`worker_rest_v1.yaml`](https://github.com/apache/celeborn/blob/v0.7.0/openapi/openapi-client/src/main/openapi3/worker_rest_v1.yaml), [`http/api/v1`](https://github.com/apache/celeborn/tree/v0.7.0/worker/src/main/scala/org/apache/celeborn/service/deploy/worker/http/api/v1)), metrics consumed by the shipped Grafana dashboards, and the shared `service` module's configuration and logger endpoints. The pin ships Spark 3 and 4 clients (including columnar shuffle), Flink, MapReduce, Tez and C++ clients. Each is a compatibility consumer.

## 3. Competition and adoption

| Comparable | Role and activity | Impact |
|---|---|---|
| [Apache Celeborn](https://github.com/apache/celeborn) | JVM incumbent; 1,085 stars, last push Dec 12; latest release v0.7.0 | Demand validator and compatibility authority. Upstream acceptance would matter more than a standalone crate. |
| [Apache Uniffle](https://github.com/apache/uniffle) | JVM alternative; 457 stars, last push Dec 13; v0.10.0 | Demand validator; competing service, not a compatible replacement. |
| [Sail](https://github.com/lakehq/sail) | Rust engine; 3,560 stars, last push Dec 16; v0.8.0; [about 49k recent monthly PyPI downloads](https://pypistats.org/packages/pysail) | Demand validator, not a Worker. Its [Rust Celeborn client](https://lakesail.com/blog/sail-celeborn-rust/) demonstrates JVM interop on the client side; downloads are for the whole engine. |
| [Apache DataFusion Ballista](https://github.com/apache/datafusion-ballista) | Rust distributed query engine; 2,194 stars, last push Dec 16; 55.0.0 | Demand validator for native distributed data paths, not a drop-in Celeborn Worker. |

No maintained, drop-in Rust Worker was found in the live search; that is not proof of absence. Celeborn's own [Rust SDK build](https://github.com/apache/celeborn/blob/v0.7.0/rust/celeborn-client-sys/build.rs) links the C++ **client**, not a safe Rust Worker implementation. Use [`tokio`](https://crates.io/crates/tokio) and [`prost`](https://crates.io/crates/prost) as candidates, not commitments; check generated wire compatibility and the resolved dependency graph. Do not add a Worker codec dependency just because clients use compression.

## 4. Steel-man and implementation policy

The strongest case is a Worker that deploys alongside existing JVM Workers, drains cleanly and matches their behavior while reducing memory or CPU without trading away throughput. That would be useful to Spark operators and a much stronger AAMF demonstration than a self-contained port with no independent peer. **Adoption: 4/10** until a mixed-cluster canary and an operator sponsor exist. **Engineering value: 9/10** for compatibility, concurrency, resource accounting and independent validation, even if the resource result is neutral.

### Safe Rust is the default

- Start with `ffi: forbid` in the migration policy and `#![forbid(unsafe_code)]` in every first-party crate root, including binaries, tests, examples, build scripts and generated code that gets compiled. Use safe buffered I/O and bounded queues; do not add FFI, `mmap`, native codec bindings or sendfile for speculative performance. Enable crate-level lint coverage across all supported feature/target combinations, not just the default binary. This means no first-party `unsafe`, not a claim that the standard library, Tokio or every transitive crate is implemented entirely in safe Rust.
- Keep a locked dependency and feature graph, inventory transitive unsafe and native build/link dependencies, and review additions against an operator-owned allowlist. Check Cargo targets and the final link dependencies; the AAMF FFI pattern gate alone is not evidence that these constraints hold. Build with `--locked --offline` from the frozen cache.
- If an essential contract, including a mandatory performance gate, cannot be met with safe Rust, stop for explicit approval rather than dropping the requirement or adding unsafe silently. Document a measured blocker and rejected safe alternatives; put the smallest possible primitive in a dedicated leaf crate exposing a safe API, never in the wire decoder, state machine or storage policy. Document each safety invariant and test the boundary, including Miri where applicable or a supported sanitizer for native calls. Keep `forbid(unsafe_code)` everywhere else and make the allowlist name the exact crate and reason. Choose a safe recovery store and safe backend clients where they meet the contracts; RocksDB FFI or native I/O are not preapproved.

### Native-boundary decision register

Resolve these before the Stage 1 charter is frozen. Each entry records what was chosen, the transitive `unsafe`/native code accepted, and the oracle row that proves it.

| Capability | Safe-first candidate (verified on crates.io, 2026-12-16) | Known native/unsafe exposure | Fallback if gates fail |
|---|---|---|---|
| Recovery metadata store | [`redb`](https://crates.io/crates/redb) 5.0.1 or [`fjall`](https://crates.io/crates/fjall) 3.1.13 (pure Rust); a first-party append-only log is also acceptable | Third-party internal `unsafe`; no C++ | Quarantined `celeborn-recoverdb` crate; RocksDB only with approval and a JVM-format decision |
| TLS / SASL | [`rustls`](https://crates.io/crates/rustls) + [`tokio-rustls`](https://crates.io/crates/tokio-rustls) | The crypto provider (`aws-lc-rs` or `ring`) contains C/assembly. That cannot be avoided for production crypto, so allowlist exactly one provider | None; do not hand-roll crypto |
| HDFS | [`hdfs-native`](https://crates.io/crates/hdfs-native) 0.16.0 (native-protocol client, no JNI) | Uses `libc`. Check how Kerberos/GSSAPI is provided before enabling secure HDFS | Quarantined GSSAPI shim crate with approval; never `libhdfs` JNI |
| S3 | [`object_store`](https://crates.io/crates/object_store) 0.14.3 `aws` feature, or [`opendal`](https://crates.io/crates/opendal) | TLS provider as above | Dedicated first-party SigV4 multipart client |
| OSS | `opendal` OSS service, or S3-compatible mode if provider semantics pass `remote-s3-oss` | TLS provider as above | Dedicated first-party OSS client |
| Zero-copy fetch / direct I/O | Safe buffered `tokio::fs` + `bytes` first | `sendfile`, `io_uring` and `O_DIRECT` all require `unsafe` or `rustix`/`nix` | One quarantined `celeborn-zerocopy` crate, only if a §5 performance gate fails with safe I/O and approval is recorded |

Codecs (LZ4/Zstd) are only needed if the Worker must decode payloads, for example during partition sorting. Confirm that from the source before adding [`lz4_flex`](https://crates.io/crates/lz4_flex) or [`zstd`](https://crates.io/crates/zstd), which wraps C.

### Recommended crash-recovery contract

When recovery is enabled, persist the commit's metadata before replying to `CommitFiles`, in batches to limit the cost. A process crash then cannot lose an acknowledged commit, which closes the JVM's 5-second window. With `commitFiles.fsync=true` and `saveCommittedFileInfo.sync=true`, an acknowledged commit also survives power loss. This is stronger than the 0.7.0 behavior. Record it in the charter as a contract-defined deviation with its own SLO, and charge it to the synced-commit performance profile rather than hiding it in parity. If the operator declines it, fall back to exact JVM parity and document the window.

### AAMF decomposition

Stage 0 freezes the source/fixtures and runs the indexing and baseline qualification. Stage 1's charter must settle framing, identity and attempt/epoch ownership, limits, commit/replica ordering and cleanup before assigning work. Freeze a dependency DAG at Stage 2:

1. **Wire and types:** envelope, protobuf, status codes, opaque payload framing and bounded I/O contracts.
2. **Worker lifecycle**, **storage policy**, and **security/transport** can proceed over those contracts. Freeze storage durability/visibility, credential lifetimes, recovery metadata transactions and per-backend retry contracts before splitting the local, HDFS, S3 and OSS units.
3. **Crash recovery**, **push/replication** and **fetch/streams** consume the state and storage APIs. Prototype persistent commit and same-directory restart early, then integrate the map/credit and reduce/chunk paths. The service binary owns listener lifecycle, resource limits, drain, HTTP/metrics and integration. Schedule JVM interop, recovery, remote backends and load testing as owned work with dependencies, not cleanup tasks.

Add Stage 3 slices using the frozen unit IDs and operator fixtures; partial slices never stand in for full parity. Stages 4–5 run full offline differential checks and close critical obligations. Tie the independent live cluster gate to the exact final commit and binary, after any documentation changes; AAMF's assurance label by itself is not a release signal.

### AAMF configuration

[`celeborn-worker-rust.migration.config.json`](celeborn-worker-rust.migration.config.json) is the starting `MigrationSpec`. Put it in an operator directory whose sibling `celeborn/` is the pinned checkout. Place `celeborn-oracle/oracle.mjs` alongside the checkout, outside every agent-writable root. The oracle commands resolve the harness from `$AAMF_SOURCE_PATH`, so they work from both the source checkout and temporary target worktrees. Replace the slice unit IDs with the ones frozen at Stage 2.

The config indexes the Worker together with `common`, `service`, `spi` and `multipart-uploader` sources. The proto, REST schema, configuration reference and dashboards are read-only schema/reference assets, and the JVM test suites are references. Its `policyCommand` must enforce what AAMF's direct-manifest dependency gate cannot: a transitive `unsafe`/native-link inventory against the operator allowlist, and `forbid(unsafe_code)` in every first-party crate root. Run `npx aamf preflight -c <config>` with `scip-java` installed before Stage 0.

The starter Cargo commands permit lockfile creation because a fresh Stage 2 scaffold has no `Cargo.lock`. For release qualification, commit the target lockfile, provision the offline cache, and use `--locked` in the operator harness.

## 5. Oracle and decision gates

The [oracle qualification contract](celeborn-worker-rust-oracle.md) defines the case matrix, fault preconditions, evidence, negative controls and quantitative gates. Time boxes below are for retiring uncertainty, not estimates of the whole port.

| Gate | Cap | Falsification test |
|---|---:|---|
| Pin source, toolchains and scope; build the JVM reference and certify representative SCIP edges. | 2 days | Rebuild from clean inputs and find all required ownership/transport edges. If not, stop before decomposition and isolate the indexing/build blocker. |
| Qualify the operator harness against the JVM, including crash, remote and performance reference lanes. | First 5 days for feasibility checkpoint; qualification continues until complete | Two clean captures agree; a fresh runner repeats required reference cases; all negative controls fail as expected. Missing backend access or an unreliable fault lane blocks qualification rather than removing the feature. |
| Retire safe-Rust risks before scaling out implementation. | First 3 days per spike | Demonstrate JVM/Spark exchange, same-directory restart at real crash points, and a real read/write probe per remote backend. Require positive provenance and no unapproved native exception. Escalate blockers rather than lowering parity. |
| Qualify the final artifact and rollout. | Dedicated runner and staging capacity; complete all fixed runs and soak | Require recovery/durability, real-backend parity, canary/rollback, resource bounds and measured performance. An inconclusive or failing lane is no-go. |

## 6. Gaps and uncertainties

The source pin, source behavior, dependencies and registry evidence above were inspected live. No JVM cluster, SCIP graph, socket test, mutation run, benchmark or Rust implementation was executed for this audit. The config was validated against the current `MigrationSpecSchema` only; preflight was not run because the pinned checkout and `scip-java` are not installed here. Still unverified:

- actual Spark writer-path coverage and JVM failure outcomes;
- whether the Worker decodes compressed payloads anywhere, including sorting;
- how `hdfs-native` supports Kerberos, and whether `opendal`'s OSS service matches Celeborn's OSS multipart semantics;
- reproducibility under confinement;
- Rust transitive `unsafe` and comparative resource use.

Do not expand feature or version claims from these sources alone.
