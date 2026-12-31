# Migrating from Rust to Fero

Because Fero mirrors Rust's syntax, ownership, borrowing, lifetimes, traits, `Drop`, and `std` APIs closely, porting a Rust crate or application to Fero is usually a mechanical, compiler-guided process rather than a rewrite.

This guide covers the recommended end-to-end workflow: checking licenses and feasibility, mapping dependencies to `std` and the [Fero Registry](https://fero-lang.github.io/registry/), converting `.rs` / `Cargo.toml` files, fixing the most common compiler errors, and polishing the result to match [Fero Library Crate Guidelines](library-guidelines.md).

---

## 1. Check License & Feasibility First

Before renaming a single file, check two things about the upstream Rust project:

### License Compliance

- **Verify the license allows porting and redistribution**: Permissive licenses (`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `Zlib`, `CC0-1.0`, `Unlicense`) allow porting into Fero, including open-source or commercial use. Copyleft licenses (`GPL-*`, `AGPL-*`, `LGPL-*`) carry reciprocal obligations, and proprietary or "All Rights Reserved" code must not be copied.
- **Preserve attribution**: Keep the upstream `LICENSE` (and `NOTICE`, if present under Apache-2.0) and original copyright headers. Clearly credit the upstream repository and version/commit in `README.md` (and note any modifications).
- **Port vs. clean-room implementation**: Translating Rust source directly into `.fr` creates a derivative work bound by the upstream license. If an upstream license is incompatible, design and write a clean-room Fero implementation from the public specification instead.

### Technical Fit

- **Pure-Rust algorithms, parsers, protocols, data structures, CLI tools**: Ideal candidates for direct `.rs` -> `.fr` compiler-driven migration.
- **C/C++ `-sys` crates & static libraries**: Fero links **dynamic libraries only** (`#[link(name = "...")]`) and does not invoke a C compiler or link `.a`/`.lib` static archives (see [language.md](spec/language.md#116-unsafe-and-ffi)). Replace `-sys` crates with pure-Fero ecosystem equivalents (`compress`, `crypto`, `tls`, `image`, `font`, etc.) or dynamic system library bindings.
- **Procedural macros that rewrite item bodies or signatures**: Fero's `#[derive_macro]` and `#[attr_macro]` are **additive-only** and inspect structured AST metadata (`TypeInfo` / `Item`) rather than raw `TokenStream`s (see [derive.md](derive.md) and [macros.md](macros.md)). Macros like `#[tokio::main]`, `#[async_trait]`, `pin-project`, or `inventory` should be replaced with Fero's built-in language features rather than ported.

---

## 2. Audit `Cargo.toml` Dependencies

Inspect `[dependencies]`, `[dev-dependencies]`, and `[build-dependencies]` and classify each crate into one of four buckets:

### A. Replace Async Runtimes with Fero `std`

Do **not** port `tokio`, `smol`, `async-std`, or `futures`. Fero's `std` includes a built-in multi-threaded work-stealing async executor, OS event reactor (`epoll` / `kqueue` / IOCP), hierarchical timer wheel, and async I/O (see [async.md](async.md)):

| Rust (`tokio` / `futures`) | Fero `std` |
|---|---|
| `#[tokio::main]` / `#[tokio::test]` | Native `async fn main()` / `#[test] async fn` (or `std::task::block_on(async { ... })` from sync code) |
| `tokio::spawn`, `spawn_blocking`, `JoinHandle` | `std::task::{spawn, spawn_blocking, JoinHandle, AbortHandle}` |
| `tokio::select!` | Native `select { pat = fut => ..., ... }` expression |
| `futures::join!` / `join_all` / `ready` / `poll_fn` | `std::future::{join, join3, join_all, ready, pending, poll_fn, select}` |
| `tokio::time::{sleep, timeout, interval}` | `std::time::{sleep, sleep_until, timeout, timeout_at, interval}` |
| `tokio::net::{TcpListener, TcpStream, UdpSocket}` | `std::net::{TcpListener, TcpStream, UdpSocket, lookup_host}` |
| `tokio::process::Command` | `std::process::Command` (async-only) |
| `tokio::io::{AsyncRead, AsyncWrite, BufReader, copy, split}` | `std::io::{AsyncRead, AsyncWrite, AsyncReadExt, AsyncWriteExt}`, `std::io::aio::{BufReader, BufWriter, copy, split}` |
| `tokio::sync::{Mutex, RwLock, Semaphore, Notify, mpsc, oneshot}` | `std::sync::aio::{Mutex, RwLock, Semaphore, Notify, mpsc, oneshot}` |
| `tokio::fs` | `std::fs` inside `std::task::spawn_blocking` (filesystem I/O is synchronous) |

> **Important**: In Fero, `std::net`, `std::process::Command`, and `std::io::stdin()` are **async-only**, while `std::fs`, `stdout`, and `stderr` are synchronous. If you are migrating blocking Rust networking or subprocess code, make the entry point `async fn main` (or wrap sync callers in `std::task::block_on(async { ... })`) and `.await` the calls.

### B. Drop Unnecessary Rust Shim Crates

Several ubiquitous Rust dependencies are built directly into Fero's language or `std`:

| Rust crate | Fero replacement |
|---|---|
| `once_cell`, `lazy_static` | `std::sync::{OnceLock, LazyLock}` (or compile-time/startup-evaluated `static`) |
| `async-trait` | Native `async fn` in traits |
| `inventory`, `linkme` | Built-in `#[register]` + `std::registry::Registry` |
| `num_cpus` | `std::thread::cpu_count()` |
| `thiserror`, `anyhow` | Official `errors` crate (`#[derive(Error)]` + `Report` / `Context` / `bail!` / `ensure!`), or hand-written `Error` enum for minimal zero-dep leaf crates |
| `pin-project` / `futures::pin_mut!` | `std::pin::pin!(v)` |

### C. Use Existing Fero Registry Crates

Search the registry before porting any dependency:

```sh
fero search <keyword>
```

You can also browse all published crates and docs at [fero-lang.github.io/registry](https://fero-lang.github.io/registry/). Common mappings include:

| Domain | Rust crate(s) | Fero Registry crate |
|---|---|---|
| Serialization | `serde`, `serde_json`, `json5`, `toml`, `csv`, `rmp-serde`, `prost` | `serde`, `json`, `json5`, `toml`, `csv`, `msgpack`, `protobuf` |
| CLI & terminal | `clap`, `crossterm`, `ratatui`, `indicatif`, `open`, `which` | `cli`, `term`, `tui`, `pbar`, `open`, `which` |
| Networking & Web | `reqwest`/`hyper`, `rustls`/`native-tls`, `tungstenite`, `tonic`, `url`, `redis` | `http`, `tls`, `websocket`, `grpc`, `url`, `redis` |
| Crypto & encoding | `sha2`, `aes-gcm`, `chacha20poly1305`, `ed25519-dalek`, `x25519-dalek`, `p256`, `rsa`, `x509-parser` | `crypto` (unified pure-Fero crate) |
| Checksums & codecs | `base64`, `hex`, `pem`, `crc32fast`, `adler32`, `flate2`, `zip` | `base64`, `hex`, `pem`, `crc32`, `adler32`, `compress`, `zip` |
| Text, regex & docs | `regex`, `unicode-width`/`unicode-segmentation`, `ropey`, `similar`, `pulldown-cmark`, `askama`, `fluent` | `regex`, `unicode`, `rope`, `diff`, `markdown`, `tmpl`, `syntax`, `fuzzy`, `i18n` |
| Filesystem & OS | `tempfile`, `dirs`, `notify`, `globset`, `ignore`/`walkdir`, `sysinfo`, `jobserver` | `tempfile`, `dirs`, `notify`, `glob`, `ignore`, `sysinfo`, `jobserver` |
| Time, rand & utilities | `chrono`, `rand`, `semver`, `indexmap`, `lru`, `slotmap`, `bitflags`, `thiserror`/`anyhow`, `log` + `env_logger`, `mlua` | `chrono`, `rand`, `semver`, `indexmap`, `lru`, `slotmap`, `bitflags`, `errors`, `log`, `lua` |
| Graphics, GUI & audio | `wgpu`, `winit`, `image`, `ab_glyph`/`fontdue`, `glam`, `rapier`, `rodio` | `gpu`, `render3d`, `gltf`, `anim3d`, `window`, `canvas`, `imui`, `image`, `font`, `text`, `math`, `physics`, `audio` |

Check [docs/spec/std-diff.md](spec/std-diff.md#6-official-ecosystem-crates-extracted-from-std) for subtle API differences (for example, `regex::Regex::replace_all_with`, `FERO_LOG` instead of `RUST_LOG`, and `crypto` returning `Vec<u8>` instead of `GenericArray`).

### D. Port & Publish Missing General-Purpose Crates

If a dependency is not on the Fero Registry yet:

- If it is small and specific to your project, inline or adapt only what you need.
- If it is a **general-purpose, reusable library** with a permissive license, consider migrating it as its own clean Fero crate and publishing it with `fero publish` so the rest of the ecosystem benefits.

---

## 3. Compiler-Driven Migration Workflow

The fastest way to migrate a Rust crate is to rename files directly and let `fero check` guide every fix.

### Step 1: Rename Files and Manifest

Rename `Cargo.toml` to `fero.toml`, `build.rs` to `build.fr` (if present), and all `.rs` files to `.fr`:

```sh
# macOS / Linux
mv Cargo.toml fero.toml
find . -name '*.rs' -exec sh -c 'mv "$1" "${1%.rs}.fr"' _ {} \;
```

```powershell
# Windows (PowerShell)
Rename-Item Cargo.toml fero.toml
Get-ChildItem -Recurse -Filter *.rs | Rename-Item -NewName { $_.Name -replace '\.rs$', '.fr' }
```

### Step 2: Clean Up `fero.toml`

Update `fero.toml` to match Fero's manifest conventions (see [docs/packages.md](packages.md)):

- **Remove Cargo-only keys**: `edition`, `rust-version`, `resolver`, `autobins`/`autolib`, and custom `[[bin]]` / `[[example]]` / `[lib]` path overrides (Fero discovers `src/lib.fr`, `src/main.fr`, `src/bin/<name>.fr`, `src/bin/<name>/main.fr`, `examples/<name>.fr`, `examples/<name>/main.fr`, `examples/<name>/src/main.fr`, and `tests/<name>.fr` automatically).
- **Replace `[profile.*]`**: Fero has a single build mode. Remove `[profile.dev]` / `[profile.release]`; if you need abort-on-panic, use `[profile]` with `panic = "abort"`.
- **Replace dependencies**: Swap entries in `[dependencies]` and `[dev-dependencies]` for Fero Registry versions or local `path = "..."` dependencies. If the Rust crate used `optional = true` dependencies + `required-features` on `[[bin]]` or `[[example]]` solely to isolate binary/example dependencies from library consumers, move those directly into `[bin-dependencies]` / `[bin.<name>.dependencies]` or `[example-dependencies]` / `[example.<name>.dependencies]` (and optional `examples/<name>/build.fr` with `[example.<name>.build-dependencies]`) instead.
- **Project tasks (`xtask/`)**: If your Rust repo used Cargo's `.cargo/config.toml` `xtask` alias pattern, replace it with `xtask/<name>.fr` (or `xtask/<name>/main.fr`) at the project/workspace root plus optional `[xtask-dependencies]` and `[xtask.<name>]` metadata in `fero.toml`—Fero lists them automatically in `fero --help`, runs them directly via `fero <name>`, and checks/tests them via `fero check --xtasks` / `fero test --xtasks`.
- **Check `[features]`**: Keep features additive (avoid gating `pub enum` variants behind `#[cfg(feature = "...")]`). Add `[doc] all-features = true` if you have optional features.

### Step 3: Iterate with `fero check`

Run `fero check` (faster than full builds because it skips codegen and linking) and fix errors bottom-up:

```sh
fero check --all-targets
```

Once `fero check` passes cleanly, run the full build and test suite:

```sh
fero test
```

---

## 4. Common Compile Errors and How to Fix Them

Most errors during a Rust -> Fero migration fall into a small, predictable set:

| Rust code | Fero equivalent | Notes |
|---|---|---|
| `#![no_std]` / `extern crate alloc;` / `core::...` / `alloc::...` | Remove `#![no_std]` and replace `core::` / `alloc::` with `std::` | Fero has a single `std` crate |
| `#[macro_export] macro_rules! foo` | `pub macro_rules! foo` | Macros follow normal module visibility and `use` / `pub use` imports |
| `include_str!("a.txt")` / `include_bytes!("a.bin")` | Same | `$OUT_DIR/` at the start of the path is the build script's output directory |
| `std::pin::pin!(x)` | Same | |
| `thread_local! { static X: RefCell<i32> = ...; }` | `#[thread_local] static X: RefCell<i32> = ...;` | Attribute on `static` |
| `env!("CARGO_PKG_VERSION")` (and `NAME`, `AUTHORS`, etc.) | `std::build::package_version()` (and `package_name()`, etc.) | Direct typed functions; custom build vars use `std::build::var("key")` + `fero build --var key=val` |
| `cargo:rerun-if-changed=...` / `OUT_DIR` in `build.rs` | `fero:rerun-if-changed=...` / `FERO_OUT_DIR` in `build.fr` | Include generated files via `#[path = "$OUT_DIR/gen.fr"] mod gen;` or `include_str!("$OUT_DIR/...")` |
| `#[derive(Serialize, Deserialize)]` without import | `use serde::{Serialize, Deserialize};` | Only the 9 built-in derives (`Debug`, `Clone`, `Copy`, `PartialEq`, `Eq`, `PartialOrd`, `Ord`, `Hash`, `Default`) are in the prelude |
| Unsafe op directly inside `unsafe fn` | Wrap in an explicit `unsafe { ... }` block | A warning (`unsafe_op_in_unsafe_fn`), as in Rust 2024 |
| `#[cfg(...)]` on a statement, expression or match arm; `cfg_attr` | `cfg_select! { ... }`, `cfg!(...)`, or `#[cfg(...)]` on two versions of a function or constant | Attributes only on items, fields and variants |
| `cfg(debug_assertions)` | Remove or gate on an explicit feature | Single build mode; `debug_assert!` is always enabled; integer overflow wraps by default (`-d overflow` checks it) |
| `#[cfg(target_arch = "wasm32")]` (browser) | `#[cfg(target_os = "js")]` | Fero's browser target is `js-wasm32` (`std::js`) |
| `TcpStream::from(owned_fd)`, `stream.shutdown(Shutdown::Write)`, `stdin().lock()` | `TcpStream::try_from(owned_fd)?`, `stream.shutdown_std(Shutdown::Write)`, `stdin().lock().await` | See [std-diff.md](spec/std-diff.md#3-behavioral-differences-and-simplifications) |

---

## 5. Bring Over the Test Suite & Cross-Verify

Do not skip migrating the upstream tests (`#[cfg(test)] mod tests`, `tests/*.fr`, and doc examples):

1. **Port unit and integration tests** alongside the library so `fero test` verifies behavioral parity immediately.
2. **Cross-check outputs for algorithms and formats**: For parsers, serializers, crypto, compression, or date/time libraries, run identical test vectors against both the original Rust crate and your Fero port to verify byte-for-byte agreement.
3. **Port or add benchmarks** (`#[bench]` / `benches/*.fr`, run with `fero bench`) for performance-critical crates.

---

## 6. Polish to Idiomatic Fero Style & Publish

Once the migrated crate compiles and passes tests, make a cleanup pass following [Fero Library Crate Guidelines](library-guidelines.md):

- **Tighten API surface**: Keep crate-root exports focused, hide internal helpers behind `pub(crate)` or private modules, and remove leftover Rust compatibility boilerplate (`#[rustversion::...]`, `#[allow(...)]` workarounds, unused features).
- **Add `#![deny(missing_docs)]`**: Document every public item with clear `///` comments, a crate-level `//!` quick-start example, and a concise `README.md`.
- **Run the full verification checklist**:

```sh
fero fmt
fero check --all-targets -D warnings
fero test
fero test --all-features        # if [features] are defined
fero test --no-default-features # if default features are non-empty
fero doc --no-deps -D warnings
```

- **Publish to the Fero Registry**: Ensure `[package]` metadata (`name`, `version`, `description`, `license`, `repository`, `authors`, `categories`, `keywords`) is complete in `fero.toml`, push your repository, and run:

```sh
fero publish
```

`fero publish` validates metadata, verifies `fero build` and `fero doc`, and opens a pull request against [fero-lang/registry](https://github.com/fero-lang/registry).
