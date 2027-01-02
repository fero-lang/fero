# Packages: Targets, Dev-Dependencies, Workspaces, Build Scripts, and File Embedding

Fero's package manager and build system follow Cargo's conventions for package layout, dependency kinds, workspaces, and build scripts, alongside compiler-recognized intrinsics for compile-time file embedding.

## 1. Multiple Targets per Package (`lib` and `bin`)

A package (defined by `[package]` in `fero.toml`) can contain both a library and multiple binaries, discovered automatically by path convention:

- **Library** (at most one): `src/lib.fr`.
- **Binaries**: `src/main.fr` (named after the package), `src/bin/<name>.fr`, and `src/bin/<name>/main.fr` (named after the file or directory). Binary names must be valid identifiers and unique within the package.
- **Examples**: `examples/<name>.fr`, `examples/<name>/main.fr`, and `examples/<name>/src/main.fr` (named after the file or directory). Example names must be valid identifiers and unique within the package. Examples can depend on the package's library (under the package name), `[dependencies]`, `[dev-dependencies]`, shared `[example-dependencies]`, and per-example `[example.<name>.dependencies]`. Directory examples (`examples/<name>/`) can also have their own `examples/<name>/build.fr` build script with `[example.<name>.build-dependencies]` and an isolated `$OUT_DIR`. Example-only dependencies and build scripts are loaded only when building, running, testing, or checking examples (`--example`, `--examples`, or `check --all-targets`), never by normal builds, plain `fero test`, or downstream library consumers.

Custom `[[bin]]` or `[lib]` path overrides in `fero.toml` are not currently supported.

### Dependency and Visibility Rules

- When a package contains a library, every binary in that package implicitly depends on the library under the package name (with `-` replaced by `_`), matching Cargo. Binaries cannot depend on each other.
- External packages that depend on this package always depend on its library target. A binary-only package cannot be used as a dependency.

### CLI Commands

