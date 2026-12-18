# Stack Traces and Fault Handling

Fero embeds compact symbol, line-number, and inline-tree metadata alongside the runtime function table (`_fero_ftab`) so programs can print symbolized stack traces on panics and fatal errors without external tools, DWARF parsing, or debuggers.

## Goals

- Print symbolized stack traces with function paths and `file:line` locations across all supported native and WebAssembly targets.
- Expand inlined calls into separate frames via an inline tree.
- Strip all symbol names, line tables, inline trees, DWARF info, and WebAssembly `name` sections with `fero build -s` to shrink release binaries without affecting program execution or unwinding.
- Keep build-machine absolute paths out of binaries by storing workspace-relative source paths.

## User-Facing Output

On a panic, the default format prints the panic location and message followed by the stack trace:

```text
thread 'main' panicked at src/main.fr:1:34:
index out of bounds: the len is 1 but the index is 5

thread 1 [running]:
app::inner(...)
	src/main.fr:1
app::outer()
	src/main.fr:2 +0x1c
app::main()
	src/main.fr:4 +0x18
```

- Each frame prints two lines: the full function path (with generic type parameters such as `module::Type<T>::method` or `<Type as Trait>::method`) followed by `file:line` and the return-address offset within the function (`+0x1c` on native targets).
- Inlined frames are marked with `(...)` and have no PC offset.
- Internal runtime frames (`std::rt`, panic machinery) are hidden by default while user-relevant standard library frames (`Vec::index`, `Option::unwrap`, etc.) are shown.
- Up to 100 frames are printed; middle frames are elided with `...additional frames elided...`.
- Under `fero test`, panic output is captured per test and displayed only on failure.

### `FERO_TRACEBACK`

The `FERO_TRACEBACK` environment variable controls trace verbosity:

| Value | Behavior |
|---|---|
| `none` | Suppresses stack traces |
| `single` (default) | Prints the panicking/faulting thread |
| `all` | Prints all threads |
| `system` | Prints all threads including internal `std::rt` frames |

### Stripped Builds (`fero build -s`)

When compiled with `-s`, the names section, DWARF debug info, and WebAssembly `name` section are omitted:

- The panic header (`thread '...' panicked at file:line:col:`) still prints because caller locations are compiled directly into the panic call site.
- Stack trace frames fall back to raw code addresses:
  ```text
  thread 1 [running]:
  	pc=0x100003f2c
  	pc=0x100003f80
  ```

## Table Format (`_fero_ftab`)

Because every Fero function maintains a frame-pointer chain, unwinding only needs frame sizes and landing-pad mappings at runtime. `_fero_ftab` therefore splits runtime-required data from strippable debug names while sharing a single code-address-to-function-index lookup:

```text
_fero_ftab header:
  [num_funcs (u32), names_offset (u32), text_start (u64), maps_offset (u32), ...]
```

- When `names_offset == 0` (such as under `-s`), the runtime treats the binary as stripped.
- Otherwise, `names_offset` points to the names section generated during object merging (`merge::names_part` in [`compiler/src/merge.fr`](../compiler/src/merge.fr)), containing:
  1. **Function entries**: one entry per function indexing into the name table, file table, line table, and inline tree.
  2. **Name table**: concatenated full function paths (`module::Type<T>::method`, `<Type as Trait>::method`).
  3. **File table**: deduplicated source file paths.
  4. **Line-number table**: variable-length delta-encoded `(pc_delta, line_delta)` pairs (with file-switch records when needed), scanned linearly from the start of the function only when formatting a trace. On native targets offsets are instruction offsets; on `js-wasm32` offsets are block numbers (`(func_id << 16) | block_id`).
  5. **Inline tree**: per-function table of inline nodes `(inlined_fn_name, parent_node, call_line)` paired with a pc-value stream mapping code ranges to node IDs (`-1` for the outer function itself). When symbolizing a return address, the runtime prints the innermost inline node, walks `parent_node` outward, and finishes with the outer function.

## Compiler Pipeline

- **Line recording**: the backend records source lines (`note_line`) for all non-`-s` builds on both native and WebAssembly targets.
- **Inline tracking (`compiler/src/mir/inline.fr`)**: each inlined call appends a node to `Func::inl` (callee, parent node, call site) and attaches that node ID to inlined locations via `Func::ext`. Functions annotated with `#[track_caller]` do not create inline nodes so they continue reporting their caller's location.
- **Pruning**: before emitting the names section, each function's inline tree is pruned to retain only nodes (and ancestors) that actually own live machine instructions; dead-eliminated inlined calls take zero space.
- **Separate compilation (`compiler/src/libcache.fr`)**: precompiled library archives (`ferolib1`) store function ranges, line tables, and inline trees so `merge::names_part` can rebuild the unified table at link time.
- **Per-site panic stubs**: in non-`-s` builds, each inlined check keeps its own panic stub so stack traces report the exact inline chain; under `-s`, stubs share by source location to save code size.

## Source File Paths

Source paths embedded in binaries (panic locations, `#[track_caller]`, stack traces, and line tables) are normalized by `util::display_path`:

- Files inside the current project or workspace use workspace-relative paths (`src/main.fr`, `member/src/lib.fr`).
- External dependencies use `<crate>/...`.
- Standard library files use `std/src/...`.
- Standalone single-file compilations keep the command-line path.

DWARF `DW_AT_comp_dir` is set to the workspace root so debuggers can resolve relative paths locally, while `-s` binaries contain no host machine directories at all.

## WebAssembly (`js-wasm32`)

- WebAssembly uses the same `_fero_ftab` names section, encoding line-table offsets by block number (decrementing the return block ID by 1 to locate the call block).
- The runtime formats stack traces directly into a text buffer in linear memory rather than relying on JavaScript to parse the WebAssembly `name` section.
- The WebAssembly `name` section still emits full function paths for browser DevTools unless stripped with `-s`.

## Hardware Fault and Signal Handling

Fatal hardware exceptions are caught so the runtime can print diagnostics and a stack trace before exiting with status code `2`:

- **Unix (Linux, macOS)**: handles `SIGSEGV`, `SIGBUS`, and `SIGFPE` (for example, `i64::MIN / -1` on x86-64) via `sigaction` on an alternate signal stack (`sigaltstack`) so stack overflows and corrupted stacks can still be reported safely.
- **Windows**: installs both a Vectored Exception Handler (handling access violations, illegal instructions, and integer division/overflow faults whose PC lies inside Fero code) and an Unhandled Exception Filter (covering unhandled faults in C code).
- **Allocation-free reporting**: fault and panic stack traces write directly to an unbuffered fixed/C-memory buffer rather than calling the general-purpose heap allocator, keeping reporting safe even during out-of-memory or corrupted-heap conditions.
