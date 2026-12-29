# Monomorphization and Function Traits

Fero uses full monomorphization for generics together with per-closure anonymous types and the `Fn*` traits (following Rust's model). Every concrete instantiation of a generic function receives its own specialized MIR and machine code, and every closure expression has its own distinct type, allowing higher-order generic functions to specialize per closure and inline closure calls directly.

## Why Both Are Needed

Full monomorphization and `Fn*` traits reinforce each other:

- **Monomorphization alone is not enough**: if closures all share a single erased function-pointer type `fn(A) -> B`, a higher-order generic function such as `slice::sort_by` only produces a single instantiation and still dispatches every comparison indirectly.
- **Per-closure types alone are not enough**: without specializing generic functions per concrete type argument, trait calls such as `FnMut::call_mut`, `PartialEq::eq`, or `Ord::cmp` inside generic bodies cannot resolve to concrete implementations or be inlined.

Doing both together turns generic trait calls and closure calls into direct calls before MIR optimization runs, enabling inlining, SROA, copy propagation, and bounds-check elimination across abstraction boundaries.

## MIR-Level Monomorphization

Monomorphization runs in [`compiler/crates/fero-frontend/src/mir/mono.fr`](../compiler/crates/fero-frontend/src/mir/mono.fr) after MIR construction and before MIR optimization passes (`inlining`, `builtin` lowering, `copyprop`, `refprop`, `sroa`, etc.):

1. **Reachability walk**: starting from program roots (`main`, test harnesses, library roots, and runtime entry points), the pass discovers every reachable concrete instantiation `(Def, type_args, Self)`.
2. **Concrete instantiation**: each generic instantiation produces a concrete `Func` with:
   - type substitution, normalization (`normalize`), and opaque-type revelation (`reveal_all`) via the copier shared with inlining;
   - trait method calls on concrete types resolved directly to their corresponding `impl` methods;
   - nested closures instantiated alongside their enclosing generic function;
   - builtin impl shims, constructor thunks, intrinsic fallbacks, and vtable methods generated up front so they also pass through MIR optimizations.
3. **Non-generic functions**: kept in place without copying.
4. **Template retention**: generic `Func` bodies remain untouched as templates for downstream instantiation and never proceed to code generation directly.
5. **Recursion limit**: polymorphic recursion (for example, `f::<T>` calling `f::<(T, T)>`) is caught when instantiation depth exceeds `MAX_DEPTH` (`128`), reporting a compile error along the instantiation chain.

Because every concrete instance maps one-to-one to generated code, the backend emits direct calls, direct vtable references, and direct type metadata with no dictionary parameters or shape grouping.

### Separate Compilation

- Generic function bodies exported in `.feroh` metadata (`compiler/crates/fero-frontend/src/feroh.fr`) are stored as pre-optimization MIR templates so downstream crates can instantiate them cleanly.
- Instances using only types from the defining crate (such as `Vec<u8>` in `std`) are compiled into that crate's object file. Instances parameterized by downstream types are instantiated in the downstream crate.
- Duplicate instantiations produced across separate compilation units share canonical instance symbol names and are deduplicated during object merging (`codegen/src/merge.fr`).

## Function Traits and Closures

### Language Model

`std::ops` (`lib/std/src/ops.fr`) defines the standard function trait hierarchy:

```fero
pub trait FnOnce<Args> {
    type Output;
    fn call_once(self, args: Args) -> Self::Output
    where
        Self: Sized;
}

pub trait FnMut<Args>: FnOnce<Args> {
    fn call_mut(&mut self, args: Args) -> Self::Output;
}

pub trait Fn<Args>: FnMut<Args> {
    fn call(&self, args: Args) -> Self::Output;
}
```

Parenthesized trait bounds such as `F: Fn(&T) -> bool` are syntax sugar for `F: Fn<(&T,), Output = bool>` (with `Output = ()` when omitted).

- **Anonymous closure types**: each closure expression produces its own unique, unnameable type parameterized by the enclosing function's generics. Its layout is a struct/tuple holding its captured variables.
- **Trait inference from captures**:
  - a closure that moves out of a captured variable implements `FnOnce`;
  - a closure that mutates captured variables (without moving out) implements `FnMut` and `FnOnce`;
  - a closure that only reads captured variables implements `Fn`, `FnMut`, and `FnOnce`.
- **Function items and `fn` pointers**:
  - `fn(A) -> B` is a plain function pointer—a single code address (8 bytes on 64-bit targets) with no environment pointer.
  - `fn(A) -> B` implements `Fn(A) -> B`, `FnMut(A) -> B`, and `FnOnce(A) -> B`.
  - Function items and non-capturing closures coerce to `fn(A) -> B` (with a reification thunk when adapting a closure body's signature). Capturing closures cannot coerce to `fn(A) -> B`; use a generic bound `F: Fn(...)` or type erasure via `&dyn Fn(...)` / `Box<dyn Fn(...)>`.
- **Type erasure and `impl Trait`**:
  - Heterogeneous collections or runtime-selected callbacks use `&dyn Fn(A) -> B`, `&mut dyn FnMut(A) -> B`, or `Box<dyn FnOnce(A) -> B>` via standard vtable dispatch.
  - `Box<F>`, `&F` and `&mut F` implement the `Fn*` traits `F` does, unsized `F` included, so a `Box<dyn FnOnce(A) -> B>` or `&mut dyn FnMut(A)` can be passed as an `impl FnOnce`/`FnMut`. A `Box<dyn FnOnce>` is called by its vtable's `FnOnce::call_moved` (hidden), which takes the value through a pointer; the box then frees its memory without dropping it.
  - Returning unboxed closures uses `impl Fn(A) -> B`, `impl FnMut(A) -> B`, or `impl FnOnce(A) -> B`.
- **Call dispatch for `f(x)`**:
  - known closure or function item → direct call;
  - `fn(A) -> B` function pointer → indirect call through the code pointer;
  - `dyn Fn*` trait object → vtable call;
  - generic `F: Fn*` parameter → call to `Fn::call` / `FnMut::call_mut` / `FnOnce::call_once`, which monomorphization turns into a direct call.

### Type Checking

- **Closure signature deduction**: closure parameter types are inferred from the expected type. When the expected type is a generic type parameter constrained by `F: Fn*(A) -> B`, the type checker extracts the parameter and return types from the pending trait obligation for `F`. If the parameter types still cannot be determined from context, the compiler reports an error asking for explicit type annotations.
- **Builtin trait solving**: the compiler synthesizes `Fn` / `FnMut` / `FnOnce` implementations for closure types and function pointers through the same builtin-impl path used for derived traits.
- **Diagnostics**: anonymous closure types render in error messages as `{closure@file:line}`.

### MIR and Backend Representation

- A closure expression constructs a value of its anonymous environment struct/tuple directly.
- Calling a closure passes its environment as the first argument (`&env` for `Fn`, `&mut env` for `FnMut`, or `env` by value for `FnOnce`).
- Coercing a closure to `&dyn Fn` or `Box<dyn Fn>` pairs a pointer to the closure value with the vtable generated for that closure type.
- Coercing a non-capturing closure to `fn(A) -> B` yields the address of a thin reification thunk (`Program::reify_thunk`) matching the plain function-pointer ABI.
- After monomorphization, higher-order calls such as `Iterator::map`, `slice::sort_by`, `Option::map`, and `Result::and_then` become direct calls to the concrete closure body, allowing the MIR inliner to fold small closures (such as integer comparisons) into single machine instructions.
