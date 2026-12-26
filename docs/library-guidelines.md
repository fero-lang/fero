# Fero Library Crate Guidelines

Design, documentation, testing, and CI conventions for Fero library crates (including official crates in `fero-crates` and packages published to the Fero Registry).

---

## 1. Keep Top-Level Exports Focused

When a library defines many types, traits, and functions, export **only the most commonly used items** from the crate root (`src/lib.fr`). Organize secondary, low-level, or specialized APIs into well-named submodules so users can discover the primary entry points immediately without wading through a flat namespace.

- **Optional `prelude` module**: If a library has a large set of core types or traits that users almost always need to import together, provide a `pub mod prelude;` re-exporting them so callers can write `use my_crate::prelude::*;` cleanly. Keep `prelude` curated to genuinely ubiquitous items to avoid name collisions.

```fero
//! Fast JSON serialization and deserialization.

pub mod de;
pub mod ser;
pub mod value;

pub use de::from_str;
pub use ser::to_string;
pub use value::Value;
```

## 2. Prefer Methods and Associated Functions Over Top-Level Free Functions

Avoid exposing standalone top-level free functions at the crate root. Attach operations as methods or associated functions on the type they logically belong to so APIs are easy to discover on their owning type and the crate root stays clean.

- **Reserve top-level free functions for genuinely ubiquitous entry points**: Only place a function at the crate root when it is a primary, high-frequency entry point of the entire crate (such as `json::from_str`, `json::to_string`, or `open::that`) where requiring a type prefix every time would add unnecessary friction.
- **Keep `prelude` free of niche helpers**: Operations scoped to a single type or workflow belong as methods or associated functions on that type rather than as top-level exports.

```fero
// Prefer: grouped on the owning type
let locales = Locale::system_all();
let parsed = Locale::parse_accept_language(header);

// Avoid: cluttering the crate root with type-specific free functions
let locales = my_crate::system_locales();
let parsed = my_crate::parse_accept_language(header);
```

## 3. Minimize Public Visibility

Do not expose internal types, helpers, constants, or modules as `pub` unless there is a clear, deliberate reason for downstream users to depend on them.

- Default to private visibility; use `pub(crate)` or `pub(super)` for cross-module sharing within the crate.
- **Keep fully re-exported submodules private**: If every public item of a submodule is re-exported at the crate root (or parent module), declare the submodule private (`mod foo;` with `pub use foo::{...};`) instead of `pub mod foo;`. Avoid exposing the same items through two redundant public paths.
- Rely on Fero's `unreachable_pub` lint (enabled by default) to catch `pub` items trapped inside private modules.
- Keep struct fields private when invariants must be maintained, exposing constructors and accessor methods instead.

## 4. Use `Result` for Recoverable Errors and Avoid Unnecessary Panics

Public APIs should return `Result<T, Error>` for recoverable failures (invalid input, I/O errors, parse failures, protocol errors) rather than calling `unwrap()` or `panic!()`.

- Provide a clear, descriptive error type that implements `Display` (and `Debug`).
- Reserve panics for violated programmer contracts (such as out-of-bounds indices), and document panic conditions in a `# Panics` section on the item's doc comment.

## 5. Use `[features]` When Appropriate

