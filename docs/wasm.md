# WebAssembly Target Design (Browser, `js-wasm32`)

Goal: `fero build --target js-wasm32` produces a `.wasm` library module paired with generated ES module glue (`fero_wasm.js` + exports) and TypeScript declarations (`.d.ts`) to run in the browser (see `docs/wasm-bindgen.md`). The target is browser-only (no Node filesystem or subprocess layer). Fero's language semantics, ownership and `Drop`, `std` APIs, `async`/`await` (`std::task`), panics, and `catch_unwind` all work as on native targets, alongside `std::js` for interacting with JavaScript values and the DOM.

The codegen and host-bridge architecture is inspired by Go's `js/wasm` (`br_table`/structured resumable functions, linear-memory frames, and a JS glue runner), adapted to Fero's ownership-based runtime (no tracing GC, explicit allocator over `memory.grow`, and an async task loop driven from JS events).

## 1. Constraints: WebAssembly vs. Native Targets

| Native assumptions | WebAssembly reality |
|---|---|
| Call stack lives in addressable memory and can be walked for unwinding (`_fero_ftab`) | Wasm's native call stack is opaque and cannot be inspected or unwound arbitrarily |
| Arbitrary jumps | Structured control flow only (`block`, `loop`, `if`, `br`, `br_table`) |
| Machine registers (`SP`, `FP`, general-purpose registers) | No hardware registers; only wasm locals and globals |
| OS threads | Single browser main thread that must never block the UI event loop |
| `libc` (`mmap`, `malloc`, `write`, `clock_gettime`, ...) | Host JS imports only; linear memory grows via `memory.grow` and cannot be returned |
| Native machine code (Mach-O / ELF / PE) | Wasm binary module (type, import, function, table, memory, global, export, element, code, data, name sections) |

## 2. Core Principles

- **Shared frame and unwind layout**: Call frames live in linear memory using the same FP chain and `_fero_ftab` frame metadata as native targets, keeping panic unwinding (`std::panicking::unwind`) and `catch_unwind` consistent across all targets.
- **Reuse SSA and register allocation**: `codegen/src/mach/wasm.fr` implements the backend `Machine` trait alongside arm64 and amd64, leaving `lower.fr` and `ssa/*` architecture-independent.
- **Resumable functions for yielding to JS and unwinding**: Functions use a `(resume: i32) -> i32` ABI. When yielding back to the JS event loop (`js_idle`) or unwinding via `longjmp`, the wasm call stack returns `1` up to the top-level run loop, and later resumes from the saved linear-memory frame—requiring no Wasm stack-switching / JSPI proposal so every major browser works out of the box.
- **Single-threaded event loop**: Async tasks (`std::task`) run cooperatively on the single browser thread. When no tasks are ready (`std::js::lib_main`), Fero schedules a JS timer (if any timers are pending) via `js_idle` and yields control back to the browser event loop until a timer or JS event invokes `resume()`. While tasks keep running, it does so every 50 ms, so that the page's events and timers, which other tasks may wait for, get their turn (not during a call from JS, which wants its result).

## 3. Target Name and `cfg`

- Target ID: `js-wasm32` (`--target js-wasm32`).
- `cfg` attributes:
  - `target_os = "js"`
  - `target_arch = "wasm32"`
- Backend selection: `wasm::new_machine()` (`codegen/src/mach/wasm.fr`) for codegen and `link::wasm` (`codegen/src/link/wasm.fr`) for linking.

## 4. Memory and Pointers

- **8-byte pointers over 32-bit linear memory**: `usize`, pointers, and `layout.fr` stay 64-bit across all targets so type layouts, derives, and FFI offsets need no wasm-specific special cases.
  - All addresses lie below 4 GiB.
  - Memory accesses wrap `i64` addresses with `i32.wrap_i64` before `load`/`store`.
  - Switching to `memory64` in the future is isolated to address emission in a single place in the backend.
- **Linear memory layout** (low to high):
  1. `0..4 KiB` guard region left unused so null-pointer dereferences are easy to detect.
  2. Static data segments (`rodata` and `data`, assigned addresses at link time).
  3. Linear call stack.
  4. Heap managed by `std::alloc::System` (power-of-two size-class free lists for allocations up to 64 KiB and a first-fit list of free page runs, by address and joined with their neighbors, for larger blocks, carving new pages via `memory.grow`).

## 5. Code Generation (`codegen/src/mach/wasm.fr`)

