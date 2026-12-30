# Compile-Time Static Initialization

Fero evaluates `static` and `const` initializers at compile time by interpreting their MIR, emitting the resulting bytes and relocations directly into the object file's data sections rather than generating startup initializer code.

## Motivation

Without compile-time evaluation, every non-trivial constant or static table (such as `unicode::CATEGORIES`, `unicode::TO_LOWER`, `rt::pow10::POW10_TAB`, or HTTP/2 HPACK `&str` tables) would require a startup initialization function executed before `main`, inflating code size and startup work. Evaluating initializers into raw data plus `ABS64` relocations eliminates those initializer functions and any helper code reachable only from them.

## Architecture

### MIR Interpreter (`compiler/crates/fero-backend/src/staticdata.fr`)

After `codegen::finish_plan` topologically orders the compilation unit's statics by dependency, `staticdata` interprets each static's post-optimization MIR initializer instance (`Inst`):

- **Memory model**: every local and static is backed by a raw byte buffer alongside a table of symbolic pointers (`DataReloc`: `R_STATIC`, `R_STR`, `R_FN`, `R_VTABLE`, `R_OBJ`). Reads and writes use the exact same `layout::Computer` (`compiler/crates/fero-frontend/src/layout.fr`) as the backend—field offsets, enum discriminants, and niche/null-pointer optimizations match generated machine code byte for byte.
- **Supported operations**:
  - integer, IEEE floating-point, boolean, and `char` arithmetic and casts;
  - 128-bit constants;
  - struct, tuple, array, repeat (`[x; N]`), and enum construction and projection;
  - control flow (branches and loops, including loops inside `const fn`);
  - calls to functions with available MIR bodies (same crate or exported templates), resolving call targets and vtables through the instance's site tables (`site_target`, `site_vtable`);
  - pure intrinsics (`size_of`, `wrapping_*`, `mul_hi`, slice/string pointer and length extraction, `ptr_offset`);
  - reading constants and immutable, non-atomic statics that have already been evaluated.
- **Fallback to runtime initialization**: if evaluation encounters an operation it cannot fold purely—or whose runtime behavior must be preserved—it aborts evaluation for that static and leaves its startup initializer function intact. Fallback cases include:
  - arbitrary raw allocations, C FFI calls, closures, virtual dispatch, or side-effecting intrinsics;
  - reading `static mut` or statics containing atomic/interior-mutable state;
  - pointer-to-integer arithmetic or interior-pointer relocations with non-zero offsets (e.g., `&TABLE[3]`);
  - runtime traps (integer overflow, division by zero, out-of-bounds indexing, over-wide shifts, NaN/out-of-range float-to-int casts, `#[track_caller]` panics), ensuring they still panic at runtime (in a free `const` or `static` most of them are compile errors already: the type checker's evaluator runs the initializer first, see [language.md](spec/language.md));
  - 128-bit arithmetic operations;
  - exceeding the interpreter step limit (1,000,000 steps).

### Companion Static Objects

When an initializer allocates a typed backing buffer or inner object (for example, a slice/array buffer or boxed state inside a static initializer), the interpreter can materialize it as a static allocation whose type and element count are tracked:

- During evaluation of the owning static, the allocation is readable and writable.
- Once evaluation succeeds, every allocation reachable from the static's final value is assigned a deterministic companion symbol `<static_sym>.a<k>` in first-reach order and emitted right after the static in `DATA` with its own bytes and `ABS64` relocations.
- Temporary allocations not reachable from the final value are discarded.
- Other statics may copy pointers to these companion objects, but cannot read through them during compile-time evaluation because they may be mutated at runtime.

### Data Sections and Read-Only Placement (`compiler/crates/fero-backend/src/backend/objdata.fr`)

For each evaluated static (`StaticData`), `objdata::gen_data` writes the evaluated bytes directly into the object file and attaches `ABS64` relocations for pointer words (pointing to other statics, string literals, function code/C entries, vtables, or companion `.a<k>` objects):

- **Read-only (`DATA_CONST`)**: a constant or non-`mut` static with no companion allocations and no atomic or `UnsafeCell` in its layout (`StaticData::read_only`) is placed in `DATA_CONST`.
- **Writable (`DATA`)**: `static mut` items, statics with atomics or an `UnsafeCell`, statics referencing companion `.a<k>` objects, and statics falling back to runtime initialization go into `DATA`.
- **Startup omission**: `compiler/crates/fero-backend/src/backend/rtgen.fr` and per-crate init routines omit calls to initializers that were folded into static data. Because data sections are populated before any code runs, runtime-initialized statics can safely read compile-time-initialized statics in any order.
- **Separate compilation & WebAssembly**:
  - `codegen::order_statics` only defines statics belonging to the current compilation unit; statics from external crates are recorded as dependencies only (`ext_statics`), preventing duplicate zero-initialized definitions when `codegen/src/merge.fr` merges object files.
  - Identical constants emitted across separate units share the same section and bytes and deduplicate cleanly during merging.
  - WebAssembly (`wasm32`) emits the same static data bytes and `ABS64` data relocations.

## Associated Constants

Associated constants (`Self::N`, `<T as Tr>::N`) follow the same static-data pipeline as free constants and statics:

- Each concrete monomorphized instance of an associated constant is represented by a `codegen::Static` keyed by its canonical instance key (`Plan::statics` / `static_by_key`), covering inherent constants, trait impl constants, trait defaults, and generic associated constants.
- MIR represents reads of associated constants as `C_STATIC` with a `fn_ref` (`assoc_place`), so taking `&Self::N` yields a consistent address.
- Monomorphization and codegen resolve associated constants to their concrete instance symbols (`Ev::AssocStatic`), and `staticdata` folds them into `DATA_CONST` (or `DATA`) just like regular constants.
- Non-generic integer associated constants whose value is known to `types::consteval` fold directly to integer immediates (`known_assoc_int`).

## Cross-Crate Small Function Templates

In [`compiler/crates/fero-frontend/src/feroh.fr`](../compiler/crates/fero-frontend/src/feroh.fr), `feroh::keep_items` exports AST bodies not only for generic functions, `const fn`, and `#[inline]` functions, but also for small non-generic functions (up to 80 AST nodes across expressions, statements, and patterns, excluding `#[inline(never)]`).

- Downstream crates do **not** eagerly build MIR or inline these non-`#[inline]` bodies during normal compilation, avoiding compile-time overhead and code-size bloat.
- Instead, the compile-time evaluator builds MIR lazily via `Program::eval_template` only when a static initializer calls one of these exported functions (such as `Mutex::new()` or `String::from(...)` from another crate).
- Evaluation runs inside a temporary instance (`Interp::eval_inst`) not registered in `Plan`, resolving calls on demand and falling back cleanly to runtime initialization if an unsupported construct (such as vtable construction or dynamic dispatch) is encountered.

## Diagnostics

Two compiler debug flags (`compiler/crates/fero-base/src/dflags.fr`) inspect and control compile-time static evaluation:

- `-d nostaticdata`: disables compile-time evaluation and initializes all statics with startup code (useful for differential testing and bisecting).
- `-d staticdata=<substr>`: logs whether each matching static was folded to `DATA`/`DATA_CONST` or fell back to runtime code, along with the exact step and reason for fallback.