When a library offers optional functionality, alternate backends, or integrations that pull in heavier dependencies, gate them behind `[features]` in `fero.toml` (see [docs/packages.md](packages.md#7-features-and-doc)):

```toml
[dependencies]
serde = { version = "0.1.0", optional = true }

[features]
default = []
serde = ["dep:serde"]

[doc]
all-features = true
```

- Mark optional dependencies `optional = true` so users who do not enable the feature neither fetch nor compile them.
- Use explicit `"dep:<name>"` entries when you want to avoid exposing an implicit feature with the dependency's name.

## 6. Keep Features Additive (Avoid Mutually Exclusive Features)

Features should be **purely additive** and never mutually exclusive whenever possible:

- Enabling a feature should add capabilities or implementations without breaking code compiled without it.
- **Do not gate `enum` variants behind `#[cfg(feature = "...")]`**: Adding variants to a public `enum` when a feature is enabled breaks exhaustive `match` expressions in other crates during dependency feature unification. Keep public `enum` variants unconditional (or model feature-specific payloads as separate types/modules).
- Additive features guarantee that dependency feature unification across a workspace and `--all-features` builds, tests, and documentation work cleanly without conflicts.
- If a rare conflict cannot be avoided, document it clearly and configure `[doc]` in `fero.toml` so `fero doc` and `fero publish` select a valid feature set.

## 7. Enforce `#![deny(missing_docs)]`

Add `#![deny(missing_docs)]` at the top of `src/lib.fr` so every public module, type, trait, field, variant, function, method, constant, and static has documentation:

```fero
#![deny(missing_docs)]
```

- Document intent, arguments, return values, and edge cases rather than restating the signature.
- Provide focused doc examples on **important or non-trivial/complex functions and methods** (such as key entry points, functions with subtle options/invariants, or multi-step usage); trivial getters and self-explanatory helpers do not need boilerplate examples.

## 8. Provide Sufficient Tests and Benchmarks

Every library crate should have thorough automated verification and performance baselines:

- **Unit tests** (`#[cfg(test)] mod tests`) covering internal logic and edge cases.
- **Integration tests** (`tests/*.fr`) exercising the public API as downstream consumers use it.
- **Doctests** in `///` and `//!` comments (executed by `fero test` / `fero test --doc`).
- **Benchmarks** (`#[bench]` functions or `benches/*.fr`, executed via `fero bench`) covering performance-sensitive operations and hot paths.

## 9. Include `examples/` When Useful

For libraries with non-trivial setup, multi-step workflows, or typical end-to-end use cases, add runnable examples under `examples/<name>.fr`, `examples/<name>/main.fr`, or `examples/<name>/src/main.fr`:

```sh
fero run --example basic
fero build --examples
fero check --examples
```

Examples can import the crate by its package name alongside `[dependencies]`, `[dev-dependencies]`, shared `[example-dependencies]`, and per-example `[example.<name>.dependencies]`. Complex directory examples (`examples/<name>/`) can also include their own `examples/<name>/build.fr` with `[example.<name>.build-dependencies]` and an isolated `$OUT_DIR`, serving as both living documentation and compile-checked usage samples without polluting normal builds or library consumers.

## 10. Follow Fero's Default Lint Configuration

Code should compile cleanly under Fero's default lint settings (`fero check --all-targets -D warnings`):

- Do **not** silence warnings with `#[allow(...)]` or `#![allow(...)]` unless there is a compelling, specific reason (and add a brief comment explaining why when an allow is genuinely unavoidable).
- Keep formatting canonical with `fero fmt`.

## 11. Complete Package Metadata, Crate Docs, and `README.md`

Ensure `fero.toml` and top-level documentation are ready for discovery and publishing (`fero search`, `fero publish`, and registry docs):

- Populate `[package]` fields in `fero.toml`: `name`, `version`, `description`, `license`, `repository`, `authors`, `categories`, and `keywords`.
- Write a clear crate-level `//!` overview at the top of `src/lib.fr` with a **quick-start example demonstrating the library's primary, real-world usage** (plus a brief summary of available `[features]` when applicable):
  - Prefer a runnable doctest when the primary workflow is self-contained.
  - When the primary workflow cannot run in an isolated test environment (e.g., it requires external files, network access, a window, or a GPU), **still write the realistic primary-workflow example using ```` ```fero,no_run ````** so `fero test --doc` still compile-checks it — never substitute a contrived snippet of a secondary helper type just to make a doctest execute at runtime.
- Keep `README.md` concise, accurate, and aligned with the crate's `//!` documentation and examples.
- **Separating library and binary docs**: When a crate contains both a library (`src/lib.fr`) and one or more binaries (`src/main.fr`, `src/bin/<name>.fr`, or `src/bin/<name>/main.fr`), keep the package-root `README.md` (and `src/lib.fr`'s `//!` overview) focused exclusively on the **library**. Put each binary's usage and CLI documentation in the top-level `//!` comments of that binary's entry file (`src/main.fr`, `src/bin/<name>.fr`, or `src/bin/<name>/main.fr` — or in its own `src/bin/<name>/README.md` / `src/bin/<name>.md`), which `fero doc` automatically surfaces in the crate's **Binaries** section and each binary's dedicated `<crate>/bin.<name>.html` page.

## 12. Keep Dependencies Lean, Cross-Platform Friendly, and Zero-Overhead for Unused Platforms/Features

- Avoid adding dependencies for trivial helpers that can be written cleanly using `std`.
- When a library package also ships CLI binaries (`src/main.fr` or `src/bin/*`), put CLI-only dependencies (such as argument parsers or terminal UI crates) in `[bin-dependencies]` or `[bin.<name>.dependencies]` instead of `[dependencies]` so downstream library users never pay for them.
- Avoid unintentionally tying a library to a single operating system or architecture. When platform-specific code is necessary, isolate it cleanly behind `#[cfg(target_os = "...")]` / `#[cfg(target_arch = "...")]` and consider compatibility across Linux, macOS, Windows, and `js-wasm32`.
- **No memory or type overhead for unused platforms or disabled features**:
  - Do **not** keep platform-specific struct fields, methods, helper modules, or stub/dummy type definitions compiled on platforms that do not use them. For example, gate Web-only fields and builders (such as `canvas_id` / `with_canvas_id`) behind `#[cfg(target_arch = "wasm32")]` so desktop builds carry zero extra fields or unused types.
  - Do **not** wrap a single enabled backend inside a multi-variant runtime dispatch `enum` or alias disabled backend features to `noop` stub modules. Instead, dispatch at the module level: re-export the single enabled backend directly when only one feature is active, export `noop` only when all backends are disabled, and compile the multi-backend dispatch `enum` **only** when two or more backends are enabled simultaneously.
  - Note: this applies to internal/private types, modules, and platform-specific APIs; **public** `enum` variants must still remain unconditional to preserve additive feature unification (see Section 6).

## 13. Verify Documentation Builds Cleanly

Verify HTML documentation generation before releasing or merging API changes:

```sh
fero doc --no-deps -D warnings
```

- When the crate defines features, configure `[doc]` in `fero.toml` (e.g., `all-features = true`) or verify with `--all-features` so optional APIs and their feature badges are documented.
- Resolve all broken intra-doc link warnings reported by `fero doc`.

## 14. Check Code, Formatting, Tests, and Docs in CI

Every library repository should configure CI to validate all of the following on push and pull requests:

1. **Formatting**: `fero fmt --check`
2. **Static analysis & lints**: `fero check --all-targets -D warnings` (or `fero test --check -D warnings`)
3. **Tests (unit, integration, and doctests)**: `fero test`
4. **Feature matrix** (when `[features]` exist): test `--no-default-features`, default features, and `--all-features` (plus any important individual feature combinations)
5. **Documentation**: `fero doc --no-deps -D warnings` (confirming clean generation with no broken links)

### Example Checklist

```sh
fero fmt --check
fero check --all-targets -D warnings
fero test
fero test --all-features        # when [features] are defined
fero test --no-default-features # when default features are non-empty
fero doc --no-deps -D warnings
```