### 5.1 Registers and Function ABI

- **Registers**: Virtual machine registers map to wasm locals (`i64` for integers, `f64` for floats). `SP`, `FP`, call-passing slots (`CTX`, `RET`, `LOC`), return-address/resume state (`G_RA`, `G_RA_OUT`, `G_TARGET`, `G_REASON`, `G_IDLE_*`, `G_WAIT`, `G_DEPTH`) are wasm globals. `SP` and `FP` are cached in locals inside each function and reloaded on entry and after calls.
- **Register allocation**: `ssa::regalloc` receives wasm locals (`A1`–`A7`, `S0`–`S8`) with **no callee-saved registers**, ensuring every value live across a call resides in the linear-memory frame so execution can resume cleanly at any call site.
- **Function signature**: Every Fero function compiles to `(resume: i32) -> i32`.
  - Arguments and return values live on the linear-memory stack according to the internal ABI.
  - Returning `1` signals an unwind/yield to the run loop; returning `0` is a normal return.

### 5.2 Control Flow: Segment Dispatch and Structured Emission

Each function's blocks are partitioned into segments. A dispatch loop (`loop` + nested `block`s + `br_table` on the block number) enters only segment heads (function entry, post-call resume points, and cross-segment jump targets). Within a segment, code uses native structured wasm control flow (`block` for forward jumps, `loop` for backward edges). Loops containing no calls compile to direct wasm `loop`s with zero dispatch overhead; irreducible control flow or jumps into the middle of a loop split into separate segments and fall back to dispatch.

### 5.3 Calls, Yielding, and Resuming

- **Calling `f`**:
  1. Stores the caller's return PC (`func_index << 16 | resume_block`) in `G_RA` (saved in the frame prologue).
  2. Executes `call $f`.
  3. If the return value is non-zero, returns `1` immediately to unwind the wasm stack up to the run loop.
  4. If `0`, continues at the resume block.
- **Function pointers and vtables** store `func_index << 16`; indirect calls dispatch via `call_indirect` using `pc >> 16`.
- **Yielding and unwinding** (`js_idle`, `longjmp` for `catch_unwind`): Saves target/idle `SP`, `FP`, and `PC` in globals and returns `1`. The wasm stack unwinds back to the run loop, which either returns to JS (for `js_idle`) or jumps to `G_TARGET` (for `catch_unwind`).
- **Resuming**: When JS calls `resume()`, the run loop invokes the saved function at its resume block; when that frame returns `0`, the run loop reads `G_RA_OUT` to resume its caller until execution completes or yields again.

### 5.4 Frame Table (`_fero_ftab`)

`_fero_ftab` stores encoded PCs (`func_index << 16 | block_index`) instead of native byte offsets. `Machine::offset()` returns the current block number, so frame metadata generation and binary-search lookup work identically to native targets (`CODE_UNIT = 1`).

### 5.5 Instructions

- **Integer arithmetic**: Native `i64` ops; signed/unsigned multiplication overflow checks fast-path 32-bit operands before falling back to 128-bit helpers (`lib/std/src/rt/int128.fr`).
- **Division**: Explicit zero and `MIN / -1` checks precede wasm division instructions to panic rather than trap.
- **Float-to-int casts**: Uses `trunc_sat` instructions, matching Fero's saturating `as` semantics.
- **Memory bulk ops**: Uses `memory.copy` and `memory.fill` directly without crossing into JS.
- **Atomics**: Single-threaded target; lowered to plain loads and stores.
- **`#[asm]` functions**: Pure-Fero fallbacks (`cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))`) are used automatically (e.g., in the `crypto` crate).
- **`name` section**: Emits function names so browser DevTools stack traces show readable Fero symbols.

## 6. Runtime and `std` Platform Layer

