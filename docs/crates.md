# Separate Crate Compilation (Design)

## Goals

Previously, every compilation processed the entire program together: `std`, dependencies, and user code were type-checked in a single environment, lowered to MIR together, inlined together, and emitted into a single object file, with a build cache covering only whole programs. Editing one line of user code forced `std` and every dependency to be recompiled from scratch.

The design follows Go's package cache model: **each crate is compiled once on its own, and its artifacts (object code plus export data) are stored in a global content-addressed cache shared across all projects and rebuilds**. `std` is the first crate to use this pipeline, and third-party dependencies go through the exact same path with no special case for `std`.

Expected benefits (measured against the same benchmark suite before and after):

- **Small programs**: Previously, even a ten-line program pulled in ~2,100 functions and ~47,000 MIR statements from `std`. With a cached `std`, the compiler only builds user code and the generic instantiations it actually uses.
- **Incremental rebuilds**: Editing a single function only recompiles the crate containing it.
- **Peak memory**: MIR for `std` and dependencies no longer stays resident in memory. During compiler self-hosting, non-generic `std` functions accounted for ~17% of MIR; the largest wins are on small programs and dependency-heavy projects.

## Crate Identity and Cache Keys

- **Identity**: Crate name, plus version (for git dependencies, the tag or commit SHA; path dependencies and the root project have no version), plus a content hash of its source files. `fero.toml` does not require a separate version field for git dependencies; the git tag is authoritative.
- **Cache key**: Compiler identity (hash of the compiler binary), target platform, compilation options (`cfg`, features, codegen-affecting `FERO_*` switches), relative paths and content hashes of all `.fr` (and `.s`) source files in the crate, and the cache keys of its direct dependencies.
- Multiple versions of the same crate can coexist in one program: they are distinct crates with distinct types and non-colliding symbols.

## Per-Crate Compilation Artifacts

Each crate has two entries in the global build cache (`<key>.lib` and `<key>.feroh`):

1. **Compiled object (`<key>.lib`, `ferolib1`)**: The crate's non-generic functions, static variables, generic instantiations using only types from this crate and its dependencies, type descriptors, vtables, frame tables (`_fero_ftab`), and debug info (`compiler/src/libcache.fr`).
2. **Export data (`<key>.feroh`, `feroh1`)**: Downstream crates read only `.feroh` instead of re-parsing and re-checking the crate's source files (`compiler/src/feroh.fr`). Contents include:
   - Header: format magic (`feroh1\n`), crate metadata, and file/section indices.
   - Module tree, `pub use` re-exports, prelude, and downstream-visible items (paths, kinds, visibility, and attributes needed downstream such as `track_caller`, `inline`, `deprecated`, `must_use`, `repr`, `link`, and `export_name`).
   - Type definitions: struct and enum fields, variants, discriminants, `repr`, layout metadata, type aliases, generic parameters and bounds, constant values, and static symbols.
   - Trait definitions and headers/symbols for **all** `impl` blocks (required downstream for method resolution and coherence/orphan checking).
   - Non-generic function signatures, symbols, and calling conventions.
   - Function bodies (AST and pre-monomorphization MIR) for generic functions, `#[inline]` functions, `const fn`, `async fn`, and functions returning `impl Trait` (together with nested closures and coroutines).
   - Lang items (`std` only): compiler-known runtime entry points (`global_alloc`, `panic_raw`, `panic_bounds`, `unwind_resume`, etc.) and language traits.
   - Source line tables so MIR spans resolve back to `file:line:col` for panic messages and debug info.
   - Binary format with indexed tables allowing downstream crates to lazily decode only the items they actually reference.

## Symbol Naming

Global sequential numbering (`_fero_123_name`, `_fero_ty45`, `_fero_vt6`) produces different symbol names for the same item across programs. Separate compilation replaces this with **deterministic, stable mangling** derived from the crate identity (name, version, content hash prefix), item path, and (for generic instantiations) type arguments or shape, hashing overly long segments. Identical items always produce identical symbol names across compilations, and distinct items never collide.

## Generic Instantiations

