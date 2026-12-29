# fero doc

HTML documentation generator for a crate, its dependencies, and `std` (modeled on `rustdoc` / `cargo doc`), together with doctests run by `fero test`.

## Command

```sh
fero doc [path] [-p name] [--workspace] [--exclude name] [-F/--features list] [--all-features] [--no-default-features] [--no-deps] [--target target] [--open] [-o dir] [--show-coverage] [--show-missing] [-D warnings]
```

- Documents the crate (or workspace members, or `-p name`), all dependencies, and `std` into `target/doc/` (or `-o dir`). `--no-deps` documents only the target crate (omitting links to dependencies).
- Feature selection follows `-F/--features`, `--all-features`, and `--no-default-features`. When no feature flags are given on the command line, `fero doc` honors `[doc]` settings (`all-features`, `features`, `no-default-features`) in `fero.toml` if present, otherwise using the package's `default` feature.
- Crate root pages prefer the package's `README.md` when present, falling back to top-level `//!` comments in `src/lib.fr` (or the main binary for single-binary crates).
- Packages containing binaries (`src/main.fr`, `src/bin/<name>.fr`, or `src/bin/<name>/main.fr`) list them in a dedicated **Binaries** section on the crate root page and generate an individual `<crate>/bin.<name>.html` page for each binary (with its `fero install` command, source link, and Markdown documentation—preferring the binary's own `README.md` / `<name>.md` over top-level `//!` comments in its entry file). Binaries are also indexed in `search-index.js`. Because of this separation, when a crate has both a library and binaries, the package-root `README.md` should document only the library, while each binary's documentation should live in its entry file (`src/main.fr`, `src/bin/<name>.fr`, or `src/bin/<name>/main.fr`) or its per-binary README.
- Items, modules, fields, variants, re-exports, `impl` blocks, methods, and implementors gated by `#[cfg(feature = "...")]` automatically display concise feature badges (e.g. `serde`, `serde and extra`, propagated from enclosing modules and deduplicated in child listings), alongside multi-target platform badges. Crate root pages also display a **Features** section listing all declared `[features]` (marking default-enabled features and what each feature enables).
- Multi-target documentation merging prunes redundant target resolves by grouping platforms not distinguished by `#[cfg(...)]` predicates, and resolves crates in signature-only (`doc_only`) mode without resolving function bodies.
- `--open` opens `target/doc/<crate>/index.html` in the default browser (`open`, `xdg-open`, `start`).
- `--show-coverage` reports documentation and example coverage per file; `--show-missing` lists undocumented public items.
- Emits warnings for broken intra-doc links in the documented crate (not in its dependencies; running `fero doc` in `lib/std` checks `std`'s links). Pass `-D warnings` (or `-D broken_intra_doc_links`) to treat broken links as errors and exit non-zero in CI.

## What Is Documented

Everything reachable by another crate through a chain of `pub` modules and `pub` visibility (`pub(crate)` and private items are excluded), along with `pub use` re-exports:

- An item is documented at its defining path if that path is public; an item reachable only through a re-export (from a private module or another crate) is documented inline at the re-export; a re-export of an item documented elsewhere appears under **Re-exports** with a link.
- `#[doc(hidden)]` hides an item and its contents.
- **Documentation text**: the `///`, `/** */`, and `#[doc = "..."]` before an item, a field (also of an enum variant), or a variant; other comments, attributes, and blank lines between them and the item are skipped. A module's file (or braces) and the crate root have `//!`, `/*! */`, and `#![doc = "..."]` at the top, before any item. `////` and `/***` are ordinary comments.
- The `pub` functions and statics of an `extern` block are documented as those of its module.
- Private struct fields are rendered as `/* private fields */`.
- **Impls**: inherent `impl` blocks appear on the type's page (their `pub` items); trait `impl` blocks appear both on the implementing type's page and in the trait's implementors list regardless of which module or documented crate defines them. Impls on primitive types in `std` generate primitive pages (`primitive.str.html`).
- **Trait items**: required and provided methods, associated types, and associated constants. An `impl` method without its own doc comment inherits the trait method's documentation.

## Output Structure

```text
target/doc/
  index.html                 documented crates overview
  static/style.css, main.js  shared stylesheet and search script
  search-index.js            all crates' items (name, kind, path, summary)
  <crate>/index.html         crate root module
  <crate>/bin.<name>.html    binary executable page (when package defines binaries)
  <crate>/<mod>/index.html   submodule
  <crate>/<mod>/struct.Name.html  (also enum., trait., fn., type., constant.,
                                   static., macro., attr., derive.,
                                   primitive.; a union is a struct.)
```

- Each page includes a sidebar (crate info, module items or type methods/impls), a search box, syntax-highlighted declarations with linked types, rendered documentation, and item sections.
- Module pages group items into Re-exports, Modules, Structs, Enums, Traits, Functions, Type Aliases, Constants, Statics, Macros, Attribute Macros, Derive Macros, and Primitive Types, each accompanied by the first paragraph of its documentation.
- Client-side search (`main.js`) filters `search-index.js` by name and then by path without requiring a server.
- Code blocks and declarations are syntax-highlighted (keywords, strings, comments, numbers).

## Markdown Support

Supports the CommonMark subset used in documentation, matching `rustdoc` (including tables and strikethrough):

- **Blocks**: ATX headings, paragraphs, fenced (```` ``` ```` and `~~~`) and indented code blocks, block quotes, nested bullet and ordered lists, thematic breaks, and GitHub-style tables.
- **Inlines**: code spans, emphasis and strong (`*`, `_`), strikethrough (`~~`), inline/reference/auto links, images, backslash escapes, and hard line breaks.
- **Intra-doc links**: `` [`Name`] ``, `[Name]`, and `[text](path::Name)` resolve relative to the item's module (`std::vec::Vec`, `Self::new`, `crate::a::B`). Primitive types and methods (`u8`, `str::len`) resolve when no item shadows them, or explicitly via `prim@`. Fragments (`[examples](crate#examples)`) link to headings on the target page.
- Anchors: `#structfield.x`, `#variant.V`, `#variant.V.field.x`, `#method.f`, `#tymethod.f`, `#associatedconstant.C`, `#associatedtype.T`. A name that several `impl` blocks of a type define (`impl S<i32>`, `impl S<u8>`) has `-1`, `-2`, ... from its second use.
- Raw HTML is escaped and displayed as text.

## Doctests

`fero test` extracts and executes code blocks from documentation comments (`///`, `//!`, `/** */`, and `/*! */`, not `#[doc = "..."]`) in library crates (files in the `src/lib.fr` module tree):

- Fenced blocks with no language tag, `fero`, `rust`, or an `edition20xx` are treated as doctests; other language tags are ignored. Supported attributes after the language tag: `ignore` (skipped), `ignore-<os>` or `ignore-unix` (skipped there), `no_run` (compiled only), `should_panic`, and `compile_fail` (compiled alone and required to fail).
- Lines starting with `# ` (or a bare `#`) are compiled in the test but hidden in rendered HTML.
- Each doctest becomes a `#[test]` in a generated program that depends on the library crate (`use mycrate::Thing;`). If the snippet defines `fn main` or `async fn main`, its items are placed in a dedicated module and the test calls that `main` (driving `async fn main` on `std::task::block_on`); otherwise the snippet forms the test body directly.
- Tests are named by file, line, and item, e.g., `src_lib_fr::line_12_thing_new` (analogous to rustdoc's `src/lib.rs - Thing::new (line 12)`). `fero test . <name>` filters them alongside other tests; `fero test --doc` runs only doctests.
- The generated program is written to `target/doctest/<crate>/src/main.fr`, preserving original line indentation and emitting `//line src/lib.fr:12:9` directives so compiler errors and panics point directly to the documented source file.
- Doctests apply only to library crates (binary items cannot be imported by a separate test crate). Modules, items, fields, and variants disabled by `#[cfg(...)]` (including `#[cfg(feature = "...")]`) are excluded from doctest collection under the active target and feature set.

## Compiler Layout

```text
compiler/crates/fero/src/
  doc_cmd.fr   CLI entry point, crate loading, output orchestration
compiler/crates/fero-base/src/
  doctext.fr   documentation comments, read from the source text
compiler/crates/fero-doc/src/
  model.fr     documented API model: modules, items, impls, URLs
  render.fr    HTML declaration rendering with linked types
  page.fr      HTML page templates, sidebar, search index, CSS/JS assets
  doctest.fr   doctest extraction, harness generation, and execution
  coverage.fr  --show-coverage and --show-missing reporting
```

Markdown is rendered by the [`markdown`](https://github.com/fero-crates/markdown) crate.
