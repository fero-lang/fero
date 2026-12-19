# Move Checking, Borrow Checking, and Drop Elaboration

Fero enforces Rust-style ownership and borrowing on MIR: values cannot be used after being moved, active borrows cannot conflict, references cannot outlive their referents, and destructors are elaborated explicitly in MIR. The design follows `rustc`'s MIR borrow checker with Non-Lexical Lifetimes (NLL).

## 1. Ownership MIR Representation

MIR carries the explicit ownership, lifetime, and destructor operations needed by static analysis and code generation (`compiler/src/mir/own.fr`, `compiler/src/mir/build.fr`):

- **`Operand::Move(place)` vs `Operand::Copy(place)`**: Moving a place whose type does not implement `Copy` emits `Operand::Move`; `Copy` types (determined via `Info::is_copy`) emit `Operand::Copy`.
- **`Term::Drop { place, target, unwind }`**: Drops a potentially initialized place at scope exit or before an overwriting assignment. Both `Term::Call` and `Term::Drop` carry an optional `unwind` cleanup block edge for panic unwinding.
- **`Stmt::StorageDead(local)`**: Marks the end of a local variable's or temporary's storage lifetime (at block or statement exit), allowing borrow checking to detect dangling references.
- **Borrow kinds (`Rvalue::Ref`)**: Distinguishes shared borrows, mutable borrows (`BK_PLAIN`), two-phase mutable borrows (`BK_TWO_PHASE`, used for auto-ref `&mut self` method receivers such as `v.push(v.len())`), and fake/shallow borrows (`BK_FAKE`, for match guards).
- **Drop scopes and temporary lifetimes (Rust 2024 rules)**: Temporaries are dropped at the end of their enclosing statement, extended to the enclosing block for `let x = &temp()`, and dropped at branch exit for `if let` / `match` scrutinees. `Builder.drops` tracks scopes across functions, blocks, statements, `if` conditions/branches, `match` arms, and loop iterations so `break`, `continue`, `return`, and failed patterns unwind all exited scopes.
- **Source spans**: Every MIR statement and terminator records its source position (`Func.stmt_pos`, `Func.term_pos`) for multi-span diagnostics.

## 2. Regions and Variance

Because MIR types are region-erased during lowering, the borrow checker renumbers regions before running NLL (`compiler/src/mir/nll.fr`):

- **Region variables**: Region `0` is `'static`, followed by the function's (and its enclosing `impl`/`trait`'s) universal lifetime parameters, followed by fresh inference variables (`R_VAR`) for every region slot in local variable types (references, generic lifetime arguments, `dyn` trait object lifetimes).
- **Signatures and projections**: Function parameters and return values use the regional signature (`FnSig.rsig`) containing universal regions. Callee signatures are instantiated with fresh region variables at each call site. Field projections and `impl` headers use their regional types (`Field.rty`, `ImplInfo.rself_ty`).
- **Variance (`compiler/src/types/variance.fr`)**: Computes covariance, contravariance, and invariance for every generic parameter of every struct and enum via fixed-point iteration over regional field types (`&'a mut T` is invariant in `T`, `Cell<T>` is invariant, `PhantomData<T>` is covariant).
- **Implied bounds**: Well-formedness constraints from parameter types (e.g., `&'a T` implies `T: 'a`) are combined with explicit `Generics.outlives` bounds (`'a: 'b`, `T: 'a`) to form the known outlives relations between universal regions.

## 3. Move Checking (`compiler/src/mir/movecheck.fr`)

Move checking builds a tree of move paths for each local variable and its accessed field projections (`a`, `a.b`, `a.b.c`) and runs a forward dataflow analysis tracking *maybe-uninitialized*, *moved-out*, and *maybe-initialized* states:

