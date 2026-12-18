# Build Graph: Single Coordinator, Per-Crate Child Processes (Design)

## Problem Statement

Before introducing a build graph:

- `fero test a.fr b.fr ...` spawned an independent `fero test <path>` child process per path, each compiling its own dependencies, building its test binary, and running it. Without cross-process coordination, whenever `std` (or a cross-target `std`) was missing from the cache, concurrent child processes each compiled `std` redundantly. On CI, native `std` was pre-warmed during bootstrap, but `tests/run/link_section.fr` built several `js-wasm32` programs in parallel, compiling wasm `std` three times and taking 18–25 seconds. Locally, running `tools/test.sh` on a cold cache caused every parallel test process to compile its own copy of `std`.
- `fero build` ran in a single process so it did not duplicate work, but missing dependency crates were compiled sequentially in topological order, leaving independent crates unparallelized on cold builds.
- `fero test` for a package compiled and ran unit tests, `tests/*.fr` integration tests, and doc tests sequentially inside one process.

## Inspiration from Go's Action Graph

`go build` and `go test` coordinate work from a single driver process:

- Build an action graph up front (compile each package, link each binary, run each test), deduplicating packages across targets.
- Execute up to `-p` actions concurrently (defaulting to the CPU count), launching an action as soon as its dependencies finish and running independent packages in parallel.
- Run each package compilation in a dedicated child process reading dependency export data; run linking and tests as child processes as well.
- Leave independent invocations uncoordinated at the driver level while ensuring atomic cache writes.

## Design

### Graph Structure

`fero build`, `fero run`, `fero test`, and `fero bench` construct a dependency graph before executing:

- **Compile crate**: Every dependency crate (`std`, path dependencies, git dependencies), deduplicated by its cache key (`libcache::key`, computable before reading source files; see `docs/crates.md`). Crates already present in the cache are omitted. The same crate for different targets has distinct cache keys and therefore distinct nodes.
- **Build binary / library**: A final build unit (`main` executable, test binary, doc-test binary, or `js-wasm32` library) depending on its crate-compilation nodes.
- **Run** (`test`, `bench`, `run` only): Depends on its corresponding build node.

Graph construction only needs the crate list and cache keys for each unit (`driver::split_keys`), without parsing source files.

### Execution

- Up to `-j N` actions run concurrently across crate compilations, binary builds, and test executions. `-j` defaults to `std::thread::available_parallelism()` and is supported uniformly by `fero build`, `fero run`, `fero test`, and `fero bench`.
- A node becomes runnable once all of its dependencies succeed. Ready nodes are dispatched in graph order, and output is buffered and printed in deterministic input-path order.
- If a crate compilation node fails, dependent nodes do not proceed via the graph; instead, the coordinator falls back to compiling that crate from source in-process so error formatting and ordering remain identical to single-process builds. Independent nodes continue normally.

### Child Processes

- **Compile crate**: Internal subcommand `fero compile-crate <specs>`. The specs file lists one crate per line (name, `fs_root`, root file, directory, dependencies, with the target crate last) plus target platform, `--var`, package metadata, and source-path display state (`util::display_state`). The child process reads already-cached dependencies from `.feroh`, compiles only the target crate, writes `<key>.lib` and `<key>.feroh` atomically into the cache, and exits. Child processes are used because the compiler maintains per-build global state (target configuration, preloaded export data, cache keys).
- **Build program**: When `fero build` has a single target, it compiles directly in the coordinator process (all dependencies are already cached), avoiding extra process spawn overhead. For multi-target builds (workspaces, packages with multiple binaries, or `fero test` across multiple paths/targets), each unit runs in its own child process (`fero build <path> --part K` or `fero test <path> --part N`).
- **Run**: Test binaries execute with existing `--timeout`, output capture, and timeout termination behavior.

### Concurrency Budget and Jobserver