| Subsystem | Behavior on `js-wasm32` |
|---|---|
| Entry point | Library modules export `init` running `fero_lib_main` (`std::js::lib_main`), which executes `#[wasm_export(start)]` functions and then drives `std::task` + JS events via `js_idle` / `resume()` |
| Memory allocation | `std::alloc::System` uses a size-class + large-block free-list allocator backed by `memory.grow` (no GC; ownership and `Drop` free memory deterministically) |
| Concurrency | Single-threaded async executor (`std::task`) integrated with browser timers (`setTimeout`) and JS callbacks (`resume()`); `available_parallelism()` returns `1` |
| Panics & unwinding | FP-chain unwinding via `_fero_ftab`; `catch_unwind` uses resumable unwinding |
| C FFI (`extern "C"`) | Compiled directly to wasm host imports (`#[link(wasm_import_module = "...")]`, defaulting to `"env"`) |
| Pure computation modules | Collections, strings, `fmt`, `iter`, `num`, `json`, `serde`, `csv`, `base64`, `hex`, `url`, `regex`, `compress`, `pem`, `path`, `derive`, `cli`, `bench` work unchanged |
| `crypto` | Pure-Fero fallbacks; `crypto::x509` parses and verifies against caller-provided roots (no OS root store) |
| `io` stdout/stderr & `log` | Line-buffered writes to `console.log` / `console.error` via host `write` import |
| `time` & timers | `performance.now`, `Date.now`, `setTimeout` |
| `rand` | `crypto.getRandomValues` |
| `chrono` `Local` timezone | JS `Date` timezone offset (`tz_offset` import) |
| `env::args` / `env::var` | Empty in library modules (populated by the test harness under `fero test`) |
| `fs`, `net`, `http` server, `tls`, `process::Command`, `io::stdin` | Compile cleanly so cross-platform crates need no `cfg` boilerplate; return `ErrorKind::Unsupported` at runtime (`stdin` reads EOF); so does `io::pipe`. `std::os::fd` and `std::os::unix` are not there |
| `http::Client` | Implemented over browser `fetch` (Section 8.1) |

`lib/std/src/sys/js.fr` sits alongside `unix.fr` and `windows.fr` in `std::sys`.

## 7. Host Imports and Glue JS (`lib/std/wasm/fero_wasm.js`)

The wasm module imports host functions from module `"fero"` using wasm scalar types (`i32`, `i64`, `f64`):

- `write(fd, ptr, len)`: Line-buffered output to `console.log` / `console.error` (overridable by the host page, e.g., `fero test`).
- `exit(code)`: Terminates the instance.
- `nanotime() -> i64` (`performance.now`), `walltime()` (`Date.now`), `tz_offset(sec) -> sec`.
- `schedule_timeout(ms) -> id`, `clear_timeout(id)`: Invokes `resume()` when due.
- `random(ptr, len)` (`crypto.getRandomValues`).
- `std::js` bridge imports: `value_get`, `value_set`, `value_index`, `value_call`, `value_invoke`, `value_new`, `value_length`, `value_prepare_string`, `value_load_string`, `value_instance_of`, `copy_bytes_to_fero`, `copy_bytes_to_js`, `finalize_ref`, and export/callback event helpers.

`lib/std/wasm/fero_wasm.js` uses only standard browser APIs to instantiate the module (`WebAssembly.instantiateStreaming`), manage the JS object reference table, and drive `init`/`run`/`resume`. `fero build --target js-wasm32` bundles the glue together with `#[wasm_export]` snippets into `<name>.js` and emits `<name>.wasm` and `<name>.d.ts` (see `docs/wasm-bindgen.md`). Building a binary crate (`src/main.fr`) for `js-wasm32` reports an error directing users to build a library crate.

## 8. `std::js` and `http::Client`

```fero
use std::js::{self, Value, Func};

let doc = js::global().get("document");
let p = doc.call("createElement", &[Value::from("p")]);
p.set("textContent", "hello");
doc.get("body").call("appendChild", &[p]);

let cb = Func::new(|_this: Value, args: Vec<Value>| -> Value {
    println!("clicked {}", args[0].get("clientX").int());
    Value::undefined()
});
doc.call("addEventListener", &[Value::from("click"), cb.value()]);
```

