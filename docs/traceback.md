# Stack Traces and Fault Handling

## Current State

A panic prints a blank line, its thread, location and message, and, the first time, a note, as Rust's does; a panic nothing catches then exits with status 101:

```text

thread 'main' (4711) panicked at src/main.fr:1:34:
index out of bounds: the len is 1 but the index is 5
note: run with `FERO_BACKTRACE=1` environment variable to display a backtrace
```

- The location is compiled into the panic's call site (and `#[track_caller]` passes the caller's), so it is printed in every build, `-s` included.
- With `FERO_BACKTRACE` set to anything but `0`, `stack backtrace:` and the frames follow the message (`report_backtrace` in `lib/std/src/panicking.fr`): it walks the frame pointers and prints each return address, with the function's name where the dynamic linker knows it. There are no files and lines, calls inlined into a function are not shown, and in a build with `-s`, which has no symbols, a name can be that of another function before the address. On Windows and `js-wasm32` no frames are printed.
- `std::backtrace::Backtrace` holds the same frames as a value (`capture` when `FERO_LIB_BACKTRACE`, else `FERO_BACKTRACE`, asks for it; `force_capture` always). On Windows and `js-wasm32` its status is `Unsupported`.
- There are **no fault handlers**: a hardware fault (`SIGSEGV`, `SIGBUS`, `SIGFPE`; an access violation on Windows) ends the process as the operating system ends it (on Unix, killed by the signal), with nothing printed.
- Under `fero test`, panic output is captured per test and displayed only on failure.

For a call stack with files and lines, run the program in a debugger: binaries carry DWARF (native targets) and a WebAssembly `name` section (`js-wasm32`) unless built with `-s`.

### History

Up to December 2026 the runtime printed fully symbolized stack traces on panics and faults (files, lines and inlined calls, from the tables described below, with `SIGSEGV`/`SIGBUS`/`SIGFPE` handlers on an alternate signal stack and, on Windows, a vectored exception handler and an unhandled-exception filter), and `FERO_TRACEBACK` (`none`, `single`, `all`, `system`) chose how much to print. That went with the old standard library in 3f69edd8 ("replace std with std2 and remove legacy GC semantics"). The compiler still emits the tables, so a reader can be added to std again without compiler changes.

## Goals

- Symbol, line-number, and inline-tree metadata alongside the runtime function table (`_fero_ftab`), so that a program can symbolize its own stack (function paths and `file:line`, inlined calls as separate frames) without external tools, DWARF parsing, or debuggers.
- `fero build -s` omits all symbol names, line tables, inline trees, DWARF info, and WebAssembly `name` sections to shrink release binaries without affecting program execution or unwinding.
- No build-machine absolute paths in binaries: source paths are workspace-relative.

## Table Format (`_fero_ftab`)

Because every Fero function maintains a frame-pointer chain, unwinding only needs frame sizes and landing-pad mappings at runtime (`landing_pad` in `lib/std/src/panicking.fr`). `_fero_ftab` keeps the strippable debug names apart from that data while sharing a single code-address-to-function-index lookup:

```text
_fero_ftab header:
  [num_funcs (u32), names_offset (u32), text_start (u64), maps_offset (u32), ...]
```

- `names_offset == 0` when there are no names (such as under `-s`).
- Otherwise, `names_offset` points to the names section generated during object merging (`merge::names_part` in [`codegen/src/merge.fr`](https://github.com/fero-crates/codegen/blob/main/src/merge.fr)), containing:
  1. **Function entries**: one entry per function indexing into the name table, file table, line table, and inline tree.
  2. **Name table**: concatenated full function paths (`module::Type<T>::method`, `<Type as Trait>::method`).
  3. **File table**: deduplicated source file paths.
  4. **Line-number table**: variable-length delta-encoded `(pc_delta, line_delta)` pairs (with file-switch records when needed), scanned linearly from the start of the function. On native targets offsets are instruction offsets; on `js-wasm32` offsets are block numbers (`(func_id << 16) | block_id`).
  5. **Inline tree**: per-function table of inline nodes `(inlined_fn_name, parent_node, call_line)` paired with a pc-value stream mapping code ranges to node IDs (`-1` for the outer function itself). A return address symbolizes as the innermost inline node, then each `parent_node` outward, then the outer function.

## Compiler Pipeline

- **Line recording**: the backend records source lines (`note_line`) for all non-`-s` builds on both native and WebAssembly targets.
- **Inline tracking (`compiler/crates/fero-frontend/src/mir/inline.fr`)**: each inlined call appends a node to `Func::inl` (callee, parent node, call site) and attaches that node ID to inlined locations via `Func::ext`. Functions annotated with `#[track_caller]` do not create inline nodes so they continue reporting their caller's location. The calls inlined into a `#[track_caller]` function keep their nodes (under the node of the call the function's code is in), and the backend passes or reports the received caller location only at the `#[track_caller]` function's own positions (`Gen::caller_loc_at`): code inlined from an ordinary callee reports its own lines, as it would from its own frame.
- **Pruning**: before emitting the names section, each function's inline tree is pruned to retain only nodes (and ancestors) that actually own live machine instructions; dead-eliminated inlined calls take zero space.
- **Separate compilation (`compiler/crates/fero/src/libcache.fr`)**: precompiled library archives (`ferolib5`) store function ranges, line tables, and inline trees so `merge::names_part` can rebuild the unified table at link time.
- **Per-site panic stubs**: in non-`-s` builds, each inlined check keeps its own panic stub so stack traces report the exact inline chain; under `-s`, stubs share by source location to save code size.

## Source File Paths

Source paths embedded in binaries (panic locations, `#[track_caller]`, and line tables) are normalized by `util::display_path`:

- Files inside the current project or workspace use workspace-relative paths (`src/main.fr`, `member/src/lib.fr`).
- External dependencies use `<crate>/...`.
- Standard library files use `std/src/...`.
- Standalone single-file compilations keep the command-line path.

DWARF `DW_AT_comp_dir` is set to the workspace root so debuggers can resolve relative paths locally, while `-s` binaries contain no host machine directories at all.

## WebAssembly (`js-wasm32`)

- WebAssembly uses the same `_fero_ftab` names section, encoding line-table offsets by block number (the call's block is the return block's ID less 1).
- The WebAssembly `name` section emits full function paths for browser DevTools unless stripped with `-s`.
