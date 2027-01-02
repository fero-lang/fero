# Move Checking, Borrow Checking, and Drop Elaboration

Fero enforces Rust-style ownership and borrowing on MIR: values cannot be used after being moved, active borrows cannot conflict, references cannot outlive their referents, and destructors are elaborated explicitly in MIR. The design follows `rustc`'s MIR borrow checker with Non-Lexical Lifetimes (NLL).

## 1. Ownership MIR Representation

MIR carries the explicit ownership, lifetime, and destructor operations needed by static analysis and code generation (`compiler/crates/fero-frontend/src/mir/own.fr`, `compiler/crates/fero-frontend/src/mir/build.fr`):

- **`Operand::Move(place)` vs `Operand::Copy(place)`**: Moving a place whose type does not implement `Copy` emits `Operand::Move`; `Copy` types (determined via `Info::is_copy`) emit `Operand::Copy`.
- **`Term::Drop`** (a `DropTerm`: `place`, `target`, `unwind`): Drops a potentially initialized place at scope exit or before an overwriting assignment. Both `Term::Call` and `Term::Drop` carry an optional `unwind` cleanup block edge for panic unwinding.
- **`Stmt::StorageDead(local)`**: Marks the end of a local variable's or temporary's storage lifetime (at block or statement exit), allowing borrow checking to detect dangling references. `StorageLive` and `StorageDead` are read by the checks, the coroutine transformation, and the planning of landing pads only: every concrete function loses them once monomorphization is done (`build::finish_mono_inc`), so inlining, the MIR optimizations, and the code generator never see them.
- **Borrow kinds (`Rvalue::Ref`)**: Distinguishes shared borrows, mutable borrows (`BK_PLAIN`), two-phase mutable borrows (`BK_TWO_PHASE`, used for auto-ref `&mut self` method receivers such as `v.push(v.len())`), fake borrows of what a match tests (`BK_FAKE`, live through a guard), and shallow borrows of an indexed base while its index is evaluated (`BK_SHALLOW`, which only an overwrite of that place itself conflicts with).
- **Drop scopes and temporary lifetimes (Rust 2024 rules)**: Temporaries are dropped at the end of their enclosing statement, extended to the enclosing block for `let x = &temp()`, and dropped at branch exit for `if let` / `match` scrutinees. `Builder.drops` tracks scopes across functions, blocks, statements, `if` conditions/branches, `match` arms, and loop iterations so `break`, `continue`, `return`, and failed patterns unwind all exited scopes.
- **Source spans**: Every MIR statement and terminator records its source position (`Func.stmt_pos`, `Func.term_pos`) for multi-span diagnostics.

## 2. Regions and Variance

Because MIR types are region-erased during lowering, the borrow checker renumbers regions before running NLL (`compiler/crates/fero-frontend/src/mir/nll.fr`):

- **Region variables**: Region `0` is `'static`, followed by the function's (and its enclosing `impl`/`trait`'s) universal lifetime parameters, followed by fresh inference variables (`R_VAR`) for every region slot in local variable types (references, generic lifetime arguments, `dyn` trait object lifetimes).
- **Signatures and projections**: Function parameters and return values use the regional signature (`FnSig.rsig`) containing universal regions. Callee signatures are instantiated with fresh region variables at each call site. Field projections and `impl` headers use their regional types (`Field.rty`, `ImplInfo.rself_ty`).
- **Variance (`compiler/crates/fero-frontend/src/types/variance.fr`)**: Computes covariance, contravariance, and invariance for every generic parameter of every struct and enum via fixed-point iteration over regional field types (`&'a mut T` is invariant in `T`, `Cell<T>` is invariant, `PhantomData<T>` is covariant). The `std` containers that own what their `*mut T` points to (`Vec`, `Box`, `Rc`, `Arc`, ...) are covariant in `T`.
- **Implied bounds**: Well-formedness constraints from parameter types (e.g., `&'a T` implies `T: 'a`) are combined with explicit `Generics.outlives` bounds (`'a: 'b`, `T: 'a`) to form the known outlives relations between universal regions.

