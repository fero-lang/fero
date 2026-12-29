# WebAssembly Exports and JavaScript Bindings (Design)

## Goal

Provide ergonomics on par with Rust's `wasm-bindgen`: export Fero functions, structs, and `impl` blocks directly to JavaScript with automatic argument/return conversion, a generated ES module (`.js`), and TypeScript declarations (`.d.ts`) ready for direct `import`.

```fero
// src/lib.fr
use std::js::wasm_export;

#[wasm_export]
pub fn greet(name: &str) -> String {
    format!("hello, {}", name)
}

#[wasm_export]
pub fn sum(xs: Vec<f64>) -> f64 {
    xs.iter().sum()
}
```

```js
import init, { greet, sum } from "./mylib.js";
await init();
greet("fero");        // "hello, fero"
sum([1, 2, 3.5]);     // 6.5
```

- **`js-wasm32` builds libraries only**: User crates use `src/lib.fr` with no `main` (like Rust's `cdylib`). Targeting `js-wasm32` on a binary crate (`src/main.fr`) produces an error.
- `std::js::{Value, Func, Promise}` remain available inside exported functions and startup hooks. Initialization logic that runs on module load is marked `#[wasm_export(start)]`.
- `fero test --target js-wasm32` is unaffected because the test harness synthesizes its own entry point.
- `#[wasm_export]` and `#[wasm_import]` are attribute macros in `std` (`docs/macros.md`); the compiler only provides general mechanisms: attribute macros, `std::registry::Registry`, custom link sections, and wasm library module output.

## Dispatch Mechanism

Exported functions reuse the `std::js` callback event bridge rather than raw scalar wasm exports:

- Fero functions on wasm use the resumable `(resume: i32) -> i32` ABI with linear-memory call frames. Routing exports through the event bridge handles runtime initialization, nested re-entrant calls (Fero -> JS -> Fero), and async task scheduling uniformly.
- Type conversion happens on the Fero side via `std::js::Value`, so generated JS wrappers simply forward arguments without duplicating linear-memory serialization logic in JS.
- Call overhead is a few microseconds per boundary crossing—negligible for UI events and API calls (hot loops should live in Fero). Direct numeric exports can be added later as a transparent optimization without changing the JS API.

## Type Conversions: `ToJs` and `FromJs`

```fero
pub trait ToJs {
    fn to_js(&self) -> Value;
}

pub trait FromJs: Sized {
    fn from_js(v: Value) -> Result<Self, JsError>;
}
```

Standard library implementations (`lib/std/src/js/convert.fr`):

| Fero | JavaScript | TypeScript |
|---|---|---|
| `i8`..`i32`, `u8`..`u32`, `f32`, `f64` | `number` (`from_js` errors on non-integer or out-of-range) | `number` |
| `i64`, `u64`, `isize`, `usize` | `number` (errors above 2^53) or `BigInt` | `number` / `bigint` |
| `bool` | `boolean` | `boolean` |
| `char` | single-character `string` | `string` |
| `String`, `&str` | `string` | `string` |
| `Vec<u8>`, `&[u8]` | `Uint8Array` (copied) | `Uint8Array` |
| `Vec<T>`, `&[T]` (`T: ToJs` / `FromJs`) | `Array` | `T[]` |
| `Option<T>` | `undefined` or `T` (`null` also decodes as `None`) | `T \| undefined` |
| `Result<T, E: Display>` | returns `T`; `Err` throws `Error(e.to_string())` | `T` |
| `()` | `undefined` | `void` |
| `js::Value` | passed through as-is | `any` |
| `js::Func`, `fn` values, closures | `function` | function type |
| `HashMap<String, T>` | plain object | `Record<string, T>` |
| `#[derive(Serialize, Deserialize, ToJs, FromJs)]` | plain object via `serde` (`to_value` / `from_value`) | `any` |
| `#[wasm_export]` struct (Stage 2) | generated JS class instance | class name |

Conversion failures (wrong type, missing field, range overflow) prevent the exported function from running and throw a JS `TypeError` naming the offending parameter.

## Stage 1: `#[wasm_export]` Functions and Library Modules

For `greet` above, `#[wasm_export]` generates:

```fero
// Wrapper: converts JS args, calls the function, converts the return value
fn __wasm_export_greet(args: ::std::vec::Vec<::std::js::Value>)
    -> ::std::result::Result<::std::js::Value, ::std::js::JsError> {
    let name: ::std::string::String = ::std::js::arg(&args, 0, "name")?;
    ::std::result::Result::Ok(::std::js::ToJs::to_js(&crate::greet(&name)))
}

// Registry entry discovered by std::js::lib_main at startup
#[register(::std::js::EXPORTS)]
static __WASM_EXPORT_greet: ::std::js::Export = ::std::js::Export {
    name: "greet",
    start: false,
    call: __wasm_export_greet,
};

// JS and TypeScript snippets emitted into custom sections
#[link_section = "fero.js"]
static __WASM_JS_greet: [u8; 96] = *b"function __fn_greet(name) {\n  return __call(\"greet\", [name]);\n}\nexport { __fn_greet as greet };\n";
#[link_section = "fero.d.ts"]
static __WASM_DTS_greet: [u8; 45] = *b"export function greet(name: string): string;\n";
```

- Borrowed parameters (`&str`, `&[T]`) are decoded into owned `String` / `Vec<T>` before passing references.
- `#[wasm_export(js_name = "greetUser")]` renames the JS export. A parameter named as a JS reserved word (`var`) has a `_` appended in JS.
- `#[wasm_export]` requires a `pub`, non-generic, non-`unsafe` function. All generated glue items carry `#[cfg(target_os = "js")]` so the same crate compiles and tests cleanly on native targets.

**Library module lifecycle & build outputs**:

- The compiler synthesizes `fero_lib_main` calling `std::js::lib_main()`, which runs any `#[wasm_export(start)]` functions and then loops driving `std::task` async tasks and JS export events (`js_idle` / `handle_events`).
- `fero build --target js-wasm32` produces:
  ```text
  target/mylib.wasm    Wasm module (with fero.js and fero.d.ts custom sections stripped)
  target/mylib.js      ES module combining fero_wasm.js glue + export snippets + default init()
  target/mylib.d.ts    TypeScript declarations
  ```
- `init(input?)` accepts a URL, `Response`, `ArrayBuffer`, or `WebAssembly.Module`, defaulting to `new URL("mylib.wasm", import.meta.url)`.
- Calling an export before `init()` completes—or after `std::process::exit`—throws an error.

## Stage 2: Exporting Structs and `impl` Blocks as JS Classes

```fero
#[wasm_export]
pub struct Counter { n: i64 }

#[wasm_export]
impl Counter {
    #[js(constructor)]
    pub fn new(start: i64) -> Counter { Counter { n: start } }
    pub fn incr(&mut self) -> i64 { self.n += 1; self.n }
    #[js(getter)]
    pub fn value(&self) -> i64 { self.n }
}
```

```js
const c = new Counter(10);
c.incr();     // 11
c.value;      // 11
c.free();     // optional: immediately drops the Fero value; otherwise FinalizationRegistry frees it
```

- On a `struct`, `#[wasm_export]` generates a handle table (`std::js::Handles<T>`), `std::js::Class` implementation, `ToJs`/`FromJs`, a `<Class>.__free` export, and the JS `export class` skeleton.
- On an `impl` block, `#[wasm_export]` generates wrappers for each `pub` method (`<Class>.<method>`, `<Class>.constructor`, `<Class>.set:<prop>`), borrowing `&self` / `&mut self` from the handle table (or cloning/moving for by-value `self`). JS snippets attach methods, getters, setters, and statics via `__method`, `__getter`, `__setter`, and `__static` (order-independent relative to the class definition).
- **Memory management**: Exported instances live in `std::js::Handles<T>` on the Fero side while the JS wrapper holds an integer handle. Calling `free()` removes and drops the Fero object immediately (subsequent use throws). A function using an instance as `&mut T` (`&mut self`) has it alone until it returns (for a promise, settles), one using it as `&T` only with others doing so: JS passing the same instance twice, or calling back into it, gets an `Error` instead of an aliased reference. `free()` meanwhile takes effect when they return. If `free()` is not called, `FinalizationRegistry` invokes `<Class>.__free` when the JS wrapper is collected, and the Fero object is dropped with the last instance of it.
- **Returned references**: a function returning `&T` or `&mut T` of an exported struct gives JS another instance of the same object if JS holds it (`&mut self` returned, for chained calls), or if it is `&'static` (through a `&'static T` JS cannot call `&mut self` methods); else a clone, as the object it points into may change or go while JS holds the instance.
- TypeScript declarations emit the class with `free()`, merging methods/accessors via an `interface` and static methods via a `namespace`.

## Stage 3: `#[wasm_import]` Typed JavaScript Imports

```fero
#[wasm_import(js_namespace = "console")]
extern "js" {
    fn log(s: &str);
}

#[wasm_import(module = "./util.js")]
extern "js" {
    fn format_date(ms: f64, locale: &str) -> String;
    #[js(name = "Chart")]
    type Chart;                          // opaque JS handle wrapping js::Value
    #[js(constructor)]
    fn new_chart(el: &js::Value) -> Chart;
    #[js(method)]
    fn draw(this: &Chart, data: &[f64]);
}
```

- `#[wasm_import]` synthesizes bodies for declarations inside `extern "js"` blocks, supporting `#[js(name, method, getter, setter, constructor)]`. Arguments convert via `ToJs`, calls dispatch through `std::js` (either `js_namespace` on the global object or an ES module imported via `module = "..."`), and results decode via `std::js::import_result` (panicking on JS exceptions or type mismatches).
- `module = "./util.js"` emits `import * as __m0 from "./util.js"` at the top of the generated `.js` file and registers the module object with `std::js::module(spec)` during `init()`.
- `type Chart;` expands to a newtype wrapping `js::Value` implementing `js_value()`, `ToJs`, and `FromJs`.
- JS functions returning a `Promise` are declared returning `js::Promise<T>`, which implements `Future<Output = Result<T, JsError>>` (for `.await`) as well as `.wait()`.
- On non-`js` targets, `extern "js"` blocks expand to nothing.

## Stage 4: Async and Promise-Returning Exports

Functions marked `#[wasm_export(promise)]` or declared `async fn` return a JS `Promise` and run on Fero's async task runtime (`std::task::spawn`):

```fero
#[wasm_export]
pub async fn fetch_title(url: &str) -> Result<String, http::Error> {
    let body = http::get(url).await?.text().await?;
    Ok(title_of(&body))
}
```

```js
const t = await fetch_title("https://example.com");
```

- Generated JS uses `__callAsync` to create a `Promise` and pass its `(resolve, reject)` callbacks to the Fero wrapper.
- The wrapper validates and converts arguments synchronously (rejecting the `Promise` on conversion failure), then spawns an async task (`std::task::spawn`) that executes the function and settles the `Promise` via `std::js::settle` (`Ok` resolves, `Err` rejects with `Error`/`TypeError`, a panic rejects with an `Error`).
- TypeScript declarations emit `Promise<T>`. Multiple concurrent calls run as independent async tasks sharing channels and synchronization primitives just like on native targets.

## Implementation Status

All four stages are implemented and tested:

- **Implementation layout**: `lib/std/src/js/web.fr` (`js-wasm32` bridge), `lib/std/src/js/convert.fr` (`ToJs`, `FromJs`, `JsError`, `Handles`, `Class`, `Promise`, `EXPORTS`, `lib_main`), `lib/std/src/js/export.fr` (`#[wasm_export]` and `#[wasm_import]` macros), and `compiler/crates/fero/src/driver.fr` (extracting `fero.js` / `fero.d.ts` custom sections after linking).
- **Testing**: `tools/wasm_test.sh` runs `fero wasm-page` against `tests/wasm/export_lib/test.js` (covering scalar/collection/serde/error conversions, `#[wasm_export(start)]`, `Counter` class lifecycle, `#[wasm_import]` with `Math` and `util.js`, `Promise` imports, concurrent `#[wasm_export(promise)]` / `async fn` exports, and `.d.ts` golden comparison) plus `tests/wasm/js.fr` in headless Chrome/Firefox in CI.
- **Note**: Parameter-level attributes such as `#[js(bigint)]` are not yet supported by the parser; `BigInt` conversions are handled via wrapper types or `Value`.
