# Code Generation and Unwinding

Fero compiles programs directly to native machine code with deterministic ownership semantics: values live on the OS thread stack or in memory managed by the global allocator, destructors run deterministically when values go out of scope or are overwritten, and panics unwind the stack frame by frame to run cleanup destructors.

## Runtime Model

The backend (`compiler/crates/fero-backend/src/backend/`) emits lean native code directly against the operating system's thread model:

- **Direct native execution**:
  - all callee-saved registers (`x19–x28` on arm64, `rbx`, `r12`, and `r14` on amd64) are available to the SSA register allocator;
  - no runtime stack-limit checks or stack-growth stubs in function prologues: OS threads use fixed stacks guarded by OS guard pages, and a frame of 2 KiB or more (as the area a C call or callback copies its arguments to) reads one word of each page it takes, top down, so that no frame steps over the guard page (on Windows this also commits the pages);
  - a stack overflow is reported as Rust's (`thread 'main' (id) has overflowed its stack`, then `SIGABRT`) by a `SIGSEGV`/`SIGBUS` handler on an alternate stack per thread (`lib/std/src/rt/overflow.fr`; macOS and Linux: Windows ends the program with `STATUS_STACK_OVERFLOW`, Android with its default action);
  - no loop preemption polls or implicit runtime bookkeeping in generated code;
  - locals live directly in stack frames, with lifetimes verified statically by the borrow checker (`compiler/crates/fero-frontend/src/mir/borrowck.fr`, `compiler/crates/fero-frontend/src/mir/nll.fr`).
- **Direct C interoperability**: `extern "C"` calls and callbacks execute directly on the OS thread stack with no stack switching or scheduler state transitions.
- **Compact metadata**: the function table (`_fero_ftab`) stores frame sizes, unwind landing-pad mappings, and (unless stripped with `-s`) symbol/line/inline metadata for stack traces.

## Value Representation and ABI

- **Function pointers (`fn(A) -> B`)**: represented as a single 8-byte code address on 64-bit targets with no environment pointer. Non-capturing closures coerce to function pointers through a compiler-generated reification thunk (`Program::reify_thunk`).
- **Closures**: a closure value is its environment struct/tuple containing captured bindings. Direct calls to a known closure pass the environment as the first argument (`&env` for `Fn`, `&mut env` for `FnMut`, or `env` by value for `FnOnce`). Monomorphization turns generic closure calls into direct calls.
- **`dyn Trait` vtables**: laid out as `[drop_in_place, size, align, method_0, method_1, ..., supertrait_0, ...]`. Each method entry is a plain code address receiving the data pointer as its first argument. `Box<dyn Trait>` uses the first three slots to drop and deallocate the pointee, and `size_of_val`/`align_of_val` read `size`/`align` directly from the vtable (or compute them from slice length for `[T]`/`str`). The slots after the methods point to the vtables of the supertraits that have methods (`mono::dyn_supers`), which making a `dyn B` into a `dyn A` reads; only those some reachable code reads are filled in and keep the vtable they point to.
- **Calling convention**: Fero functions use the internal register/stack convention documented in [`docs/ssa.md`](ssa.md) and [`compiler/crates/fero-backend/src/backend/abi.fr`](../compiler/crates/fero-backend/src/backend/abi.fr); `extern "C"` functions follow the platform C ABI.

## Allocation and Drop Glue

### Global Allocator

`lib/std/src/alloc.fr` defines `GlobalAlloc`, `Layout`, and the default `System` allocator:

- Unix targets use `malloc`/`calloc`/`realloc`/`free` (and `posix_memalign` for over-aligned layouts).
- Windows uses the aligned heap allocation routines (`_aligned_malloc` / `_aligned_realloc` / `_aligned_free`).
- User programs can override the global allocator with `#[global_allocator]`. Because `std` is compiled separately, `intrinsics::global_*` lowers to calls to link-time entry symbols (`__fero_global_alloc`, `__fero_global_dealloc`, `__fero_global_realloc`), which the program's entry code binds to either the user's `#[global_allocator]` static or `std::alloc::System`.

`lib/std/src/boxed.fr` provides `Box<T>` backed by the global allocator, including unsized coercions from `Box<T>` to `Box<dyn Trait>`.

### Move Analysis and Drop Elaboration

During MIR lowering (`compiler/crates/fero-frontend/src/mir/own.fr`, `compiler/crates/fero-frontend/src/mir/movecheck.fr`, `compiler/crates/fero-frontend/src/mir/repeat.fr`):

- Move checking tracks initialized, moved, and partially moved locals and fields, inserting dynamic drop flags where initialization depends on control flow.
- Mutable references passed to reference parameters reborrow instead of moving; pattern matching (`let pat = place`) binds in place so unbound subfields remain owned by the original place and drop normally.
- Fixed-size array repeats `[x; N]` are checked as `AGG_REPEAT` and lowered after move checking.
- `ptr::read`, `ptr::write`, and `mem::forget` intrinsics lower during monomorphization to direct MIR reads, non-dropping writes, and no-ops.

