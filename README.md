# Fero

**Fero** is a lightweight, fast-compiling systems programming language with Rust-inspired syntax, ownership and borrow checking (zero GC, no runtime), `Future`-based `async`/`await` with native `select`, and a self-hosted native compiler that builds executables directly without LLVM, a C compiler, or a system linker.

> **Why the name *Fero*?** Derived from Latin *ferrum* ("iron" — the clean, unadorned metal beneath Rust) and *ferō* ("to carry, bear"), reflecting a language built to carry fast, memory-safe systems code with minimal weight.

- **Website**: [https://fero-lang.github.io/](https://fero-lang.github.io/) ([fero-lang/fero-lang.github.io](https://github.com/fero-lang/fero-lang.github.io))
- **Package Registry & Docs**: [https://fero-lang.github.io/registry/](https://fero-lang.github.io/registry/) ([fero-lang/registry](https://github.com/fero-lang/registry))
- **Performance Benchmarks**: [https://fero-lang.github.io/benchmark/](https://fero-lang.github.io/benchmark/) ([fero-lang/benchmark](https://github.com/fero-lang/benchmark))
- **Official Crates**: [github.com/fero-crates](https://github.com/fero-crates)

## Highlights

- **Ownership without GC** — Move semantics, borrow checking, deterministic `Drop`, and unwinding, with no garbage collector or heavyweight runtime.
- **Fast native compilation** — Purpose-built SSA backend, built-in object/linker pipeline (PE, ELF, Mach-O, WebAssembly), incremental crate caching, and parallel compilation.
- **Effortless cross-compilation** — Build for any supported target from any host OS with a single `--target` flag and no external toolchain.
- **Minimal standard library + official crate ecosystem** — Core collections, OS/file I/O, `async` tasks, TCP/UDP networking, and browser WebAssembly bindings (`std::js`) in `std`, with official crates (`http`, `tls`, `crypto`, `json`, `toml`, `regex`, `cli`, `term`, `zip`, `serde`, ...) on the [Fero Registry](https://fero-lang.github.io/registry/).
- **Integrated tooling** — `fero build`, `fero run`, `fero test` (unit, integration, and doctests), `fero bench`, `fero check` (static linter), `fero fmt`, `fero doc`, `fero package` (pure-Fero MSI/DMG/DEB/RPM/AppImage/ZIP installers), project automation tasks in `xtask/` (run directly as `fero <task>`, checked/tested via `--xtasks`), `fero search`, `fero publish`, `fero targets`, `fero new`/`init`, and `fero lsp` in one self-contained binary.
- **Macros** — Module-scoped `macro_rules!`, built-in `format!` / `println!` / `panic!` / `quote!` / `stringify!`, `#[derive(...)]`, and attribute macros.

## Example

```fero
fn main() {
    let items = vec!["Fero", "fast", "safe"];
    for (i, item) in items.iter().enumerate() {
        println!("{}: {}", i + 1, item);
    }
}
```

## Installation

### macOS & Linux

```sh
curl -fsSL https://raw.githubusercontent.com/fero-lang/fero/main/install.sh | sh
export PATH="$HOME/.fero/bin:$PATH"   # add to ~/.zshrc, ~/.bashrc, or ~/.profile
```

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/fero-lang/fero/main/install.ps1 | iex
```

The installer verifies `SHA256SUMS` and unpacks `bin/fero` and `lib/std` into `~/.fero` (`%USERPROFILE%\.fero`, overridable via `FERO_HOME`). Re-run the same command to upgrade, or pass a specific tag (e.g. `v0.4.0`). Prebuilt archives are also available on [Releases](https://github.com/fero-lang/fero/releases).

> On macOS, if you download a tarball manually in a browser, clear the quarantine attribute before running: `xattr -dr com.apple.quarantine fero-*`.

## Quick Start

```sh
fero new hello && cd hello       # creates fero.toml and src/main.fr
fero run                         # builds target/hello and runs it
fero test                        # runs unit tests, tests/*.fr, and doctests
fero doc --open                  # generates HTML docs for the crate, deps, and std
fero package                     # builds native platform installers (MSI, DMG, DEB, RPM, AppImage)
fero build --target linux-x64    # cross-compiles to target/linux-x64/hello
fero run script.fr               # runs a single .fr file without a project
```

## Supported Targets

Run `fero targets` to list every supported compilation target and highlight the host target:

- `macos-arm64`, `macos-x64`
- `linux-x64` (glibc), `linux-arm64` (glibc)
- `windows-x64`
- `android-arm64` (bionic)
- `js-wasm32` (browser WebAssembly with generated JS/TypeScript bindings)

## Documentation

- [Language Specification](docs/spec/language.md)
- [Standard Library Differences from Rust `std`](docs/spec/std-diff.md)
- [Migrating from Rust to Fero](docs/migrating-from-rust.md)
- [Packages, Workspaces & Build Scripts](docs/packages.md)
- [Application Packaging (`fero package`)](docs/package.md)
- [Library Crate Guidelines](docs/library-guidelines.md)
- [Async & Futures](docs/async.md)
- [Borrow Checker & Drop Elaboration](docs/borrowck.md)
- [Macros](docs/macros.md) & [Derive Macros](docs/derive.md)
- [WebAssembly](docs/wasm.md) & [JS Bindings](docs/wasm-bindgen.md)
- [Compiler Architecture](docs/ssa.md) (`ssa`, `mono`, `feroh`, `crates`, `build-graph`)

## Building from Source

```sh
tools/bootstrap.sh build                    # bootstraps to a fixed point (stage2 == stage3)
build/stage2/fero test compiler             # compiler unit and integration tests
build/stage2/fero test tests/test/*.fr      # language and standard library tests
build/stage2/fero test --doc lib/std        # standard library doctests
```