- `fero build`: builds the library (if present) and all binaries, placing executables at `target/<name>`.
- `fero build --bin <name>`: builds only the specified binary target.
- `fero build --example <name>` / `fero build --examples`: builds one or all example targets, placing executables at `target/examples/<name>`.
- `fero run`: runs the binary when the package has exactly one; if multiple binaries exist, `--bin <name>` is required (otherwise Fero reports an error listing the available binary names).
- `fero run --example <name> [-- args...]`: builds and runs the named example target.
- On Unix, `fero run` of a package replaces its own process with the program (as Cargo does): signals sent to it reach the program, and its exit status is the program's. A single file (`fero run x.fr`) runs as a child process, since its temporary directory is removed afterwards; if a signal ends it, `fero run` says so and exits with 128 plus the signal's number. `SIGTERM` and `SIGHUP` sent to `fero run` are sent on to the program (a terminal sends `SIGINT` and `SIGQUIT` to both), and `fero run` ends when the program does.
- On Unix, a `fero` stopped by `SIGINT`, `SIGQUIT`, `SIGTERM` or `SIGHUP` stops the programs it runs (compiler processes, tests, build scripts) and removes its temporary directories (`fero-run-PID`, `fero-test-PID`, `fero-bench-PID`, `fero-crates-PID`, `fero-browser-PID` in `$TMPDIR`). After `SIGKILL`, and on Windows after Ctrl-C, they stay.
- `fero check --example <name>` / `fero check --examples` / `fero check --all-targets`: runs static lint checks on examples (`--all-targets` includes library, binaries, unit tests, `tests/*.fr`, and `examples/`).
- `fero test`: runs unit tests for the library and each binary, builds all binaries and sets `FERO_BIN_EXE_<name>` for each, runs integration tests under `tests/` (which depend on the library if present), and runs doctests for the library (collecting only files in the library's module tree, excluding `src/main.fr` and `src/bin/`). `--example <name>` and `--examples` test example targets.
- `fero install <crate>` / `fero install --path <dir>` / `fero install --git <url>`: installs all binary targets by default, or a subset via repeatable `--bin <name>` (e.g. `fero install mykit --bin server --bin worker`) or `--example <name>`. Passing bare `--bin` lists available binaries.

### Internal Implementation

- **Internal crate names**: Because crate names serve as unique identities across name resolution (`resolve`), `cfg(test)`, symbol IDs (`symbols::def_id`), `find_main`, and export data, a package with both a library and binaries cannot give both the same internal crate name. When a package has no library, the main binary uses the package name; otherwise, each binary's internal crate name is `<package>__bin__<name>` (`project::Bin::krate`), reserved in the dependency graph.
  - The user-facing display name is stored in `CrateSpec::display` and `Crate::display` so `Module::path()` (used in log targets and diagnostics) continues to report `<name>::...`.
  - Inside a binary, `<package>::x` refers to the package's library and `crate::x` refers to the binary itself.
- **Package model**: `project::Member` represents a package with an optional `lib` root and an ordered list of `bins` (main binary first, remaining binaries sorted by name). `driver::Unit` corresponds to a single build target, while `-p` continues to select packages.
- **Cache keys**: For crates whose root lies under `src/`, `libcache::key` hashes only files under `src/` (excluding `tests/` and `target/`). Library cache keys also exclude `src/main.fr` and `src/bin/`, so editing a binary does not invalidate the library cache, unless the library itself declares those files as modules (`mod main;`, `mod bin;`).
- **Tooling behavior**:
  - `fero doc`: documents the library when a package has one, lists all package binaries in a **Binaries** section on the crate root page, and renders a dedicated `<crate>/bin.<name>.html` page for each binary (see [doc.md](doc.md)). In a package with both a library and binaries, keep the package-root `README.md` focused solely on the library and place each binary's documentation in its own `main.fr` / `<name>.fr` top-level `//!` comments (or per-binary README).
  - `fero fmt`: treats root files under `src/bin/`, `examples/`, and `xtask/` as crate roots, formats member targets alongside `build.fr`, `examples/<name>/build.fr`, `tests/`, `examples/`, `benches/`, and root `xtask/` (when formatting the project root or with `--workspace`), and supports `-p`, `--workspace` (`--all`), and `--exclude` while keeping standalone file/directory formatting when given explicit non-manifest paths.
  - LSP: analyzes the library if present, otherwise the main binary.
  - `js-wasm32`: builds only the library when present, skipping binaries.

## 2. `[dev-dependencies]`

`[dev-dependencies]` uses the same syntax as `[dependencies]` (including `{ workspace = true }`) and is loaded only for testing and benchmarking:

- Included when compiling library/binary unit tests (`cfg(test)`), integration tests in `tests/`, doctests, and `fero bench`.
- Normal `fero build` and `fero run` ignore `[dev-dependencies]` and do not fetch their Git repositories.
- `fero.lock` records locked commits for dev-dependencies and preserves existing entries across non-test builds.
- **Self-referential dev-dependencies**: A dev-dependency may depend back on the package under test without forming a cycle. The library is built once normally (for the dev-dependency to consume), and the unit-test crate is built separately under the internal name `<name>__test` (preserving the original display name and `std::build` metadata).
- Items marked `#[test]` or `#[bench]` implicitly carry `cfg(test)`, so normal builds do not compile them and unit tests can freely use dev-dependencies.

### Registry Versions and `fero.lock`

- `foo = "1.2"` takes a version from the registry by Cargo's rules for requirements. `fero.lock` records, for each requirement, the version, archive and SHA-256 chosen (and for each git dependency its commit), and builds use those until `fero update` resolves everything again (including `[package-dependencies]`, `[xtask-dependencies]`, and `[xtask.<name>.dependencies]`).
- `fero update --latest` upgrades registry dependency requirements in `fero.toml` (across the workspace root and all members, preserving comments, formatting, and single-comparator `^`/`~`/`=` prefixes) to their latest non-yanked published versions—including major/breaking upgrades—and updates `fero.lock`. Open-ended requirements that already match the latest version (such as `*`, `>=`, or `1.*`) and packages overridden under `[patch.registry]` are left unchanged; pre-releases are only selected when the existing requirement already opts into pre-releases. Pass `--latest --dry-run` to preview manifest upgrades without modifying files.
- A requirement that `fero.lock` does not have takes the highest version already in the program or in `fero.lock` that satisfies it, so that its crates share one crate and its types; only if there is none, the registry's highest. If other requirements also allow that version, and theirs is compatible with it (the same major version, or the same `0.x`), they move to it. Two versions of a crate are in one program only when the requirements are incompatible.
- A `fero.lock` that cannot be read is an error, not a missing file: a build never replaces it with newer versions by itself.

## 3. Parallel Workspace Builds

When `fero build` builds more than one target (multiple workspace members, or a package's library and binaries) with `-j > 1`:

1. Shared dependency crates are built once using the build graph (`graph::plan` and `graph::run`, as in `docs/build-graph.md`).
2. Each target is compiled in a child process (via the internal `fero build <path> --part K` mode, forwarding `-s`, `-a`, `-p`, `--workspace`, `--exclude`, `--bin`, `--target`, and `--var`), with at most `-j` concurrent children.
3. Diagnostics and warnings are printed deterministically in target order (`run_children`).

Single-target builds run directly in the main process.

## 4. `default-members` and `[workspace.package]` Inheritance

- **`default-members` and `--workspace`**: Setting `default-members = [...]` under `[workspace]` restricts root-level `fero build`, `fero check`, `fero test`, `fero bench`, `fero doc`, `fero fmt`, and `fero run` (when invoked without `-p` or `--workspace`) to the listed members. Patterns follow the same rules as `members`, and every default member must be a workspace member. `-p` selects a specific member explicitly; `--workspace` (alias `--all`) selects every member of the workspace regardless of `default-members` or current member subdirectory, and repeatable `--exclude <name>` removes members from `--workspace` (`build`, `check`, `test`, `bench`, `doc`, `fmt`).
- **`[workspace.package]` inheritance**: A workspace manifest may define shared package metadata under `[workspace.package]`: `version`, `authors`, `description`, `license`, `repository`, and `homepage`. Member manifests inherit fields using TOML dotted keys:

```toml
[package]
name = "my-app"
version.workspace = true
authors.workspace = true
```

- `name` cannot be inherited. Inheriting a key not defined in `[workspace.package]` is an error.
- Resolved values populate `Member::info`, `std::build::package_version()` and related metadata functions, and crate cache keys.

## 5. Build Scripts (`build.fr`)

Build scripts support compile-time code and data generation. Unlike Cargo's `build.rs`, Fero build scripts do not configure native static link flags, emit custom `cfg` flags, or compile C code (Fero links dynamic libraries via `#[link]`, and build-time values can be emitted as generated constants).

### Execution and Dependencies

- A package with `build.fr` at its root runs that script before any of the package's crates are compiled (`compiler/crates/fero/src/buildscript.fr`). Directory examples may similarly place a dedicated `examples/<name>/build.fr` (with optional `[example.<name>.build-dependencies]` in the package's `fero.toml`), which runs with `examples/<name>` as its working directory and `FERO_MANIFEST_DIR` and writes to an isolated `FERO_OUT_DIR` (resolved by `$OUT_DIR/` inside that example).
- Build scripts may declare their own dependencies under `[build-dependencies]` (defaulting to `std` only). Declaring `[build-dependencies]` without a `build.fr` is an error.
- Build scripts are executed for both workspace members and dependency packages in dependency order during `deps::load_project` (before `build`, `run`, `test`, or `doc` read any crate). Offline LSP loading reuses the last output (`use_existing`), and `fero update` does not run build scripts.
- Each script is compiled for the host platform using the `fero macro-build` pipeline and program cache (with crate name `<package>__build`), then executed with the package directory as its working directory.

### Environment Variables

| Variable | Description |
|---|---|
| `FERO_OUT_DIR` | Dedicated output directory for this package and target under the build cache |
| `FERO_MANIFEST_DIR` | Absolute path to the package directory |
| `FERO_TARGET` | Target identifier (`<os>-<arch>`) |
| `FERO_PKG_NAME` | Package name |
| `FERO_PKG_VERSION` | Package version (after workspace inheritance) |
| `FERO_FEATURE_<NAME>` | Set to `"1"` for each enabled feature (`-` replaced by `_`, ASCII uppercase) |

### Stdout Directives

Lines written to stdout beginning with `fero:` are interpreted as build directives (unknown `fero:` directives are errors; stdout and stderr are hidden on success unless `-v`/`--verbose` is passed, and shown automatically if the script fails):

- `fero:rerun-if-changed=<path>`: rerun only when the named file or directory changes. Once specified, Fero stops watching all files in the package by default.
- `fero:rerun-if-env-changed=<var>`: rerun when the named environment variable's value changes.
- `fero:warning=<text>`: print a compiler warning (emitted when the script runs).

Whatever these say, the script also reruns when its program, the target, or the package's name or version changes. If the script exits with a non-zero status, compilation fails and reports both stdout and stderr, and the next build runs it again.

### Using Generated Files and `#[path]`

A build script writes generated `.fr` modules or data files into `FERO_OUT_DIR`. Package source files reference them using the `$OUT_DIR/` prefix:

```fero
#[path = "$OUT_DIR/generated.fr"]
mod generated;

const DATA: &str = include_str!("$OUT_DIR/data.txt");
```

- `#[path = "..."]` (`resolve::load::mod_path_attr`) resolves relative to the enclosing file at top level, relative to the module directory inside an inline `mod`, or as an absolute path. A `#[path]` target acts like `mod.fr`: submodules declared inside it are resolved adjacent to that file.
- Using `$OUT_DIR/` in a package without a `build.fr` is an error.
- For cache keys, `resolve::load::module_paths` scans `#[path]` attributes across source files and includes hashes of referenced files outside `src/` (and their submodules).

### Caching

- Output directories live at `<cache>/build/<hash-of-package-and-target>/out` (or a temporary directory if caching is disabled) and are not cleared between runs.
- A sibling `state` file records the compiled script hash, target, declared `rerun-if-changed` paths (or all non-dot, non-`target/` package files if none were declared), declared `rerun-if-env-changed` variables, input hashes, and output directory hash. If nothing changed, the script is skipped.
- The output directory hash is folded into each crate's cache key (`buildscript::key_line`), and generated files are recorded in the program cache manifest.
- Child processes (`compile-crate`, `build --part`, `macro-build`, test runners) receive package output directories and hashes via `FERO_OUT_DIRS` and do not re-execute build scripts.

## 6. `include_str!` and `include_bytes!`

The two macros are in the prelude, as in Rust:

```fero
const HELP: &str = include_str!("help.txt");
const ICON: &[u8] = include_bytes!(concat!("icons/", "app.png"));
```

- **Expansion**: They are built-in macros: the compiler replaces a call with a string or byte string literal of the file's contents when it expands macros, so that `concat!(include_str!("a.txt"), "\n")` and `println!(include_str!("format.txt"), x)` work, as in Rust. `include_bytes!` is a `&'static [u8; N]`.
- **Path**: A string literal, or a macro that makes one (expanded first), relative to the calling source file or starting with `$OUT_DIR/`. A file that cannot be read, or is not UTF-8 (for `include_str!`), is an error at the argument.
- **Caching**: Before parsing a crate, `libcache::key` scans source files (`include::scan`) for literal arguments of `include_str!` and `include_bytes!` and folds their content hashes into the crate's cache key. The files a compilation actually reads (whatever the call looks like: a renamed import, a macro expansion, a path made by `concat!`) are recorded per crate with its cache entry (`<slot>.mdeps`, beside the files macros track), and the next key also hashes those the scan missed (`cache::deps_key`), so the crate and its dependents are rebuilt when they change. Read file contents are also tracked in the program cache manifest.
- **Cross-crate and generics**: The export data of a crate has the literals. A crate that uses its generic functions or default trait methods does not read the files again, and because the defining crate's cache key includes the files' hashes, edits rebuild both crates.

## 7. `[features]` and `[doc]`

Packages support Cargo-style additive features (`[features]`) and documentation feature defaults (`[doc]`) in `fero.toml`:

```toml
[dependencies]
core = { path = "../core", default-features = false, features = ["alloc"] }
serde = { version = "0.1.0", optional = true }

[features]
default = ["alloc"]
alloc = []
json = ["dep:serde", "core/json"]
weak = ["serde?/derive"]

[doc]
all-features = true
```

- **Conditional compilation**: `#[cfg(feature = "...")]` (including `all(...)`, `any(...)`, `not(...)`) is evaluated per crate on modules, items, `impl`/trait items, struct fields, and enum variants.
- **Optional dependencies**: Dependencies marked `optional = true` (in `[dependencies]`) are only fetched and compiled when activated. Following Cargo 1.60+ rules, an optional dependency `foo` automatically defines an implicit feature `foo = ["dep:foo"]` unless some feature explicitly references `"dep:foo"`. `"dep/feat"` activates optional dependency `dep` and its feature `feat`; `"dep?/feat"` enables `feat` only if `dep` is activated elsewhere.
- **Additive unification & workspace inheritance**: Dependency features are unified additively across the dependency graph. Workspace dependencies (`{ workspace = true, features = [...], default-features = false, optional = true }`) merge member features with `[workspace.dependencies]` and allow member-level `default-features` and `optional` overrides.
- **CLI flags**: `-F` / `--features <FEATURES>` (comma- or space-separated, repeatable; supports `pkg/feat` and `dep/feat`), `--all-features`, and `--no-default-features` are available on `build`, `check`, `run`, `test`, `bench`, `doc`, and `expand`.
- **Caching**: Enabled features are folded into crate build-cache slots and build-script directories, so switching feature sets does not clobber cached artifacts.
- **`[doc]` table**: Optional `all-features`, `features`, and `no-default-features` keys configure default feature selection for `fero doc` (overridden whenever any CLI feature flag is supplied).

## 8. Binary-Only Dependencies (`[bin-dependencies]` and `[bin.<name>.dependencies]`)

Unlike Cargo (which forces library+CLI packages to either split into multiple crates or expose CLI dependencies behind `optional = true` features), Fero supports binary-only dependencies directly in `fero.toml`:

```toml
[dependencies]
# Library dependencies (also available to all binaries in the package)
serde = "0.1"

[bin-dependencies]
# Shared by all binaries (src/main.fr and src/bin/*), ignored by library consumers
cli = "0.2"
term = "0.1"

[bin.server.dependencies]
# Available only to the `server` binary (src/bin/server.fr or src/bin/server/main.fr)
http = "0.1"

[bin."my-worker".dependencies]
# Quoted key when a binary name contains `-`
queue = { workspace = true }
```

- **Target isolation**:
  - The library target (`src/lib.fr`) sees only `[dependencies]`. It cannot import crates from `[bin-dependencies]` or `[bin.<name>.dependencies]`.
  - Each binary `<name>` sees `[dependencies]`, `[bin-dependencies]`, and `[bin.<name>.dependencies]` (plus the package's own library if present). One binary cannot import another binary's `[bin.<other>.dependencies]`.
  - Unit tests inside binary `<name>` inherit that binary's dependencies plus `[dev-dependencies]`.
- **Selective loading & zero downstream overhead**:
  - When another package depends on this package as a library, `[bin-dependencies]` and `[bin.<name>.dependencies]` are completely ignored—never fetched, resolved, or compiled.
  - `fero doc` on a library package ignores all binary-only dependencies.
  - Commands targeting a specific binary (`fero build --bin server`, `fero run --bin server`, `fero check --bin server`, `fero install <pkg> --bin server`) load only `[bin-dependencies]` and `[bin.server.dependencies]`, skipping other binaries' per-bin dependencies.
- **Validation & publishing**:
  - Both tables support the same dependency syntax as `[dev-dependencies]` (including `{ workspace = true }`; `optional = true` is only allowed in `[dependencies]`).
  - Declaring `[bin-dependencies]` in a package with no binary targets, or `[bin.<name>.dependencies]` for a binary name that does not exist, is a manifest error.
  - `fero publish` verifies that all `[bin-dependencies]`, `[bin.<name>.dependencies]` and `[build-dependencies]` use registry version dependencies (no local `path` or `git` URLs) so `fero install` works cleanly, without adding them to the registry index's library `deps` list.

## 9. Example-Only Dependencies and Example Build Scripts

Like `[bin-dependencies]` for binaries, Fero supports example-only dependencies and per-example build scripts directly in the package's `fero.toml`—without requiring Cargo-style `required-features` hacks or separate sub-packages:

```toml
[dependencies]
# Library dependencies (also available to all examples)
serde = "0.1"

[example-dependencies]
# Shared by all examples (examples/*.fr and examples/*/), ignored by normal builds and consumers
hex = "0.1"

[example.dashboard.dependencies]
# Available only to the `dashboard` example (examples/dashboard.fr or examples/dashboard/)
window = "0.2"

[example.helloworld.build-dependencies]
# Build-script dependencies for `examples/helloworld/build.fr`
grpc = { path = "." }
```

- **Directory examples & isolated build scripts**:
  - Examples are discovered at `examples/<name>.fr`, `examples/<name>/main.fr`, and `examples/<name>/src/main.fr`.
  - Any directory example (`examples/<name>/`) may include its own `examples/<name>/build.fr` script with optional `[example.<name>.build-dependencies]`.
  - `examples/<name>/build.fr` runs with `examples/<name>` as its working directory and `FERO_MANIFEST_DIR`, and writes generated code or data to an isolated `FERO_OUT_DIR` (resolved via `$OUT_DIR/` inside that example without colliding with the package's root `build.fr` or other examples).
- **Target isolation & zero downstream overhead**:
  - Each example `<name>` sees `[dependencies]`, `[dev-dependencies]`, `[example-dependencies]`, and `[example.<name>.dependencies]` (plus the package's own library). One example cannot import another example's per-example dependencies.
  - Normal `fero build`, `fero run`, plain `fero test`, `fero doc`, and downstream library consumers completely ignore `[example-dependencies]`, `[example.<name>.dependencies]`, `[example.<name>.build-dependencies]`, and `examples/<name>/build.fr`.
  - Commands targeting a specific example (`fero run --example helloworld`, `fero build --example helloworld`, `fero check --example helloworld`) load only shared `[example-dependencies]` and that example's dependencies and build script.
- **Validation**:
  - Declaring `[example-dependencies]` in a package with no examples, `[example.<name>.dependencies]` for a nonexistent example, or `[example.<name>.build-dependencies]` without `examples/<name>/build.fr` is a manifest error.

## 10. Overriding Dependencies (`[patch]`)

Like Cargo's `[patch]` section, a project's root `fero.toml` (the workspace root, or the package's `fero.toml` for standalone packages) can override the source of registry or Git dependencies across the entire dependency graph—including transitive dependencies:

```toml
[patch.registry]
# Override a registry dependency with a local checkout
codegen = { path = "../../fero-crates/codegen" }

[patch."https://github.com/org/repo"]
# Override a Git dependency with a local path or another Git revision
foo = { path = "../foo" }
```

- **Root-only scope**: Only `[patch.*]` in the project root `fero.toml` takes effect; `[patch]` in transitive dependencies is ignored, and `[patch]` in non-root workspace members emits a warning and is ignored.
- **Relative paths**: Local `path` values in `[patch.*]` are resolved relative to the root `fero.toml` directory.
- **Source-only override**: Patches override only the dependency's source (`path`, `git`/`tag`/`rev`, or `version`). Features and `default-features` requested by each dependent remain intact and are unified normally; `features` and `default-features` are rejected inside `[patch]`.
- **Multiple versions**: When a single patch targets a registry package name, it replaces all matching requests (even if the local checkout's version is a newer `-dev` version). When multiple patches target the same registry package (via `package = "..."` under distinct keys), Fero matches each patch by its SemVer version against the requested requirement.
- **Publishing guard**: `fero publish` rejects publishing while `[patch]` is present in the package or workspace root manifest so verification always runs against real published dependencies.

## 11. Application Packaging (`fero package`)

`fero package` compiles a binary or example target and packages it into native platform installers using the pure-Fero `packager` ecosystem (`.msi`, `.dmg`, `.deb`, `.rpm`, and `.AppImage`) with zero external packaging tools required (see [package.md](package.md) for the complete CLI and format option reference):

```toml
[package]
name = "my-app"
version = "0.1.0"
description = "Cross-platform desktop application"
authors = ["Your Name <you@example.com>"]
license = "MIT"

[package-dependencies]
# Loaded ONLY during `fero package` when compiling `package.fr`
compress = "0.2.2"

[bin.my-app.package]
gui = true
name = "My App"
identifier = "com.example.my-app"
# Single PNG or array of hand-tuned pixel sizes (e.g. ["assets/icon-16.png", "assets/icon-32.png", "assets/icon.png"])
icon = "assets/icon.png"
default-locale = "en"
resources = ["assets/data", "LICENSE"]
# Optional custom hook script path (default: package.fr at manifest root)
# script = "scripts/package.fr"
# Optional hook stages (default: ["before"])
stages = ["before", "after"]

[bin.my-app.package.l10n.zh-CN]
name = "我的应用"
description = "跨平台示例应用"

[bin.my-app.package.formats]
windows = ["msi"]
macos = ["dmg"]
linux = ["deb", "rpm"]

[bin.my-app.package.dmg]
volume-name = "My App Installer"
min-system-version = "13.0"
adhoc-sign = true
applications-symlink = true
category = "public.app-category.utilities"

[bin.my-app.package.msi]
manufacturer = "Example Corp"
desktop-shortcut = true
per-machine = true

[bin.my-app.package.deb]
section = "utils"
depends = ["libc6 (>= 2.31)"]

[bin.my-app.package.rpm]
release = "1"
group = "Applications/System"

[example.demo.package]
gui = false
resources = ["examples/demo/assets"]
```

- **Target independence**: Packaging configurations live under `[bin.<name>.package]` and `[example.<name>.package]` with no implicit inheritance between targets. By default `fero package` packages the package's main binary (`src/main.fr`) or sole binary; use `--bin <name>`, `--all-bins`, or `--example <name>` to select targets explicitly.
- **GUI mode vs Windows subsystem**: `gui = true` controls macOS `.app` bundle layout, Linux `.desktop` `Terminal=false`, and Windows MSI shortcuts. On Windows, the PE executable subsystem (`console` vs `windows`) remains solely controlled by `#![windows_subsystem = "windows"]` in source code.
- **Format selection**: Output formats must be configured explicitly per target OS under `[...package.formats]` (`windows`, `macos`, `linux`), paired with `--platform <platform>` for cross-packaging (including `macos-universal`).
- **Localization (`l10n`)**: Set `default-locale` and `[...package.l10n.<locale>]` (`name`, `description`, `copyright`) to emit macOS `.lproj/InfoPlist.strings` + `CFBundleLocalizations`, Linux `.desktop` `Name[...]` / `Comment[...]` entries, and matching Windows MSI `language-id` metadata.
- **Hook scripts (`package.fr`) & isolated directories**:
  - When a package contains `package.fr` (or specifies `script = "..."`), Fero compiles it once using `[package-dependencies]` (never loaded during normal `build`/`run`/`test`) and executes it for each configured stage (`before` after binary compilation and static `resources` copy; optional `after` after installers are written, receiving `FERO_PKG_ARTIFACTS`).
  - Every target and build triple receives four isolated directories passed via environment variables:
    - `FERO_PKG_TEMP_DIR`: `$FERO_CACHE/package/<hash>/tmp` (cleared before each run and removed on success)
    - `FERO_PKG_CACHE_DIR`: `$FERO_CACHE/package/<hash>/cache` (preserved across runs and managed by `fero cache`)
    - `FERO_PKG_RESOURCES_DIR`: staging directory containing copied `resources` where `before` hooks write processed assets
    - `FERO_PKG_OUT_DIR`: `target/package/<os>-<arch>` (or `.../examples` for examples, overridable via `-o/--out-dir`)
  - Like `build.fr`, `package.fr` output is hidden on success (pass `-v`/`--verbose` to display it) and printed in full on failure.
  - Additional metadata variables (`FERO_PKG_NAME`, `FERO_PKG_VERSION`, `FERO_PKG_DISPLAY_NAME`, `FERO_PKG_IDENTIFIER`, `FERO_PKG_OS`, `FERO_PKG_ARCH`, `FERO_PKG_TARGET`, `FERO_PKG_TARGET_KIND`, `FERO_PKG_TARGET_NAME`, `FERO_PKG_GUI`, `FERO_PKG_STAGE`, `FERO_PKG_MANIFEST_DIR`, `FERO_PKG_BIN_PATH`) are exposed to `package.fr`.

## 12. Project Tasks (`xtask/`)

Instead of Cargo's `.cargo/config.toml` alias + dedicated workspace crate boilerplate, Fero natively discovers project automation tasks placed under `xtask/` at the project or workspace root:

```text
my-project/
├── fero.toml
└── xtask/
    ├── common/
    │   └── mod.fr      # shared helper module (no main.fr -> not listed as a task)
    ├── codegen.fr      # single-file task: `fero codegen`
    └── dist/
        ├── main.fr     # directory task: `fero dist` (or `xtask/dist/src/main.fr`)
        └── archive.fr  # private submodule of `dist`
```

Optional task descriptions and isolated dependencies live in the project or workspace root `fero.toml`:

```toml
[xtask-dependencies]
# Shared by all tasks in xtask/; never loaded by normal builds, tests, or library consumers
cli = "0.2"
# Workspace roots can also reference [workspace.dependencies]
# helper = { workspace = true }

[xtask.codegen]
description = "Regenerate parser tables from grammar"

[xtask.dist]
description = "Build release artifacts and verify checksums"

[xtask.dist.dependencies]
# Available only to the `dist` task
zip = "0.4"
```

- **Discovery & shared helpers**:
  - Tasks are discovered at `xtask/<name>.fr`, `xtask/<name>/main.fr`, and `xtask/<name>/src/main.fr` at the project root (the workspace root for workspaces, or the package directory for standalone packages), even when `fero` is invoked from a subdirectory.
  - Subdirectories without `main.fr` or `src/main.fr` (such as `xtask/common/mod.fr`) are ignored during discovery so tasks can share helper modules via `mod common;` or `#[path = "../common/mod.fr"] mod common;`.
  - `[xtask-dependencies]` and `[xtask.<name>]` must be declared in the workspace root `fero.toml` (not in non-root member manifests) and are validated against discovered tasks when running, checking, or testing tasks.
- **Help listing & invocation**:
  - Running `fero`, `fero --help`, or `fero help` inside a project with `xtask/` displays a dedicated `Tasks (xtask/):` section after `Options:`, showing each task and its optional `description` from `fero.toml`.
  - Run any task directly with `fero <task> [args...]` (all trailing flags, including `--help` and `-d`, are passed verbatim to the task; leading compiler switches like `fero -d timing <task>` still apply to Fero).
  - Run `fero help <task>` to print a task's description, source path, and usage.
  - **Reserved built-in names**: Task names in `xtask/` must not conflict with built-in `fero` subcommands (such as `build`, `test`, `check`, `fmt`, `doc`, etc.); conflicting names are rejected with an error prompting you to rename the task.
  - Type-check and lint tasks without running them using `fero check --xtasks` (all tasks), `fero check --xtask <name>` (a single task), or directly by entry file (`fero check xtask/<name>.fr`), with full support for `-A`/`-W`/`-D` lint flags (e.g. `fero check --xtasks -D warnings`).
  - Run unit tests inside `xtask/` with `fero test --xtasks` (all tasks), `fero test --xtask <name>` (a single task), or directly by entry file (`fero test xtask/<name>.fr`); xtask test harnesses receive the same `FERO` / `FERO_PROJECT_ROOT` / `FERO_WORKSPACE_ROOT` environment variables and support all `fero test` options (`--no-run`, `--check`, `-j`, `--timeout`, `--coverage`, filters, and `-- <harness args>`).
- **Build caching & runtime environment**:
  - Tasks compile into `$FERO_CACHE/xtask/<hash>/<name>` (managed by `fero cache show` / `fero cache clean` and automatic 5-day trimming, falling back to a per-run temporary directory when `FERO_CACHE=off`), keeping `<root>/target/` free of internal task binaries while reusing Fero's global incremental build cache (including automatic invalidation on edits to `xtask/`, shared `xtask/common/mod.fr`, `fero.toml`, or `fero.lock`, and automatic orphan cleanup).
  - Tasks preserve the caller's working directory and receive `FERO` (path to the running `fero` executable), `FERO_PROJECT_ROOT` (canonical project/workspace root), and `FERO_WORKSPACE_ROOT` (set in workspaces and cleared in standalone projects). On Unix, `fero` executes cached tasks via `execv` so signals and interactive TTYs pass through natively (falling back to a child process when `FERO_CACHE=off` so the temporary binary is cleaned up on exit).
- **Tooling integration**:
  - `[xtask-dependencies]` and `[xtask.<name>.dependencies]` are completely isolated from normal `fero build`, `fero run`, `fero check`, `fero test`, `fero doc`, and downstream library consumers.
  - `fero update` updates xtask dependencies in `fero.lock`, `[patch]` overrides apply to xtask dependencies without false unused-patch warnings, and `fero fmt` formats `xtask/` when run at the project root or with `--workspace` (leaving `xtask/` untouched when formatting a single member subdirectory).
