# Export Data v2 (`.feroh` / `feroh2`) Design

Export data v1 (see `docs/crates.md`) stored only per-file ASTs. On every downstream compilation, the compiler still had to rebuild `std`'s module tree and definition table, resolve paths across items, collect type signatures, and build MIR for `std`'s kept bodies. Once separate per-crate child processes were introduced (`docs/build-graph.md`), every `fero compile-crate` invocation and every test binary paid this cost repeatedly.

## Baseline Per-Program Cost for `std`

Measured locally before v2 (macOS arm64, `std` already cached):

| Step | Empty `main` | `tests/run/json.fr` | Compiling a 1-line crate (child process) |
|---|---|---|---|
| Read `.feroh`, build module tree & defs | ~55 ms | (combined below) | (combined below) |
| Resolve imports & expand macros | 1 ms | | |
| Resolve item paths (`std` signatures & kept bodies) | ~40 ms | 491 ms total (~half waiting on derive proc-macro) | 73 ms total |
| Collect type signatures | 30–50 ms | 46 ms | 32 ms |
| Read `std` object file (14 MB) | 27 ms (needed for linking) | 27 ms | 27 ms |
| MIR: build `std` generic & `#[inline]` bodies | 33 ms (1,360 built; 179 used) | 44 ms | ~30 ms |
| MIR: downstream analysis | 29 ms | part of 90 ms | ~30 ms |

Every compiled program spent ~200 ms of fixed wall time (2–3x that in CPU time) purely re-processing `std`, and 2–3x longer on CI runners across ~300 test binaries in `tests/run`.

## Design Approach

Go's export data stores post-type-checking results (types, signatures, method sets, and unified IR for generic/inlinable bodies), so downstream compilations never re-read ASTs.

In Fero's frontend, definitions (`resolve::Def`) reference AST nodes and lazily derive attributes, signatures, and bodies from them (`types::collect` caches by `DefId`). Rather than rewriting the entire frontend to decouple it from ASTs, export data v2 (`feroh2`) **keeps the AST chunks** and additionally serializes **deterministic derived frontend and MIR data**, all indexed for lazy on-demand hydration.

## What `.feroh` (`feroh2`) Stores