- **Binders (`for<'a>`)**: A bound that must hold for any lifetime (`F: Fn(&str) -> &str`, `T: for<'a> Tr<'a>`, a fn pointer type to coerce to) is proved with a *placeholder* in place of each bound lifetime; a use of one (a call through `F`, a `dyn Fn` or a fn pointer) gets a new variable for each. Variables made under a binder may hold its placeholders; one from outside that would hold a placeholder must outlive `'static` instead (or the bound that the types written there imply of it). A placeholder found to hold anything but itself and what is implied of it is a "higher-ranked lifetime error".
- **Types written in bodies**: a `let`'s, a cast's, a closure's parameters' and result, and the generic arguments of a path or method call are lowered a second time for the borrow checker if they name a lifetime or have a binder (`BodyInfo.written`, `Func.written`): what is named holds, what is left out is inferred.
- **Which lifetimes a `dyn` or fn type of a local binds**: as the local is declared (`declared_types`: written, a parameter's it is passed for, the result it is), else as a declared type the function uses, a closure it makes, or elision says (`shape`).
- **Projections**: `<T as Trait<..>>::Assoc<..>` is normalized with regions (`normalize_proj`): by a closure's requirements or a fn's signature for `Output`, by a bound's binding for a type parameter, `dyn` or `impl Trait`, else by the impl's value with the impl's parameters solved from its header and where-clauses (`impl_map`). `Trait<Assoc = X>` equates the two, both ways.

## 3. Move Checking (`compiler/crates/fero-frontend/src/mir/movecheck.fr`)

Move checking builds a tree of move paths for each local variable and its accessed field projections (`a`, `a.b`, `a.b.c`), including the value a `Box` owns (`*b`, the field `BOX_VALUE` of `b`) and the elements an array pattern names (`ARRAY_ELEM + i`), and runs a forward dataflow analysis tracking *maybe-uninitialized*, *moved-out*, and *maybe-initialized* states:

- **Use after move**: Rejects using or borrowing fully or partially moved values, emitting notes pointing to the move site (including previous loop iterations) and explaining that the type does not implement `Copy`.
- **Initialization and mutability**: Rejects reading uninitialized or maybe-uninitialized bindings, assigning twice to an immutable binding (while permitting deferred first initialization `let x; x = 1;`), partial assignment to an uninitialized or moved value (`drop(s); s.n = 1;`, `drop(b); *b = 1;`), and assigning to fields of an immutable binding.
- **Invalid move-outs**: Rejects moving out of shared/mutable references, raw pointers, or indexed places (`*r`, `v[i]`, `&self` fields), and rejects moving fields out of types that implement `Drop`.
- **Matches (`compiler/crates/fero-frontend/src/mir/pat.fr`)**: A pattern is tested whole before any of its variables is bound, so a value is not partly moved when a later part of the pattern fails to match (`match`, `if let`, `while let`, `let else`). In a guard, the bindings are shared views of what they will bind (`Builder.guard_alias`); the moves happen once it succeeds. An or-pattern with a guard tests and guards each alternative that matches in turn, each with its own bindings.

## 4. Non-Lexical Lifetimes and Borrow Checking

### Region Inference (`compiler/crates/fero-frontend/src/mir/nll.fr`)

1. **Regional MIR type checking**: Walks assignments, borrows, aggregate constructions, unsizing coercions (`Unsize`, `MakeDyn`), and calls to emit subtyping/outlives constraints according to variance. Reborrows (`&mut *r`) are constrained to be outlived by every reference traversed up to the first shared reference. A `T` made a `dyn Trait + 'o` (behind `&`, `Box`, `Rc`, ...) gets `T: 'o`. A callee's trait bounds are matched against the impl holding them, instantiated with the bound's regions (`impl<T> FromIterator<T> for Vec<T>` ties `collect`'s items to the vector's elements), and the impl's own where-clauses in turn (`prove`). An `impl Trait` result (and an `async fn`'s future) has a region its callee's argument regions outlive (Rust 2024 capture rules); with a bound of its own (`impl Trait + 'a`) it has that one only. One inside another type or `impl Trait` (`impl Iterator<Item = impl Trait>`) likewise. What an impl's method returns for the `impl Trait` of the trait's method must have the regions that names (`relate_opaque` in `types/coherence.fr`).
   `T: 'r` for a type parameter `T` is checked once regions are solved: `'r` may contain the end of a universal region only if `T` is declared (`T: 'a`, `T: 'static`, a `'static` supertrait such as `Any`) or implied (`&'a T`) to outlive it ("the parameter type T may not live long enough").
2. **Liveness constraints**: Backward liveness dataflow adds every CFG point where a local is live to every region appearing in that local's type.
3. **Propagation**: Region values (sets of CFG points and universal regions) are propagated to a fixed point over the constraint graph.
4. **Universal region verification**: If a universal region `'b` flows to a universal region `'a` not known to be outlived by `'b` (via `'static`, reflexivity, `Generics.outlives`, or implied bounds), Fero reports `"lifetime may not live long enough: 'b must outlive 'a"`, pointing to the last spanned constraint along the path from `'b` to `'a`.

5. **Trait impls**: An impl's header and associated types are checked against its trait the same way (`check_impl`): the supertraits and where-clauses with regions, a `'static` supertrait, and what the trait asks of an associated type (`type O: 'static`, `type I: Iterator<Item = Self::T>`). Generic code may then rely on them of `T::O`.

### Borrow Conflict Checking (`compiler/crates/fero-frontend/src/mir/borrowck.fr`)

- **Borrow validity**: A borrow starts at its `Rvalue::Ref` statement and remains active across CFG points contained in its inferred region. Once a borrow leaves its region, it never becomes active again; overwriting the borrowed local or reaching its `StorageDead` also invalidates it. Overwriting a reference local (`cur = &mut cur.next`) also ends the borrows made through it (its reborrows, as rustc's kills): the borrow it was made from still holds what it points to, its region kept alive by the reborrows' (`kill_overwritten` in `borrowck.fr`).
- **Conflict detection**: Every access (read, write, move, shared/mutable borrow, `StorageDead`, `drop`) is checked against all active borrows on overlapping places (same local with overlapping field/variant projections; distinct fields and enum variants do not conflict, nor do the elements and the `rest @ ..` that slice patterns name when they cannot be the same: `[a, b, ..]`, `[first, .., last]`, `[head, tail @ ..]`). Whole-local overwrites and `StorageDead` are shallow and do not conflict with borrows through dereferences.
- **Match guards**: A guard may not assign to, or mutably borrow, what the match tests: what is matched is borrowed (`BK_FAKE`) while a guard runs.
- **Two-phase borrows**: A `BK_TWO_PHASE` borrow acts as a reservation until the resulting reference is actually used, at which point it activates as a mutable borrow. A conflict at the reservation is reported as the mutable borrow it is.
- **Diagnostics**: Reports `rustc`-style borrow conflict messages—mutable vs. immutable overlap, multiple mutable borrows, use/move/assign while borrowed, value does not live long enough, and returning a reference to a local—with secondary notes pointing to both the borrow creation and the later use keeping it alive.
- **Drop check (`dropck`)**: Any `Term::Drop` that may execute on an initialized value (according to move-check dataflow) is treated as a use of the regions in the dropped type's signature, ensuring borrowed data remains valid through destruction.

## 5. Closure Capture and Checking (`compiler/crates/fero-frontend/src/mir/ownclosure.fr`)

- **Disjoint field capture (Rust 2021)**: Closures capture only the specific projection paths accessed in their bodies (`CapPath`: struct and tuple fields and references, `self.items` of a `&mut self`; a `Box`'s value captures the box). `let (x, _) = t` captures `t.0` only, `let _ = t` nothing (`pat_leaves`); a `match` or `if let` captures all it is matched against:
  - Read-only paths are captured by shared reference (`&`), those only used in format arguments (`println!("{}", s.name)`) too.
  - Mutated paths are captured by mutable reference (`&mut`).
  - Consumed non-`Copy` paths (and patterns consumed inside `FnOnce` closures) are captured by value.
  - A borrowed path through a shared reference ends at that reference's referent, so that the closure may live as long as the reference does.
  - `move` closures capture all referenced paths by value: up to the first reference, which is taken itself.
  - Overlapping parent/child paths merge into the parent path with the stronger capture mode; nested closures propagate their capture requirements outward.
- **Environment representation**: Captures are packed into an environment tuple (`Aggregate`). The closure body takes `&Env` (`Fn`), `&mut Env` (`FnMut`), or `Env` (`FnOnce`), rewriting captured places (`Builder.cap_paths`, `capture_place`) to environment fields.
- **Checking**: Calling a closure counts as a read (`Fn`), mutable borrow (`FnMut`), or move (`FnOnce`). Region inference treats the closure value as its environment tuple so captured borrows remain live while the closure is live, and each closure body undergoes move and borrow checking independently.
- **Closure region requirements**: A closure's body is inferred before its enclosing function (`own.fr` runs closures in waves, each once the closures it mentions have theirs). In the body every region of its environment, arguments and result is universal, so a borrow of one of its own locals or arguments that reaches a captured place or the result is seen to escape. What the solved body asks of those regions is its `ClosureReq` (`nll.fr`): which must outlive which, or the owner's named lifetimes, and which `T: 'r` must hold. A closure's type in the enclosing function carries its environment's regions; what is asked among those is applied where the closure is made, the rest at each use of its signature, instantiated anew: a direct call, an `F: Fn(Args) -> B` bound, a `dyn Fn` or fn pointer made of it, an `AsyncFn` bound, a projection it decides (`<Map<I, F> as Iterator>::Item`). A borrow of `&self`/`&mut self` (the closure's captures) may not reach the result of a `Fn` or `FnMut` closure. Where a signature is not known, every region of the arguments and of the environment flows into the result's, each by its variance (`flow_out`).

