# Assembly Functions (`#[asm]` and `.s` Files)

Fero supports standalone assembly functions declared in Fero source files with `#[asm]` and implemented in companion `.s` files. They are assembled by the compiler's built-in assembler (`codegen/src/asm/`), requiring no external assembler or C toolchain.

This mechanism is intended for specialized CPU instructions (such as AES, PMULL/PCLMULQDQ, and SIMD routines) and small hand-tuned inner loops. Fero does not use inline assembly: writing whole loops as callable `.s` functions keeps call overhead negligible while avoiding inline-assembly syntax and vector register-allocation complexity in the compiler.

## Declaration and File Layout

```fero
// src/crypto/aes.fr
#[asm]
fn encrypt_blocks(rk: *const u8, rounds: usize, src: *const u8, dst: *mut u8, n: usize);
```

- Assembly files sit next to the module file, named by replacing `.fr` with `_arm64.s` or `_amd64.s` (for example, `aes_arm64.s` and `aes_amd64.s`; for `mod.fr`, `mod_arm64.s` and `mod_amd64.s`). Only the file matching the target architecture is read during compilation.
- Every label that does **not** start with `.` begins a function whose name must match a `#[asm] fn` declared in that module.
- Labels starting with `.` are local to the preceding function (used for branch targets and constant pools).
- Calling a `#[asm] fn` that has no matching label in the `.s` file—or defining a function label in the `.s` file without a corresponding `#[asm] fn` declaration—is a compile error.
- Calling a `#[asm] fn` requires an `unsafe` block (and its function value type is `unsafe fn(...)`), matching `extern "C"` functions, because the compiler cannot verify the safety or ABI invariants of hand-written assembly.
- `#[asm] fn` cannot be generic.

## Syntax and Directives

- **arm64** uses GNU syntax:
  ```asm
  ldr x0, [sp, #8]
  ld1 {v0.16b-v3.16b}, [x1], #64
  aese v0.16b, v1.16b
  ```
- **amd64** uses Intel syntax:
  ```asm
  mov rax, qword ptr [rsp + 8]
  movdqu xmm0, xmmword ptr [rdi]
  aesenc xmm0, xmm1
  ```
  Local constants are addressed with `[rip + .label]`, and branches use `rel32` displacements.
- **Comments**: `//` line comments.
- **Data and alignment directives**: `.byte`, `.hword`, `.word`, `.quad`, `.balign n` (bytes), and `.p2align n` (power of two). Place a function's constant pool immediately after its code and before the next function label so object merging can split and dead-strip per function.
- **Supported instructions**: common general-purpose instructions (moves, arithmetic, logic, shifts, comparisons, conditional selects, addressing-mode loads/stores, branches) plus SIMD and cryptographic extensions (arm64: `ld1`/`st1` multi- and single-element, `aese`/`aesd`/`aesmc`/`aesimc`, `pmull`/`pmull2`, `ext`, `rev64`, vector shifts/logic/select `bsl`/`bit`/`bif`, vector floating point `fadd`/`fsub`/`fmul`/`fdiv`/`fmla`/`fmls`/`faddp`/`fmax`/`fmin`/`fcmeq`/`fcmge`/`fcmgt`/`fabs`/`fneg`/`fsqrt`/`fmov` immediate/element-indexed; amd64: SSE/SSE2/SSE3 packed and scalar floating-point arithmetic, bitwise, shuffle/unpack/lane moves, comparisons, conversions, integer ops, `pshufb`/`pshufd`/`palignr`, AES-NI, `pclmulqdq`, etc.). Unrecognized mnemonics report an assembly error.
- **Encoding verification**: `tests/asm/<arch>.txt` lists instructions and `tests/asm/<arch>.out` their encodings, as `clang` makes them; the test `asm_encodings` (`compiler/crates/fero/tests/cli.fr`) assembles each and compares.

## Calling Convention

Assembly functions use Fero's standard stack-entry calling convention (`compiler/crates/fero-backend/src/backend/lower.fr`, `compiler/crates/fero-backend/src/backend/abi.fr`):

| | arm64 | amd64 |
|---|---|---|
| `i`-th argument (8 bytes each; structs rounded up to 8-byte multiples) | `[sp, #8*i]` on entry | `[rsp + 8 + 8*i]` on entry |
| Return value address | `[x8]` (`RET`) | `[r13]` (`RET`) |
| Callee-saved (must preserve) | `x18` (Apple reserved), `x19–x28`, `x29`, `sp`; keep `x30` for `ret` | `rbx`, `rbp`, `r12`, `r14`, `rsp` |
| Caller-saved (scratch) | `x0–x17`, all vector registers (`v0–v31`) | all other GPRs, all `xmm` registers |

Because C entry wrappers already preserve any vector registers required by platform C ABIs, assembly functions may freely clobber all vector/XMM registers.

### Aliasing Rule for Large Results

When a return value exceeds 16 bytes, `[x8]` / `[r13]` may point directly to the caller's destination local variable—which may also be referenced by one of the input pointer arguments (for example, `t = fe_mul(&t, &u)`). Assembly functions **must finish reading all input arguments before writing to the result address**, matching the behavior of Fero-compiled functions.

## Constraints

Assembly functions are leaf routines:

- They must not call other functions.
- They must not establish their own stack frame (amd64 routines may temporarily `push`/`pop` as long as `rsp` is restored before `ret`).
- They must not allocate memory or unwind.

## Compiler Implementation

- **Assembler**: [`codegen/src/asm/mod.fr`](https://github.com/fero-crates/codegen/blob/main/src/asm/mod.fr) tokenizes statements, processes data directives, and splits functions; [`codegen/src/asm/arm64.fr`](https://github.com/fero-crates/codegen/blob/main/src/asm/arm64.fr) and [`codegen/src/asm/amd64.fr`](https://github.com/fero-crates/codegen/blob/main/src/asm/amd64.fr) run two passes (computing instruction sizes and label offsets in pass 1, then encoding machine bytes and relocations in pass 2).
- **Code generation**: calling a `#[asm] fn` stores arguments into the caller's outgoing stack area, sets `RET` to the result buffer (or directly to an unpromoted destination frame local for large results), and calls the canonical assembly symbol (`asm_sym`, stable across separate compilation). All module `.s` files in a crate are assembled into the object file, and unreferenced functions are dead-stripped during object merging (`codegen/src/merge.fr`).
- **Build caching**: `.s` files are hashed into the crate cache key (`compiler/crates/fero/src/libcache.fr`) and recorded in the build cache's input manifest.