Fero uses a global cross-process jobserver (`compiler/src/jobserver.fr`, compatible with GNU Make and Cargo via `CARGO_MAKEFLAGS` / `MAKEFLAGS` / `MFLAGS`) so a single `-j N` budget governs **both** concurrent child `fero` processes (`compile-crate`, parallel `fero test`, multi-target `fero build`, build scripts, proc-macro builds) **and** intra-process worker threads (parsing, body type-checking, MIR lowering, parallel codegen, Mach-O signing):

- Every running process/thread owns 1 implicit token and can always make progress without blocking on the pool.
- Acquiring extra tokens is strictly non-blocking (`try_acquire`), so arbitrary nesting (`fero test` -> `compile-crate` -> build script -> parallel worker pool) can never deadlock.
- When only one compilation is active (for example, cold-compiling `std` before anything else can proceed), it can utilize the full `-j` worker budget; when multiple crates compile concurrently, they share the pool dynamically without oversubscribing CPUs.
- Test binaries themselves are not constrained by the compiler's internal worker pool; `--test-threads` is forwarded directly to the test harness.

### Multi-Target `fero build`

Running `fero build` in a workspace root (or a package with multiple binaries) follows the same graph pattern as `fero test`: compile all missing dependency crates once via the build graph, then spawn up to `-j` child processes (`fero build <path> --part K`) for the target binaries and emit output in deterministic order (see `docs/packages.md`).

### Proc-Macro Crates

Derive and attribute proc-macro crates are discovered during macro expansion (`resolve::expand` invoking `fero macro-build`), so they are still launched on demand by the compilation that expands them and participate in the shared jobserver budget.

### Disabled Cache

When `FERO_CACHE=off` (or when the cache directory cannot be created), child processes have nowhere to deposit compiled crate artifacts, so the compiler falls back to compiling crates sequentially in a single process.

### Nested Builds Inside Tests

Tests that invoke `fero build` directly (such as `tests/run/link_section.fr` building a wasm target) are outside the outer test runner's build graph. To avoid redundant wasm `std` builds during `tests/run`, `tools/test.sh` pre-builds an empty `js-wasm32` library first to populate the cache with wasm `std`.

## Invariants

- **Byte-for-byte determinism**: Compiled crate objects are identical regardless of which process compiles them; `stage2 == stage3` bootstrap fixpoint checks and thread-count determinism checks remain strictly enforced.
- **Diagnostics and CLI behavior**: Error formatting, error order, `--timeout` semantics, and `fero test` output formatting are unchanged.
- **`fero lsp`**: Does not use the build graph because it does not compile object code.

## Implementation Status

All planned milestones are complete (`compiler/src/graph.fr`, `compiler/src/jobserver.fr`):

1. **`fero compile-crate` and dependency graph**: `check_specs` computes cache keys (`driver::split_keys`), dispatches missing dependencies to `fero compile-crate` (`driver::compile_crate_command`), and loads their `.feroh` export data. Each child recomputes its own cache key and raises an internal error on mismatch to immediately catch any missing forwarded state. Warnings from child processes are printed only on success; failures fall back to in-process compilation for identical diagnostics.
2. **`fero test` unified graph**: When given multiple paths, the coordinator collects all units, compiles missing dependencies once (`graph::prepare_tests`), pre-builds integration-test binaries (`FERO_BIN_EXE_<name>`) and the library under test, and then dispatches unit tests, `tests/*.fr` integration tests, and doc tests concurrently via `--part N`, printing results in original order.
3. **Pre-warming wasm `std` and measurements**: `tools/test.sh` pre-builds an empty `js-wasm32` library before `tests/run`.
   - Cold-cache `tests/run` (local macOS arm64, 144 files): **80s -> 54s** (previously the first parallel batch each spent 26–29s compiling duplicate copies of `std`; warm cache: ~19s).
   - Workspace `fero test` in `tools/test.sh`: **4.7s -> 1.9s**.
   - Further cold/warm per-process overhead from reading `std` export data was addressed in export data v2 (see `docs/feroh.md`).