- **Use after move**: Rejects using or borrowing fully or partially moved values, emitting notes pointing to the move site (including previous loop iterations) and explaining that the type does not implement `Copy`.
- **Initialization and mutability**: Rejects reading uninitialized or maybe-uninitialized bindings, assigning twice to an immutable binding (while permitting deferred first initialization `let x; x = 1;`), partial assignment to an uninitialized binding, and assigning to fields of an immutable binding.
- **Invalid move-outs**: Rejects moving out of shared/mutable references, raw pointers, or indexed places (`*r`, `v[i]`, `&self` fields), and rejects moving fields out of types that implement `Drop`.
- **Match guards**: During match guard evaluation, pattern bindings alias the scrutinee place (`Builder.guard_alias`) rather than moving out prematurely; actual moves occur only after the guard succeeds.

## 4. Non-Lexical Lifetimes and Borrow Checking

### Region Inference (`compiler/src/mir/nll.fr`)

1. **Regional MIR type checking**: Walks assignments, borrows, aggregate constructions, unsizing coercions (`Unsize`, `MakeDyn`), and calls to emit subtyping/outlives constraints according to variance. Reborrows (`&mut *r`) are constrained to be outlived by every reference traversed up to the first shared reference. A `T` made a `dyn Trait + 'o` (behind `&`, `Box`, `Rc`, ...) gets `T: 'o`. A callee's trait bounds are matched against the impl holding them, instantiated with the bound's regions (`impl<T> FromIterator<T> for Vec<T>` ties `collect`'s items to the vector's elements). An `impl Trait` result (and an `async fn`'s future) has a region its callee's argument regions outlive (Rust 2024 capture rules).
   `T: 'r` for a type parameter `T` is checked once regions are solved: `'r` may contain the end of a universal region only if `T` is declared (`T: 'a`, `T: 'static`, a `'static` supertrait such as `Any`) or implied (`&'a T`) to outlive it ("the parameter type T may not live long enough").
2. **Liveness constraints**: Backward liveness dataflow adds every CFG point where a local is live to every region appearing in that local's type.
3. **Propagation**: Region values (sets of CFG points and universal regions) are propagated to a fixed point over the constraint graph.
4. **Universal region verification**: If a universal region `'b` flows to a universal region `'a` not known to be outlived by `'b` (via `'static`, reflexivity, `Generics.outlives`, or implied bounds), Fero reports `"lifetime may not live long enough: 'b must outlive 'a"`, pointing to the last spanned constraint along the path from `'b` to `'a`.

### Borrow Conflict Checking (`compiler/src/mir/borrowck.fr`)

- **Borrow validity**: A borrow starts at its `Rvalue::Ref` statement and remains active across CFG points contained in its inferred region. Once a borrow leaves its region, it never becomes active again; overwriting the borrowed local or reaching its `StorageDead` also invalidates it. Overwriting a reference local (`cur = &mut cur.next`) also ends the borrows made through it (its reborrows, as rustc's kills): the borrow it was made from still holds what it points to, its region kept alive by the reborrows' (`kill_overwritten` in `borrowck.fr`).
- **Conflict detection**: Every access (read, write, move, shared/mutable borrow, `StorageDead`, `drop`) is checked against all active borrows on overlapping places (same local with overlapping field/variant projections; distinct fields and enum variants do not conflict). Whole-local overwrites and `StorageDead` are shallow and do not conflict with borrows through dereferences.
- **Two-phase borrows**: A `BK_TWO_PHASE` borrow acts as a reservation until the resulting reference is actually used, at which point it activates as a mutable borrow. A conflict at the reservation is reported as the mutable borrow it is.
- **Diagnostics**: Reports `rustc`-style borrow conflict messages—mutable vs. immutable overlap, multiple mutable borrows, use/move/assign while borrowed, value does not live long enough, and returning a reference to a local—with secondary notes pointing to both the borrow creation and the later use keeping it alive.
- **Drop check (`dropck`)**: Any `Term::Drop` that may execute on an initialized value (according to move-check dataflow) is treated as a use of the regions in the dropped type's signature, ensuring borrowed data remains valid through destruction.

## 5. Closure Capture and Checking (`compiler/src/mir/ownclosure.fr`)

- **Disjoint field capture (Rust 2021)**: Closures capture only the specific projection paths accessed in their bodies (through struct and tuple fields, stopping at dereferences):
  - Read-only paths are captured by shared reference (`&`).
  - Mutated paths are captured by mutable reference (`&mut`).
  - Consumed non-`Copy` paths (and patterns consumed inside `FnOnce` closures) are captured by value.
  - `move` closures capture all referenced paths by value.
  - Overlapping parent/child paths merge into the parent path with the stronger capture mode; nested closures propagate their capture requirements outward.
- **Environment representation**: Captures are packed into an environment tuple (`Aggregate`). The closure body takes `&Env` (`Fn`), `&mut Env` (`FnMut`), or `Env` (`FnOnce`), rewriting captured places (`Builder.cap_paths`, `capture_place`) to environment fields.
- **Checking**: Calling a closure counts as a read (`Fn`), mutable borrow (`FnMut`), or move (`FnOnce`). Region inference treats the closure value as its environment tuple so captured borrows remain live while the closure is live, and each closure body undergoes move and borrow checking independently.
- **Closure region requirements**: A closure's body is inferred before its enclosing function (`own.fr` runs closures in waves, each once the closures its locals' types mention have theirs). Reachability over its constraint graph gives a `ClosureReq` (`nll.fr`): which regions of its environment, arguments and result must outlive which. The enclosing function applies them wherever the closure's result appears: a direct call `f(x)` (`value_call`), an `F: Fn(Args) -> B` bound of a callee (`closure_bound`), and a projection the closure decides such as `<Map<I, F> as Iterator>::Item` (`closure_out`, `closure_out_exact`), mapped through the types that hold it (`closure_map`: `Option<Self::Item>`). A projection whose impl gives its value from the impl's own parameters is normalized one step exactly (`closure_out_step`: `<Select<A, B> as Future>::Output` is `Either<(A::Output, B), (B::Output, A)>` with `A`'s and `B`'s own regions). Where no requirement is known (a fn pointer, a `dyn Fn`, a generic `F: Fn`), every region of the arguments (and of a closure's environment) flows into the result's, each by its variance (`flow_out`: both ways where the result holds it invariantly, as in `&mut Vec<&'b T>`). A `dyn Fn`'s or fn pointer's own region does not: its signature says what it returns.

## 6. Drop Elaboration (`movecheck::elaborate`)

After borrow checking succeeds, drop elaboration uses move-check dataflow to refine every `Term::Drop`:

- **Definitely moved**: The `Drop` terminator is removed.
- **Definitely initialized**: The `Drop` terminator is kept as-is.
- **Partially moved**: Replaced with field-by-field drops for the remaining live fields of structs and tuples (or guarded drops for enums).
- **Conditionally initialized or moved**: Introduces a boolean drop flag local (initialized to `true` for parameters, `false` at entry, set to `true` on assignment/call return and `false` on move or `StorageDead`) and branches on it before running the drop.

During code generation, remaining `Term::Drop` terminators lower to calls to each type's drop glue (invoking `Drop::drop` followed by recursively dropping fields), and unwind edges lower to cleanup landing pads.

## 7. Diagnostics

`diag::Error` carries a list of `notes: Vec<(Pos, String)>` rendered as indented `note:` lines beneath the primary error on the CLI and emitted as `relatedInformation` in the LSP. UI tests match primary messages with `//~ ERROR` and secondary notes with `//~ NOTE`.

## 8. Non-Goals and Current Limitations

- **No Polonius**: Fero implements standard NLL; programs rejected by NLL that require Polonius are likewise rejected.
- **`#[may_dangle]`**: Reserved for internal `std` containers and not exposed to user code.
- **Known gaps**: Shallow fake borrows (`BK_FAKE`) inside match guards and explicit user-written lifetime annotations inside function bodies are not yet enforced.