- Instantiations depending solely on types from the current crate and its dependencies (e.g., `Vec<u8>` in `std`) are compiled into that crate's object file.
- Instantiations involving downstream types (e.g., a user's `Vec<MyType>`) are compiled into the downstream crate.
- When multiple crates independently instantiate the same specialization (e.g., `Vec<i32>`), those symbols are marked mergeable (COMDAT/link-once semantics) so the linker keeps a single copy. Type descriptors and vtables follow the same rule.

## Cross-Crate Optimization

- **Inlining** (following Rust's model): Non-generic functions retain their body in export data only when annotated with `#[inline]`. When a downstream crate calls an `#[inline]` function, it builds an inlining template without emitting a duplicate out-of-line definition (non-inlined calls still reference the upstream symbol). Generic functions always include their bodies.
- Core `std` modules (integers, `char`, `str`, `String`, `slice`, atomics, `time`) annotate small hot functions with `#[inline]`. This grows `std`'s export data by ~8%, speeds up user-side FNV hash loops by 1.7x, and leaves hello-world compile time unchanged.

## Linking

The built-in linkers (Mach-O, ELF, PE, and WebAssembly) accept multiple object files by first merging them into a single combined object (`compiler/src/merge.fr`) before running the backend linker. System linker paths (`--linker cc`) also accept multiple object files directly.

During merging (`compiler/src/merge.fr`), dead code and unused data are stripped:

- Each section is split into atoms by symbol: one function (with its internal labels), one string literal, one static variable, or one table.
- Starting from program entry points, the merger traces relocations to mark reachable atoms and drops everything unreachable. A separately compiled `std` contains every function a program might call; without stripping, hello world would be ~7 MB, whereas dead-atom stripping brings it down to ~1.15 MB (matching whole-program builds at ~1.12 MB).
- Frame/unwind tables (`_fero_ftab`) are rebuilt for only the surviving functions.
- Each crate's initialization routine calls a separate initializer per static variable. If a static is unused, its initializer call is rewritten to call the no-op `_fero_init_nop`, avoiding eager initialization of unused `std` statics at startup.
- `-d nostrip` retains all atoms for debugging.

## Current Implementation

Every dependency crate (`std`, path dependencies, git dependencies) is always compiled separately:

- Compilation proceeds in topological dependency order. When compiling a crate, non-generic functions from its dependencies are treated as external symbols.
- The program's startup sequence runs crate initializers in the same dependency order.

Each cached crate consists of two files:

- `<key>.lib`: Pre-cut, zero-copy indexed object file (`ferolib1`, `compiler/src/libcache.fr`).
- `<key>.feroh`: Export data (`feroh1`, `compiler/src/feroh.fr`, `feroh_res.fr`, `feroh_types.fr`, `feroh_mir.fr`).

The cache key is computed before reading the crate's source files and hashes:

- Compiler identity (`cache::compiler_id`)
- Target platform
- Codegen-affecting `FERO_*` switches and `-d` debug flags
- Crate name
- Relative path and content hash of every `.fr` (and `.s`) file in the crate directory (for package crates whose root is under `src/`, only files under `src/` are hashed, and libraries exclude `src/main.fr` and `src/bin/`; see `docs/packages.md`)
- Sorted `(name, key)` pairs of its dependencies

Notes on cache keys:

- Because dependency keys are folded into the key, editing `bar` invalidates `bar` and `foo` (which depends on `bar`) while `std` still hits cache; editing `foo` recompiles only `foo`.
- Git dependency revisions (tags or commits locked in `fero.lock`) are reflected in the checked-out source contents and do not need a separate key field.
- Crates are always compiled with debug information; when building stripped binaries (`-s`), line tables are dropped during merging, so `-s` does not split the crate cache.

### Export Data Pipeline

In v1, `.feroh` stored only per-file ASTs using codecs generated by `#[derive(Codec)]` (`compiler/codec`, see `docs/derive.md`) from `ast.fr`:

- **Elided bodies**: Non-generic bodies that downstream crates will never compile are replaced by empty blocks marked `elided`. Trying to type-check an elided body raises an internal compiler error.
- **Kept bodies**: Generic functions (including methods in generic `impl`s or traits and functions with `impl Trait` parameters), `const fn`, functions returning `impl Trait`, `#[inline]` functions, `async fn`, and functions containing nested item declarations.
- **Relative filenames**: Absolute paths are not baked into export data; paths are reconstructed relative to the crate's current directory so relocating a crate does not affect symbols.
- **Parallel decoding**: Each file is encoded independently with its node-ID count in the chunk header, enabling deterministic multi-threaded decoding (bounded by the jobserver / `available_parallelism()`) with fixed per-file node-ID ranges.

Export data v2 (`docs/feroh.md`) extended `.feroh` (`feroh1`) to also serialize name resolution tables (`compiler/src/feroh_res.fr`), type collection tables (`compiler/src/feroh_types.fr`), and pre-monomorphization MIR (`compiler/src/feroh_mir.fr`), all decoded lazily on demand. `fero debug feroh-check` verifies round-trip fidelity across ASTs and signatures.

**LSP integration** (`fero lsp`) also reads dependencies from `.feroh`. Since LSP does not compile object code, it only requires `.feroh` in the cache and saves one after analyzing a dependency from source:

- Source text for hover docs, go-to-definition, and indexing is read back from disk by path (guaranteed to match because the cache key hashes file contents).
- Unsaved editor buffers are included when computing cache keys.
- Completion, hover documentation, and go-to-definition into `std` match from-source analysis.

## Self-Hosting and Determinism

- Export data and cache entries are internal compiler formats: bumping the format magic (`feroh1` / `ferolib1`) or compiler identity automatically invalidates old cache entries with no backward-compatibility burden.
- Bootstrap determinism (`stage2 == stage3` byte-for-byte) is enforced in CI, and warm-cache vs. cold-cache builds (`warm_cold_std_determinism`) must produce byte-for-byte identical binaries.

## Implementation Milestones (Completed)

1. **Stable symbol mangling**: Replaced sequential numbering with deterministic identity/path mangling, preserving `stage2 == stage3` and thread-count determinism.
2. **Multi-object linking and merging**: Added mergeable symbol deduplication and dead-atom stripping in `compiler/src/merge.fr`.
3. **Per-crate object emission**: Partitioned backend codegen per crate with generic ownership rules and merged linking.
4. **Export data v1 (`.feroh`)**: Serialized crate ASTs and switched frontends to load cached crates from `.feroh`.
5. **Global crate cache**: Content-addressed `<key>.lib` + `<key>.feroh` lookup in `fero build` and `fero test`.
6. **Third-party dependencies**: Unified path and git dependencies (`fero.lock`) on the same cache pipeline.
7. **Export data v2 & lazy loading**: Added serialized resolution, type collection, pre-monomorphization MIR, stat-cached key computation, and zero-copy `ferolib1` merging (see `docs/feroh.md`).