- **`Value`**: Supports property/index access (`get`, `set`, `index`, `set_index`, `length`), invocation (`call`, `invoke`, `new`), extraction (`int`, `float`, `bool`, `string`, `truthy`), inspection (`type_`, `is_null`, `is_undefined`, `instance_of`), construction (`Value::null()`, `Value::undefined()`, `From<...>`), and byte transfer (`copy_bytes_to_fero` / `copy_bytes_to_js`).
- **Deterministic cleanup**: `Value` wraps a reference-counted handle (`JsRef`) into the JS reference table; `impl Drop for JsRef` invokes `finalize_ref` when the last Fero reference is dropped.
- **`Func`**: Wraps a Fero closure as a JS function (`release()` drops the registration). Invoking it from JS dispatches synchronously through the event bridge so DOM handlers can call `preventDefault()`. A JS function of a released `Func` throws, as does one JS calls again while it runs.
- **Exceptions and panics**: A JS exception thrown by an operation on a `Value` (a call, a property's getter, a property of `undefined`) is a panic in Fero. A panic in a `Func` or an export that JS called inside a call from Fero to JS ends at that call: it throws an `Error` in JS, and if JS does not catch it, the call to JS panics. One called by the event loop unwinds as any other, and uncaught ends the program.
- **Waiting in a call from JS**: A `Func` or a synchronous export that waits for something only JS can bring (a `Promise`, an event, a task's timer) cannot give JS its result: JS gets an `Error`, and the call goes on when it can, its result dropped. Inside a call from Fero to JS it cannot wait at all, and panics; `thread::sleep` and waits with a timeout then watch the clock.
- **`Promise<T>`**: Wraps a JS `Promise` and implements `Future<Output = Result<T, JsError>>` (usable with `.await`) as well as `.wait()`.

### 8.1 `http::Client` via `fetch`

On `js-wasm32`, `Client::send_once` delegates to the browser's `fetch` API while sharing `Client`, `ClientBuilder`, `RequestBuilder`, `Response`, and `Body` with native targets:

1. Converts `Request` method, headers, and body bytes into `fetch` options.
2. Awaits the `fetch` `Promise` on the async runtime.
3. Translates status and response headers into `Response`.
4. Streams response body chunks from `ReadableStream` (falling back to `arrayBuffer()` when streaming is unavailable).
5. Implements request timeouts via `AbortController`.

Browser-imposed constraints are preserved rather than hidden (browser-managed redirects, cookies, CORS, and forbidden headers). Native-only transport options (`connect_timeout`, `pool_max_idle`, TLS root certificates, `http1_only`, `http2_prior_knowledge`, `user_agent`) are silently ignored. Fetch-specific options (`mode`, `credentials`, `redirect`, `cache`) can be passed via `js.fetch:*` request headers, which are stripped before sending.

## 9. Linking and Object Format

- **`codegen/src/obj.fr`** adds wasm relocation kinds (function index, 32-bit/64-bit data address, global index, type index) using fixed-width 5-byte / 10-byte LEB128 immediates patched in place at link time.
- **`codegen/src/merge.fr`** merges crate objects, strips unreachable atoms, trims vtables, and rebuilds `_fero_ftab`.
- **`codegen/src/link/wasm.fr`** (`wasmlink`) emits a complete wasm binary module (`type`, `import`, `function`, `table`, `memory`, `global`, `export`, `element`, `code`, `data`, `name`).

## 10. Testing and CI

Tests run directly in a headless browser with no Node dependency (`compiler/crates/fero/src/wasmrun.fr`):

- `fero test --target js-wasm32` builds the test wasm module, serves the `.wasm`, `fero_wasm.js`, and a runner HTML page on a local ephemeral port, launches headless Chrome/Chromium or Firefox (configurable via `FERO_BROWSER`), receives stdout/stderr and the exit status via `POST`, and shuts down the browser.
- `fero wasm-page <dir> <script.js>` serves a directory and executes an ES module test script in a headless browser (used for `#[wasm_export]` library tests).
- `tools/wasm_test.sh` runs both `tests/run` (excluding `fs`/`net`/subprocess/C/asm tests via `#[cfg(not(target_os = "js"))]`) and `tests/wasm` (`std::js`, DOM, `fetch`, `export_lib`), gated in CI.

## 11. Status and Benchmarks

All five phases (W1: codegen/linker/minimal runtime, W2: full runtime & browser tests, W3: `std::js`, W4: `fetch`-backed `http::Client`, W5: structured loop emission & bulk memory ops) are complete.

W5 performance measurements (M4, V8, milliseconds):

| Benchmark | Fero wasm | Go `js/wasm` | Fero native | Go native |
|---|---:|---:|---:|---:|
| `fib(30)` | 17 | 8 | 3 | 4 |
| 50M integer loop | 120 | 110 | 32 | 51 |
| 2M sieve (iterator chain) | 330 | 6 | 57 | 3 |
| 300k strings pushed into `Vec` | 425 | 127 | 67 | 18 |

Call-free loops match Go's `js/wasm`; hello-world `.wasm` size is ~1.3 MB (vs. Go's ~2.6 MB). Remaining optimization headroom is in loops containing calls (which still return through segment dispatch) and general call-site register allocation improvements shared with native backends.