### Drop Glue (`compiler/crates/fero-frontend/src/mir/shims.fr`)

For every concrete type `T` that needs drop, `Program::drop_glue(T)` synthesizes `drop_in_place::<T>(p: *mut T)`:

1. If `T` implements `Drop`, call `Drop::drop(&mut *p)`.
2. Drop subvalues in order: struct fields in declaration order, the active variant's fields for enums, elements of arrays and slices, tuple elements, and captured fields of closure environments. If one's drop panics, those after it are still dropped (landing pads of the shim; `std::rt::lang::drop_elems` for the elements of an array or slice).
3. For `dyn Trait`, invoke the vtable's slot 0 via `ptr::drop_dyn`.

During monomorphization, each MIR `Term::Drop` lowers to a call to the target type's `drop_in_place` shim (or a plain jump if the type does not need drop).

## Panic and Stack Unwinding

Fero implements a self-contained, frame-pointer-based unwinder in `lib/std/src/panicking.fr` rather than relying on platform-specific system unwinders (DWARF `.eh_frame`/libunwind, Mach-O `__unwind_info`, or Windows SEH):

- One uniform unwinding mechanism works across all native targets (`arm64` and `amd64` on Linux, macOS, and Windows).
- Panics are not permitted to unwind across C FFI frames; reaching a frame outside `_fero_ftab` aborts the process.
- Because every Fero function maintains a standard frame-pointer chain, walking frames requires no DWARF CFI decoding.

### Unwind Tables and Landing Pads

1. **Unwind planning (`movecheck::plan_unwinds`)**: during monomorphization (before `Term::Drop` is lowered to calls), dataflow analysis determines for each call, drop, and assertion site which live locals and remaining partially moved fields must be dropped on unwind (in reverse declaration order), along with any required drop flags. Parts of a `Box`'s value and of an array are places of their own there; right after, `mono::lower_parts` makes them dereferences and indexes. These plans are stored on `Func.unwinds`.
2. **Frame preservation**: locals and drop flags referenced by any landing pad are pinned to frame slots (not promoted to SSA registers) so their stack addresses remain valid during unwinding.
3. **Landing-pad emission**: after a function's main body and stubs, the backend emits one landing pad per unwind entry. Each pad checks drop flags from the frame, calls `drop_in_place` with each local's frame address, and finishes by calling `rt::native::unwind_resume`.
4. **Function table (`_fero_ftab`)**: merged across all object files by `codegen/src/merge.fr`, `_fero_ftab` maps each function's code range to its unwind record:
   ```text
   [frame_size (u64), count (u64), (ret_offset << 32 | pad_offset) * count]
   ```
   Call sites without cleanup work are omitted from the record.

### Unwind Execution (`lib/std/src/panicking.fr`)

When a panic begins:

1. The panic hook runs (by default printing `thread '<name>' panicked at <file>:<line>:<col>:` and the panic payload to stderr, or to the test harness capture buffer).
2. If `[profile] panic = "abort"` is configured in `fero.toml` (exposed via `_fero_panic_abort`), the process aborts immediately (`SIGABRT`) without unwinding.
3. If the thread is already unwinding, the panic must stay inside the `Drop` implementation that raised it: it unwinds to a `catch_unwind` that drop called (each catch record holds how many panics were unwinding when it was made), and without one the process aborts immediately. Otherwise the payload is stored into the innermost catch record.
4. Otherwise, `panicking::unwind` walks upward along the frame-pointer chain:
   - For each frame, it looks up the return address in `_fero_ftab` (`landing_pad(ret)`).
   - If a landing pad is found, it transfers control to the pad with `_fero_unw_jump(pad, caller_fp, caller_fp - frame_size)`; after running that frame's drops, the landing pad calls `unwind_resume` to continue walking upward from the caller.
   - If the walk crosses the innermost `std::panic::catch_unwind` frame, the unwinder restores that frame via `_fero_setjmp` / `_fero_longjmp`, causing `catch_unwind` to return `Err(payload)`.
   - If the walk reaches the thread stack top (`_fero_stack_top`) or a non-Fero frame without encountering `catch_unwind`, stdout is flushed and the process exits with status code `101`.

## Program Entry

[`compiler/crates/fero-backend/src/backend/rtgen.fr`](../compiler/crates/fero-backend/src/backend/rtgen.fr) generates the native C `main(argc, argv)` entry point and supporting low-level stubs (`_fero_setjmp`, `_fero_longjmp`, `_fero_unw_jump`):

1. Record the initial frame pointer in `_fero_stack_top` as the unwinding boundary for the main thread.
2. Save `argc`/`argv` via `set_args`.
3. Execute any runtime static initializers that were not folded into compile-time static data (`docs/staticdata.md`).
4. Invoke the user's `main` function (if `main` returns `Result::Err`, print the error and exit with status `1`).
5. Flush output and exit with status `0`.
