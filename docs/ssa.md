# SSA Backend

Fero's compiler backend translates monomorphized MIR into an explicit Static Single Assignment (SSA) intermediate representation (`codegen/src/ssa/`), optimizes and lowers it, allocates registers with a greedy block-by-block allocator, and emits native machine code directly through built-in encoders (`arm64`, `amd64`) or WebAssembly (`wasm32`).

## Design Principles

- **Inspired by Go's `cmd/compile/internal/ssa`**, scaled to Fero's codebase:
  - dense integer-indexed `Vec` tables for blocks and values;
  - sparse sets rather than hash maps in hot passes;
  - hand-written simplification and lowering passes (no external rule generator);
  - per-thread reusable caches and arenas for low allocation overhead and deterministic output across parallel builds.
- **SSA-first optimization**: representing values, memory states, and bounds predicates in SSA turns copy propagation, common subexpression elimination, loop-invariant code motion, and bounds-check elimination into direct value-identity and dominance queries.
- **Determinism**: all pass traversals proceed in deterministic block/value ID order rather than hash-map iteration order, guaranteeing reproducible builds and self-hosting fixpoints.

## Calling Convention and Register Allocation

The ABI and register descriptors are centralized in [`compiler/crates/fero-backend/src/backend/abi.fr`](../compiler/crates/fero-backend/src/backend/abi.fr) and [`codegen/src/mach/machine.fr`](https://github.com/fero-crates/codegen/blob/main/src/mach/machine.fr).

| Aspect | Convention |
|---|---|
| Stack arguments | Passed in the caller's outgoing area at `SP+off` (each argument rounded up to 8 bytes); seen by the callee at `FP+16+off`. |
| Direct-call register arguments | Direct calls target a function's register entry (`.r`) and pass 1- and 2-word arguments in `TargetInfo.arg_regs` while keeping their stack slots reserved: `x1–x7` on arm64; `rax`, `rcx`, `rsi`, `r10`, `r11` on amd64. |
| Indirect / stack entry | Every function starts with a short stack-entry stub that loads register-passed arguments from the stack and falls through to `.r`. Indirect calls (`fn` pointers, vtable calls, runtime entries) target this entry. |
| Return values | Direct calls returning 1–2 words (including aggregates up to 16 bytes whose trailing word is 1, 2, 4, or 8 bytes) set `RET = 0` and receive the result in `V1`, `V2` (arm64 `x12`, `x13`; amd64 `rax`, `rcx`). Larger results—and indirect calls—write to the caller-supplied buffer in `RET` (arm64 `x8`, amd64 `r13`). |
| Direct return placement | When a >16-byte result writes into an unpromoted, non-aliased frame local (and the call is not through a C function pointer), `RET` points directly to that local, eliminating an intermediate buffer and copy. |
| Special registers | `RET` (result slot address: arm64 `x8`, amd64 `r13`), `LOC` (`#[track_caller]` location: arm64 `x9`, amd64 `r15`), `CTX` (call context: arm64 `x0`, amd64 `rdi`), `FP`, and `SP`. Because `CTX`, `RET`, and `LOC` are only materialized at call sites, the allocator may use them as caller-saved registers between calls. |
| Callee-saved registers | Saved on demand in the prologue when used: arm64 `x19–x28`; amd64 `rbx`, `r12`, `r14`. |
| Allocatable caller-saved registers | Integer: arm64 `x1–x7`, `CTX`, `RET`, `LOC`; amd64 `r10`, `r11`, `CTX`, `RET`, `LOC`. Floating-point: arm64 `v2–v7`, `v16–v31`; amd64 `xmm2–xmm5`. |
| C FFI (`extern "C"`) | Follows the platform C ABI directly on the OS thread stack (AAPCS64, System V AMD64, or Windows x64). |

## SSA Intermediate Representation

Defined in [`codegen/src/ssa/mod.fr`](https://github.com/fero-crates/codegen/blob/main/src/ssa/mod.fr):

- **`Func`**: dense vectors of `Block`s and `Value`s, entry block ID, frame-slot layout, and per-call unwind/location tags.
- **`Block`**:
  - `kind`: `Plain`, `If` (boolean or condition-flags control value), `Ret`, or `Exit` (unreachable trap after panic/diverging call);
  - predecessors, successors, optional control value, and an ordered list of values.
- **`Value`**: dense `id`, `op`, `ty`, argument list, `aux_int`, `aux` (symbol, constant, `CallDesc`, etc.), owning block, and use count.
- **Value types**:
  - scalars: `I8`, `I16`, `I32`, `I64`, `F32`, `F64`, `Bool`;
  - pointers: `Ptr` (typed pointer) and `UPtr` (raw address);
  - control/state: `Mem`, `Flags`, and `Tuple` (multi-result values unpacked via `Select0`/`Select1`).
- **Explicit memory SSA**:
  - function entry defines `InitMem`;
  - `Load` consumes a `Mem` value;
  - `Store`, `Move`, `Zero`, and calls consume a `Mem` value and produce a new `Mem` value.
  - Two loads sharing the same address and `Mem` value are trivially equivalent for CSE and `prove`.
- **Two-tier operations**:
  - architecture-neutral generic ops (`Add`, `Sub`, `Mul`, `Div`, `Rem`, bitwise/shifts, comparisons, casts, `Const`, `Addr`, `OffPtr`, `Load`, `Store`, `Move`, `Zero`, `Phi`, `Copy`, `Call`, `IsInBounds`, `AddC`, `SubB`, `Select0`, `Select1`, etc.);
  - lowered target-aware patterns (addressing modes with folded offsets, immediate ALU/shift forms, fused compare-and-branch, and hardware carry chains).

## Construction from MIR

[`compiler/crates/fero-backend/src/backend/ssagen.fr`](../compiler/crates/fero-backend/src/backend/ssagen.fr) builds SSA from concrete, monomorphized MIR after MIR pre-passes:

- **MIR pre-passes**:
  - monomorphization (`mir/mono.fr`);
  - inlining (including `#[inline(always)]` and a second pass on functions that received inlined code, `mir/inline.fr`);
  - primitive comparison/clone lowering (`mir/builtin.fr`);
  - reference propagation (`mir/refprop.fr`) replacing single-definition dereferenced borrows `(*p).x` with direct field accesses;
  - copy propagation (`mir/copyprop.fr`), jump threading (`mir/thread.fr`), and CFG simplification (`mir/simplify.fr`).
- **Variable promotion and aggregate decomposition**:
  - Scalars, pointers, and function pointers that are never address-taken become SSA variables.
  - Fat pointers (slices, `&str`, `&dyn Trait`) decompose into two SSA variables: data pointer and length/vtable.
  - Small non-address-taken aggregates (structs, tuples, and enums such as `Range` or `Option<usize>`) decompose into per-field SSA variables (plus a discriminant variable for enums).
  - Address-taken locals, large aggregates, and locals that must remain addressable for unwind landing pads stay in frame slots accessed via `Addr` + `Load`/`Store`.
- **Phi placement**: uses Braun et al. (2013, *"Simple and Efficient Construction of SSA Form"*) directly over the CFG, eliminating trivial phis on the fly without precomputing dominance frontiers.
- **Bounds checks and arithmetic intrinsics**:
  - MIR bounds assertions lower to `IsInBounds` + a branch to a cold panic block.
  - `add_carry` / `sub_borrow` intrinsics (backing `u64::carrying_add` / `borrowing_sub`) lower to `AddC` / `SubB` tuple ops returning `(sum, carry)`.

## Optimization and Preparation Passes

Passes run in deterministic order across [`codegen/src/ssa/`](https://github.com/fero-crates/codegen/tree/main/src/ssa/):

| Stage | Pass | Description |
|---|---|---|
| Cleanup | `copyelim`, `phielim`, `deadcode` | Removes redundant `Copy` ops, single-input `Phi` nodes, and dead values. |
| Scalar opt | `opt` (`ssa/opt.fr`) | Constant folding and algebraic simplifications (`x + 0`, power-of-two multiplies to shifts, constant comparisons). |
| CSE | `cse` (`ssa/opt.fr`) | Scoped value numbering along the dominator tree (`ssa/dom.fr`). Includes `Load` keyed by its `Mem` argument so redundant loads without intervening writes collapse. |
| Loop opt | `licm` (`ssa/opt.fr`) | Hoists loop-invariant pure operations (and header loads whose `Mem` comes from outside the loop) into natural-loop preheaders. Comparisons stay anchored to avoid breaking compare-branch fusion. |
| Bounds check elim | `prove` (`ssa/opt.fr`) | Walks the dominator tree maintaining branch facts and unsigned `<` / `<=` inequalities (including one-hop transitivity) and induction variable bounds `phi(c0, i + s)`. Eliminates proven `IsInBounds` checks (including loops like `for i in 1..v.len() { v[i] - v[i - 1] }`) and folds statically known branches. |
| Preparation | `prep` (`ssa/prep.fr`) | Splits all critical edges, computes block layout (`backend/blocklayout.fr`, skipping empty jump-only blocks and sinking cold panic blocks), fuses single-use comparisons into `If` branches, folds constant offsets into load/store addressing modes, and plans `AddC`/`SubB` carry chains. |
| Register alloc | `greedy` (`ssa/greedy.fr`) | Block-by-block greedy register allocation and spill insertion (see below). |
| Stack slots | `stacklive` (`ssa/stacklive.fr`) | Computes live ranges for spill slots and reuses non-interfering frame slots. |

All SSA optimizations can be disabled for debugging with `-d nossaopt`.

## Greedy Register Allocation

[`codegen/src/ssa/greedy.fr`](https://github.com/fero-crates/codegen/blob/main/src/ssa/greedy.fr) implements a block-by-block greedy allocator modeled on Go's `regalloc.go`:

- **Next-use distances**: computes per-block distance to each live value's next use, propagating minimums across successors with loop-edge weighting.
- **Reverse-postorder traversal**: processes blocks so every non-entry block has at least one already-allocated predecessor. A block's initial register state is seeded from its most recently allocated predecessor.
- **Demand allocation and eviction**: values are loaded into registers at their point of use; when no free register is available, the value with the farthest next use is evicted.
- **Explicit spill/reload IR**: spills and reloads are represented as `StoreReg` and `LoadReg` values, with spill slots shared across non-overlapping live ranges.
- **Merged edge shuffles**: because all critical edges are split beforehand, each edge into a multi-predecessor block gets a single edge-move table reconciling both register locations and phi inputs, lowered via parallel moves (`compiler/crates/fero-backend/src/backend/parallel.fr`).
- **Call handling**:
  - calls clobber all caller-saved integer and floating-point registers;
  - values whose live range crosses a call prefer callee-saved registers (`x19–x28` on arm64; `rbx`, `r12`, `r14` on amd64) to minimize spilling.
- **Rematerializable values**: constants, frame addresses, symbol addresses, and vtable addresses do not consume registers and are materialized at use sites.
- **Tuple and carry-chain invariants**: `Select0`/`Select1` remain adjacent to their producing `Tuple` op (`Call`, `AddC`, `SubB`), and carry-chain intervals avoid emitting flag-clobbering shuffles or constant materializations on amd64.

## Code Generation

[`compiler/crates/fero-backend/src/backend/emit_ssa.fr`](../compiler/crates/fero-backend/src/backend/emit_ssa.fr) (together with `emit_arith.fr`, `emit_call.fr`, `emit_intrinsic.fr`, and `emit_mir.fr`) walks the allocated SSA function and emits target instructions through the `Machine` trait (`arm64.fr`, `amd64.fr`, `wasm.fr`):

- **Fused branches**: `If` blocks driven by a fused comparison emit `cmp` + conditional branch directly without materializing a boolean via `cset`/`setcc`.
- **Immediate operands**: small constants fold into immediate add/sub/compare instructions; constant shifts emit immediate shift instructions without shift-width guards.
- **Carry chains**: planned `AddC`/`SubB` chains keep the carry flag in processor flags across consecutive instructions (`adds`/`adcs`/`sbcs` on arm64; `add`/`adc`/`sbb` on amd64), only materializing the final carry bit when read as a value.
- **Copy coalescing**: `Copy`, `Retype`, and `ZExt` reuse their operand's register when the operand dies at that instruction.
- **Debug and unwind metadata**: source locations, inline-tree node IDs, and call-site unwind tags are recorded as instructions are emitted for DWARF, stack traces, and panic unwinding.

## Verification and Diagnostics

[`codegen/src/ssa/check.fr`](https://github.com/fero-crates/codegen/blob/main/src/ssa/check.fr) and [`compiler/crates/fero-base/src/dflags.fr`](../compiler/crates/fero-base/src/dflags.fr) provide built-in verification and inspection flags:

- `-d ssacheck`: verifies SSA invariants (CFG consistency, dominance, typing, memory chaining) after construction.
- `-d ssadump=<substr>`: prints the SSA IR for every function whose name contains `<substr>`.
- `-d nossaopt`: skips SSA optimization passes (`opt`, `cse`, `licm`, `prove`).
- `-d racheck`: simulates register and stack-slot contents along all CFG edges to verify register-allocation correctness.
- `-d radump=<substr>`: prints the post-allocation SSA IR and edge moves for matching functions.