## 6. Drop Elaboration (`movecheck::elaborate`)

After borrow checking succeeds, drop elaboration uses move-check dataflow to refine every `Term::Drop`:

- **Definitely moved**: The `Drop` terminator is removed.
- **Definitely initialized**: The `Drop` terminator is kept as-is.
- **Partially moved**: Replaced with drops of what is left: the remaining fields of a struct or tuple; the rest of a `Box`'s value, then its memory (`BOX_MEMORY`); the elements of an array that were not moved (last to first, as Rust); and for an enum, all of it by its flag if nothing was moved, else each remaining field of the variant moved from by a flag of its own, set when another field of that variant is moved.
- **Overwriting (`x = value`)**: A drop followed by the assignment of the new value becomes one call, `std::rt::lang::overwrite`, which stores the value even if the old one's drop panics. Monomorphization turns it back into the drop and the assignment where the type's drop cannot unwind (`Info::drop_may_unwind`).
- **Conditionally initialized or moved**: Introduces a boolean drop flag local (initialized to `true` for parameters, `false` at entry, set to `true` on assignment/call return and `false` on move or `StorageDead`) and branches on it before running the drop.

During code generation, remaining `Term::Drop` terminators lower to calls to each type's drop glue (invoking `Drop::drop` followed by recursively dropping fields), and unwind edges lower to cleanup landing pads.

## 7. Diagnostics

`diag::Error` carries a list of `notes: Vec<(Pos, String)>` rendered as indented `note:` lines beneath the primary error on the CLI and emitted as `relatedInformation` in the LSP. UI tests match primary messages with `//~ ERROR` and secondary notes with `//~ NOTE`.

## 8. Non-Goals and Current Limitations

- **No Polonius**: Fero implements standard NLL; programs rejected by NLL that require Polonius are likewise rejected.
- **`#[may_dangle]`**: Reserved for internal `std` containers and not exposed to user code.
- **Known gaps**: Lifetimes written in the type before a `::` or of a struct expression (`Vec::<&'static str>::from(..)`, `S::<'static>(..)`), and the elided ones of a closure's parameters (`|x: &str|` is higher-ranked in Rust), are not enforced: what is made of the values is checked at each use, not what was written. An implementing method's signature is compared with its trait's only for the lifetimes `types/coherence.fr` relates.