1. **Name resolution data** (`compiler/crates/fero-frontend/src/feroh_res.fr`, covering this crate's slice of `resolve::Info`):
   - Definition table: kind, name, parent def, owning module, visibility, corresponding AST node ID (stable across loads via per-file node-ID ranges), `#[link]` metadata, and precomputed `Def.flags` caching 19 frequently queried attribute flags.
   - Module tree and per-module bindings (including `use` imports and globs).
   - Each file's `//line` directives, so positions in the code its users build are where they say.
   - Per-file sharded Phase 3 path-resolution tables (item-level and body-level path resolutions).
   - Relative `DefId` numbering: `std` always loads first at fixed IDs; other crates store crate-local definition offsets rebased on load.
2. **Type collection data** (`compiler/crates/fero-frontend/src/feroh_types.fr`, covering `types::collect::Info`):
   - ADTs (`AdtInfo`), function signatures (`FnSig`), `Generics`, traits, `ImplInfo` (indexed by trait and `impl_key_u64`), associated types, constants, type aliases, `impls_of`, lang items, and synthetic `impl Trait` defs (`synth_defs`, with fixed reserved ID ranges for determinism).
   - Types are encoded as a post-order DAG (referencing definitions by cross-crate `DefRef` and type parameters by owner + index) and re-interned lazily into the downstream `Ctx`.
   - Precomputed borrow-checker and coherence metadata: `variances`, `static_traits`, `dst_newtypes`, and `Drop` / `#[may_dangle]` tables (`Info::has_drop_impl` in O(1)).
3. **Pre-monomorphization MIR** (`compiler/crates/fero-frontend/src/feroh_mir.fr`):
   - Serializes complete `Func` clusters after `simplify` and before `monomorphize` for kept bodies (generics, `#[inline]`, `async fn` / `impl Trait`, constants, and short evaluable functions), including nested closures, coroutine state machines, `coroutine_drop`, `async_once`, promoted constants, `closure_envs`, and opaque return types (`hidden`).
   - Reuses `feroh_types`'s shared `Type` DAG, cross-crate `DefRef`, and `synth_defs` so synthetic `impl Trait` type-parameter `DefId`s match `Generics` exactly.
   - Encodes cross-crate closure/coroutine `closure_id`s as crate-relative AST node IDs, remapped via the downstream `Preloaded.base_id`. Source positions decode only the file's line table (`feroh::file_with_lines`, zero AST decoding) to preserve exact `file:line:col` spans.
4. **Pre-cut, LZ4-compressed `.lib` objects** (`ferolib7`, `compiler/crates/fero/src/libcache.fr`):
   - Pre-splits sections into atoms, symbols (with `orig_idx`), relocations, `_fero_ftab`, debug `lines`/`funcs`/`frames`, `local_def`, and a sorted FNV-1a `def_index` at cache-write time.
   - Loading (`decode_lazy`) builds zero-copy offset indices over the raw byte buffer without allocating symbol `String`s or building global `HashMap`s. `codegen/src/merge.fr` (`merge::cut_lazy`) interns names and copies slices only for reachable live atoms.

## Correctness Verification

- **Round-trip check**: `fero feroh-check` encodes and decodes `std` and checks ASTs and all collected signatures item-by-item (919 files, 18,723 signatures, `0 differ`).
- **Source vs. cache equivalence**: `warm_cold_std_determinism` verifies that compiling the same program with `std` from source, from a cold cache, and from a warm cache produces byte-for-byte identical binaries.
- **Self-hosting fixpoint**: Three-stage bootstrap (`stage2 == stage3`) verifies byte-for-byte identical compiler binaries.
- **Format versioning**: Format magic (`feroh2\n` for `.feroh`, `ferolib7` for `.lib`, `dx2` for `.dx`, `mexe2` for `.mexe.sum`) and embedded compiler identity automatically invalidate stale cache entries whenever the compiler or binary layout changes.

## Milestones and Measured Gains

1. **Lazy on-demand MIR building**:
   - Previously, `build_reachable` propagated through trait method calls to every `impl` of that trait (`Clone::clone` had 401 impls, `Debug::fmt` 282, `Iterator::next` 126), building MIR for over a thousand unused `std` generic methods on every compile.
   - `build_reachable` now skips generic impl methods from cached crates; monomorphization (`Program::func`) builds them on demand for concrete types, running pre-inline simplification immediately so inlining heuristics match eager builds.
   - **Result**: Empty `main` MIR dropped from **1,360 -> 79 functions** (`mir: build` **38 -> 3 ms**); `tests/run` (warm `std`) dropped from **28.5s -> 24.3s** with byte-for-byte identical outputs.
2. **Serialized name resolution (`compiler/crates/fero-frontend/src/feroh_res.fr`)**:
   - Skips `resolve::load`, `imports`, `macros`, and `body::resolve` for cached crates.
   - **Result**: Total `resolve` time dropped from **214 -> 92 ms**.
3. **Serialized type collection (`compiler/crates/fero-frontend/src/feroh_types.fr`) + parallel key hashing & background `.lib` prefetch**:
   - Post-order `Type` DAG encoding with downstream re-interning; parallelized `libcache::key` (**206 -> 59 ms**) and overlapped `libcache::decode` with the frontend (**291 -> 0 ms** critical-path wait).
   - **Result**: `types` dropped from **282 -> 134 ms**; warm-cache single-file test compilation dropped from **~1,335 -> ~657 ms** (>2x speedup).
4. **Stat-indexed key cache (`kstat1` + `cid-*`) and lazy `.feroh` hydration**:
   - `compiler/crates/fero/src/libcache.fr` caches per-file `(exists, size, mtime_secs, mtime_nanos)` and validates via parallel `stat` calls (with an `mtime + 1s < now` coarse-clock safety margin), skipping file reads and SHA-256 on hit. `compiler/crates/fero-pkg/src/cache.fr` stat-caches `compiler_id_now()`.
   - Per-file line tables, AST chunks, Phase 3 resolve tables, `Type` DAG, `Generics`, and `FnSig` are decoded lazily on demand (guarded by a thread-safe `LazyOverlay` for concurrent type-checking/MIR; `fero feroh-check` and `fero lsp` continue to use full decode).
   - **Result**: `keys` dropped from **~110 -> 9–11 ms**; export data load from **~450 -> 24 ms**; `resolve` to **18 ms**; `types` from **~380 -> 65 ms**; `tests/test/basics.fr` total compile time dropped from **~3.0s -> ~0.51–0.54s** (5–6x speedup).
5. **Pre-indexed zero-copy `ferolib5` + ultra-lazy `feroh_types` and borrowck precomputation**:
   - `merge::cut_lazy` + `decode_lazy` cut `link` time from **~180 -> 35–37 ms** (~5x speedup).
   - Making `synth_defs`, `AdtInfo`, `ImplInfo`, and ADT/impl `Generics` lazy—plus precomputing `variances`, `static_traits`, `dst_newtypes`, and `Drop` tables and skipping std-only trait overlap checks in `coherence::check_overlap`—cut `types` from **64 -> 22 ms** (2.9x) and `borrowck` from **23 -> 4 ms** (5.8x).
   - **Result**: `tests/test/basics.fr` total compile time dropped from **~420 -> ~203 ms** (>2x end-to-end speedup).
6. **Serialized pre-monomorphization MIR (`compiler/crates/fero-frontend/src/feroh_mir.fr`)**:
   - Downstream `mir::build_reachable`, `Program::func`, `Program::eval_template`, and `Info::hidden_of` hydrate MIR directly from `.feroh`, bypassing `ensure_loaded`, `check_lazily`, `elaborate`, and `coroutine::transform`.
   - **Result**: `mir: build` dropped from **1,250 -> 253 ms** (4.9x) on `tests/test/http2.fr`, **845 -> 141 ms** (6.0x) on `http2_abuse.fr`, and **1,390 -> 501 ms** (2.8x) on `http.fr`.
