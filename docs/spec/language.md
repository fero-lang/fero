# Fero Language Specification (Draft)

> Differences from Rust `std` are recorded separately in [std-diff.md](std-diff.md).

Guiding principle: **semantics match Rust.** Ownership, borrowing, lifetimes, `Drop`, `Send`/`Sync`, and `async`/`await` all follow Rust's rules; Rust programmers can read Fero without consulting documentation and port Rust code with minimal changes. The differences from Rust fall into three areas:

- Module-scoped declarative macros (`macro_rules!`, following regular visibility and `use` imports rather than `#[macro_export]` hoisting), plus derive macros and attribute macros.
- Trade-offs for compile speed and toolchain simplicity: a single build mode, dynamic-library linking only, and a custom backend and linker.
- A minimal standard library that includes a built-in async executor and async TCP/UDP/process I/O, paired with official crates (`http`, `tls`, `json`, `toml`, `serde`, `crypto`, `regex`, ...) published on the [Fero Registry](https://fero-lang.github.io/registry/).

## 1.1 Lexical Structure

- **Source files**: UTF-8, `.fr` extension.
- **Comments**: `//`, `/* */` (nestable); doc comments `///` (preceding an item) and `//!` (at the top of a crate or module).
  - Line directives (as in Go): `//line path:line:col` at the start of a line sets the file, line, and column for the next line (`//line path:line` leaves the column unchanged). Subsequent diagnostics, panics, and `#[track_caller]` locations use the remapped position. Intended for generated code (such as doctests).
- A first line starting with `#!` (not `#![`), as in `#!/usr/bin/env -S fero run`, is skipped.
- **Identifiers**: `[A-Za-z_][A-Za-z0-9_]*` (Unicode identifiers are not yet supported); raw identifiers like `r#match`.
- **Keywords** (matching Rust 2021, including `async`, `await`, `dyn`):
  `as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while`
- **Reserved words** (unused for now, reserved for future use):
  `abstract become box do final macro override priv try typeof unsized virtual yield` (`union`, as in Rust, is only contextual at the start of a `union` item and may be used as an identifier elsewhere, e.g. `HashSet::union`).
- **Integer literals**: `42`, `1_000_000`, `0xff`, `0o17`, `0b1010`; optional type suffix such as `10u8`, `3i64`, `7usize`.
- **Float literals**: `1.5`, `1.`, `2e10`, `1.0e-3f32`.
- **Characters**: `'a'`, `'\n'`, `'\u{1F600}'`, of type `char` (Unicode scalar value).
- **Bytes**: `b'a'`, of type `u8`.
- **Strings**: `"hello\n"`, with **no interpolation**, of type `&'static str`.
  - Raw strings: `r"C:\path"`, `r#"contains "quotes""#`.
  - Byte strings: `b"abc"`, of type `&'static [u8; 3]` (same as Rust); as a pattern one also matches a `&[u8]`.
  - A `\` at the end of a line leaves out the line break and the white space the next line starts with.
- **Escape sequences**: `\n \r \t \\ \0 \' \" \x7f \u{...}`. As in Rust, `\x` is at most `\x7f` and `\u{...}` (1 to 6 hex digits, `_` allowed after the first) a Unicode scalar value in strings and chars; byte literals and byte strings must be ASCII, take `\x00` to `\xff` and no `\u{...}`.
- **Lifetimes and labels**: `'a`, `'static`, `'_` (lifetimes, see 1.3); `'outer:` (loop labels). Both share the same syntax and are distinguished by position (same as Rust).

## 1.2 Primitive Types

| Type | Description |
|---|---|
| `i8 i16 i32 i64 isize i128` / `u8 u16 u32 u64 usize u128` | Integers; literals of up to 128 bits |
| `f32 f64` | IEEE 754 floating-point |
| `bool` | `true` / `false` |
| `char` | 4-byte Unicode scalar value |
| `()` | Unit type |
| `!` | Never type (the type of `panic!(..)`, `loop {}`, `return`) |

- All of the above implement `Copy` (see 1.3).
- Unsuffixed integer literals default to `i32`, and unsuffixed float literals default to `f64`, as in Rust.
- **Integer overflow**: Wraps using two's complement by default (like Go and Rust release builds). `checked_*`, `saturating_*`, `overflowing_*`, and `wrapping_*` methods provide explicit semantics. Pass `-d overflow` when debugging to enable overflow panic checks. Division by zero and `MIN / -1` always panic.
- **Single build mode** (like Go): There is no debug/release split and no `cfg(debug_assertions)`; `debug_assert!` is always active, just like `assert!`. Binaries always include DWARF debug info; `fero build -s` strips it (like Go's `-ldflags=-s`).
- **Type conversions**: Only explicit `as` casts are allowed; there are no implicit numeric conversions. `as` to a reference, `Box` or function pointer is the coercion to it (`&a as &[u8]`, `x as Box<dyn Tr>`). A thin raw pointer does not cast to one of a slice, `str` or trait object: coerce a reference, then cast (`&*p as &dyn Tr as *const dyn Tr`).

## 1.3 Ownership, Borrowing, and Lifetimes (Same as Rust)

```fero
let t: (i32, &str) = (1, "a");          // tuple
let a: [u8; 4] = [0; 4];                // fixed-size array
let s: &[u8] = &a[1..3];                // slice: borrows a range of a
let b: Box<Point> = Box::new(Point { x: 1.0, y: 2.0 });   // heap-allocated value owned by b
let p: &Point = &b;                     // shared borrow
let q: &mut Point = &mut pt;            // exclusive borrow
let r: *const u8 = s.as_ptr();          // raw pointer, dereferenceable only inside unsafe
let f: fn(i32) -> i32 = double;         // function pointer (non-capturing)
let cb: extern "C" fn(i32) -> i32 = callback;   // C function pointer
let d: &dyn Display = &pt;              // trait object: (data pointer, vtable)
```

**Ownership**
- Every value has a unique owner (a variable, a struct field, or an element in a container). Assignment, argument passing, and returning **move** the value to its new owner; the previous variable cannot be used afterward (compile-time error: use of moved value).
- Types implementing `Copy` are copied bitwise, leaving the source variable usable: primitives, `&T`, raw pointers, function pointers, and tuples/arrays whose elements are all `Copy`. User-defined types opt in with `#[derive(Clone, Copy)]` (all fields must be `Copy`, and the type must not implement `Drop`).
- Deep copies require an explicit `.clone()` (the `Clone` trait).
- Partial moves: moving a single field out of a struct makes the whole struct unusable afterward while leaving its remaining fields usable. Types implementing `Drop` cannot be partially moved.
- Across control-flow branches, move states are unioned: if a value is moved in any branch, it is treated as possibly moved afterward and cannot be used.

**`Drop`**
- When an owner leaves scope, its value is dropped: first `Drop::drop` is called (if implemented), then each field is dropped in declaration order.
- Variables within a scope are dropped in **reverse** declaration order. Temporaries are dropped at the end of their enclosing statement (temporaries borrowed inside a `let` initializer have their lifetime extended to the binding's scope, matching Rust 2024).
- Moved values are not dropped at their original location; if a value is moved only on some paths, compiler-generated drop flags track whether to run its destructor.
- Drop early with `std::mem::drop(x)`; suppress dropping with `std::mem::forget` or `ManuallyDrop`.
- Resources (files, sockets, locks) are released in `Drop`; there is no `defer` or `close()`.

**Borrowing**
- `&T`: shared borrow; arbitrarily many may coexist. `&mut T`: exclusive borrow; while active, no other borrow may exist and the owner may not be accessed directly.
- A borrow may not outlive the borrowed value; while borrowed, the value cannot be moved or dropped.
- Borrow scopes are inferred from actual usage (NLL: a borrow ends after its last use, not at the end of the lexical block).
- Method calls auto-borrow (`v.len()` desugars to `Vec::len(&v)`); `&mut` reborrowing allows passing `&mut T` to a function taking `&mut T` while keeping the original reference usable afterward; two-phase borrows are supported (`v.push(v.len())` is valid).
- **Interior mutability**: mutating through `&T` is only permitted through `Cell`, `RefCell`, `Mutex`, `RwLock`, atomics, and `OnceCell`/`OnceLock` (all built on `UnsafeCell`).

**Lifetimes**
- Reference types carry lifetimes: `&'a T`, `&'a mut T`. Functions and types may declare lifetime parameters: `fn longest<'a>(x: &'a str, y: &'a str) -> &'a str`, `struct Parser<'a> { src: &'a str }`.
- **Elision rules** (same as Rust): each elided input lifetime gets a distinct parameter; if there is exactly one input lifetime, it is assigned to all elided output lifetimes; if there is `&self` or `&mut self`, its lifetime is assigned to all elided output lifetimes.
- `'static`: lives for the entire duration of the program (string literals, `static` items, `Box::leak`). `'_` is an anonymous inferred lifetime.
- Bounds: `T: 'a` (all references inside `T` live at least as long as `'a`), `'a: 'b`; implied bounds (`&'a T` implies `T: 'a`).
- Variance (covariant, contravariant, invariant) is derived from type structure, as in Rust (`&'a T` is covariant over `'a` and `T`, `&'a mut T` is invariant over `T`, `Cell<T>` is invariant over `T`, function parameters are contravariant).
- Higher-ranked trait bounds: `for<'a> Fn(&'a T) -> &'a U` (the default meaning of elided reference lifetimes in closure signatures).
- Trait object and `impl Trait` lifetimes: `Box<dyn Trait>` defaults to `+ 'static`, `&'a dyn Trait` defaults to `+ 'a`; return-position `impl Trait` captures all in-scope lifetime parameters (matching Rust 2024; a `use<..>` bound, which would name them, is not supported).

**Heap Allocation and Sharing**
- `Box<T>`: sole ownership of a heap-allocated value; supports `Box<dyn Trait>`, `Box<[T]>`, `Box<str>`.
- `Rc<T>` (single-threaded reference counting), `Arc<T>` (atomic reference counting across threads), and `Weak<T>` to break cycles; `Rc<RefCell<T>>` and `Arc<Mutex<T>>` are the standard patterns for shared mutable state.
- **No garbage collector**: reference cycles in `Rc`/`Arc` leak memory (same as Rust); break cycles with `Weak<T>`.

**Dynamically Sized Types (DSTs)**
- `str`, `[T]`, and `dyn Trait` are unsized and can only appear behind a pointer (`&str`, `&mut [T]`, `Box<[T]>`, `Rc<str>`, `Arc<dyn Trait>`, `*const dyn Trait`); so is a struct whose last field is unsized (same as Rust: `struct Packet { len: u32, data: [u8] }`, or a `?Sized` parameter's unsized argument), a pointer to it carrying the field's length or vtable. Pointers coerce to pointers to unsized types as in Rust (`CoerceUnsized`): references, raw pointers, `Box`, `Rc`, `Arc`, their `Weak`s and `NonNull` of a `[T; N]` to ones of `[T]`, of a `T` to ones of `dyn Trait` (T implementing it), of a struct whose last field so unsizes to one of the unsized struct, and `Pin` of such a pointer. A pointer to a `dyn Trait` likewise becomes one to a `dyn` of a supertrait of it (`Box<dyn B>` to `Box<dyn A>`, given `trait B: A`), without or with the auto traits it has.
- Generic type parameters carry an implicit `T: Sized` bound; opt out with `T: ?Sized`.

**Strings and Collections**
- `&str` borrows a UTF-8 slice; `String` owns its heap buffer.
- `Vec<T>`, `String`, `HashMap`, etc. own their elements. Assignment moves ownership; `.clone()` produces an independent copy; dropping frees both elements and buffers.
- **Nullability**: there is no `null`. `Option<&T>` and `Option<Box<T>>` represent `None` as a null pointer with no extra size overhead (niche optimization); likewise `Option<NonZeroU32>` (and the other `NonZero*` types) represents `None` as zero, the size of the integer. Enum layouts follow rustc's niche filling: the other variants of an enum are stored as invalid values of a `bool`, `char`, enum tag, reference, function pointer, `NonZero*`, `Box`/`Rc`/`Arc` pointer, `Vec` capacity (past `isize::MAX`) or `Duration` nanoseconds in its largest variant, with the same sizes and encodings as rustc (`Option<bool>` and `Option<Option<bool>>` are 1 byte, `Option<char>` is 4, `Cow<str>` and `Result<Vec<u8>, u32>` are 24).
- **Field order**: the fields of a struct, tuple, closure or enum variant without `#[repr(C)]` or `#[repr(<int>)]` are laid out in rustc's order, not declaration order: by alignment, larger niches first (an enum variant's fields after its tag: less aligned first), so sizes and offsets match rustc's. A last field that may be unsized (a `?Sized` parameter, a slice, `str`, `dyn`, or a struct ending in one) stays last. Code that reads a struct through a pointer to another type (a common header, type-erased callbacks) must use `#[repr(C)]`.
- `union` (same as Rust): for FFI; reading a field requires `unsafe`.
- No type is `2^61` bytes long or longer: a program that needs the layout of one is rejected.

## 1.4 Items

```fero
// Functions
pub fn add(a: i32, b: i32) -> i32 { a + b }
fn main() { ... }
fn main() -> Result<(), Error> { ... }      // main may also return Result

// Constants and statics
const MAX: usize = 1024;
const TABLE: [u32; 4] = make_table();       // const fn evaluated at compile time
static GREETING: &str = "hello";            // read-only global: type must be Sync
static COUNTER: AtomicUsize = AtomicUsize::new(0);   // mutable globals use interior mutability
static CONFIG: LazyLock<Config> = LazyLock::new(load_config);   // initialized on first use
static mut RAW: i64 = 0;                    // reading/writing requires unsafe (same as Rust)

// Structs
struct Point { x: f64, y: f64 }
struct Meters(f64);                         // tuple struct
struct Unit;                                // unit struct
struct Parser<'a> { src: &'a str, pos: usize }   // with lifetime parameter

// Enums (algebraic data types)
enum Shape {
    Circle { r: f64 },
    Rect(f64, f64),
    Empty,
}
enum Color { Red = 1, Green = 2 }           // explicit discriminants

// Unions (for FFI)
#[repr(C)]
union IntOrFloat { i: u32, f: f32 }

// Type aliases
type Result<T> = std::result::Result<T, Error>;

// Modules (see 1.10)
mod parser;                                 // loads parser.fr or parser/mod.fr
mod util { pub fn clamp(x: i32) -> i32 { ... } }   // inline module

// Foreign functions (FFI)
extern "C" {                                // no #[link]: system C library
    fn write(fd: i32, buf: *const u8, n: usize) -> isize;
}
#[link(name = "z")]                         // external dynamic library (see 1.16)
extern "C" {
    fn crc32(crc: u64, buf: *const u8, len: u32) -> u64;
}
#[export_name = "fero_cb"]
extern "C" fn callback(x: i32) -> i32 { x }
```

- **Visibility**: Same as Rust — `pub`, `pub(crate)`, `pub(super)`, `pub(self)`, `pub(in path)` (`path` starts with `crate`, `self` or `super` and names a module around the item); private (visible to the current module and its descendants) by default.
- Initializers of `const` and `static` are evaluated at compile time, and more of the language may run there than in Rust: besides literals, `const fn` calls and references to other constants or statics, an initializer may call any function and allocate (`static WORDS: Vec<&str> = words();`, `static MAP: HashMap<String, i64> = HashMap::new();`, a `Box::new`); the values it builds are placed in the image (docs/staticdata.md). A `const` or `static` whose initializer does what cannot run at compile time (I/O, the clock, printing) is computed once at program start instead, before `main`, in crate dependency order, and only if it is used. `const fn` is accepted, as in Rust, and every Rust program's constants keep their meaning. Globals to be initialized on first access use `LazyLock`; set once at runtime, `OnceLock`.
- A free `const` (`const _` too) or `static` whose initializer panics, overflows, divides by zero or indexes out of bounds is a compile error, whether it is used or not, as in Rust (`const _: () = assert!(size_of::<T>() == 8);`); an associated constant's failure is reported where a type or another constant reads it. This is found where the evaluator of constants in types (below) can run the initializer; one it cannot run (it allocates, calls what is no `const fn`, or takes over 1,000,000 steps) fails when the program starts, if the program uses it. Nothing uses a `const _`, so one that cannot be run is a warning that says why.
- Inline const blocks `const { ... }` are expressions (and, at the start of a statement, block statements, as in Rust); they may use generic parameters but not the enclosing function's locals (`attempt to use a non-constant value in a constant`), and like named constants they may be array repeat operands (`[const { Vec::new() }; N]`). Any other repeat operand is `Copy` when the length is not 0 or 1 (same as Rust: `[String::new(); 3]` is an error).
- **Limits**: 4000 levels of nesting in the syntax (each operator of a chain, `a + b + c`, and each `else if` is one), 128 of a trait bound that needs others, 256 of macros. Past one, the program is rejected.
- **Constants in types** (array lengths, discriminants, const generic arguments, range patterns) are evaluated while types are checked, in the types they are declared with: overflow, division by zero, an index out of bounds, a panic and a value that does not fit are errors. As in Rust they may use literals, constants (associated ones too: `S::N`, `Self::N`, `<T as Trait>::N` of a concrete type), arrays, slices, strings, tuples, structs, enums and references with their fields, indexing and patterns, arithmetic, casts, `if`, `match`, loops, `?` (on an `Option`, or a `Result` whose error is not converted), `const fn`s and `const` methods (generic ones too), and std's `const fn`s: those of integers, `char`, slices and `str` that Rust has, `Option`'s and `Result`'s, `size_of`, `align_of`, `offset_of!` and the like. At most 1,000,000 steps and 128 nested calls. Not evaluated there, unlike in Rust: ranges as values (`0..n`), reads through raw pointers, and the values of std's containers (`Cell::new(1)`, `Vec::new()`), which `const` and `static` items may have.
- `static` types must implement `Sync`. Reading, writing, or taking a reference to `static mut` requires `unsafe`, and the programmer is responsible for preventing data races (same as Rust; prefer atomics or `Mutex`).
- Each use of a `const` evaluates to a fresh value; a `static` has a single fixed memory address.

## 1.5 `impl` and `trait`

```fero
impl Point {
    pub fn new(x: f64, y: f64) -> Self { Point { x, y } }   // associated function
    pub fn len(&self) -> f64 { (self.x * self.x + self.y * self.y).sqrt() }
    pub fn scale(&mut self, k: f64) { self.x *= k; self.y *= k; }
    pub fn into_tuple(self) -> (f64, f64) { (self.x, self.y) }  // takes self by value
}

pub trait Figure: Debug {                   // supertrait
    type Unit;                              // associated type
    const SIDES: u32;                       // associated constant
    fn area(&self) -> f64;
    fn describe(&self) -> String { format!("area {}", self.area()) }   // default method
}

impl Figure for Circle {
    type Unit = Meters;
    const SIDES: u32 = 0;
    fn area(&self) -> f64 { 3.14159 * self.r * self.r }
}

impl<T: Display + ?Sized> ToString for T {  // blanket impl
    fn to_string(&self) -> String { format!("{self}") }
}

impl Drop for TempFile {                    // destructor
    fn drop(&mut self) { let _ = std::fs::remove_file(&self.path); }
}
```

- Method receivers: `self`, `&self`, `&mut self`, `self: Box<Self>`, `self: Rc<Self>`, `self: Arc<Self>`, `self: Pin<&mut Self>` (same as Rust). Method calls perform automatic referencing and dereferencing.
- Inherent impls (`impl Point`) may only be defined in the crate that defines the type.
- Trait impls follow Rust's orphan rules (RFC 2451): either the trait is local to the current crate, or in the ordered list of the self type followed by the trait's type arguments, at least one local type appears (a local struct/enum, a local type wrapped in `&`/`&mut`/`Box`, or `dyn LocalTrait`) with no uncovered type parameter preceding the first local type.
- **No overlapping impls**; specialization is not supported. (std still behaves as Rust's std does where that specializes: `Fuse` keeps a spent `FusedIterator`, `Zip` prints a bare `Zip` over random-access iterators, and `by_ref()` and the adapters fold through the inner iterator's own `try_fold`; std does this with the intrinsics `is_fused_iterator` and `is_trusted_random_access` and a hidden `Iterator` method.)
- The items of a type's inherent impls have different names where the impls overlap: `impl S<i32> { fn f() {} }` and `impl<T> S<T> { fn f() {} }` conflict, `impl S<i32>` and `impl S<u8>` do not.
- **Bounds are checked where a type is named**: `struct O<T: Copy>(T)` cannot be made, or written in a signature or field, as `O<String>`. An associated type's bounds hold for the type an impl gives, a trait's default and a trait object's binding (`dyn Tr<A = String>`).
- A struct or enum uses each lifetime and type parameter in a field: `struct Ptr<'a, T> { p: *const u8 }` also holds a `PhantomData<&'a T>`. A field whose type needs `T: 'static` needs the declaration to say it; other outlives bounds are inferred (`struct R<'a, T>(&'a T)`), as in Rust.
- An impl's method may not ask more of its callers than the trait's: neither trait bounds nor lifetime bounds (`T: 'static`).
- **`Drop`**: Cannot be called directly as `x.drop()` (use `std::mem::drop(x)`). A type implementing `Drop` cannot implement `Copy`. A `Drop` impl on a generic type cannot add bounds beyond those on the type definition itself (same as Rust), nor be for some lifetimes only (`impl Drop for S<'static>`); the latter also goes for `Copy`, where Rust accepts the impl and rejects the copies it does not cover.
- **Auto traits** (same as Rust): `Send` (ownership can transfer across threads), `Sync` (`&T` can be shared across threads), and `Unpin` (can be moved out of `Pin`) are automatically derived from a type's fields. Raw pointers, `Rc`, `Cell`, etc. opt out of the corresponding auto traits. Manual opt-in uses `unsafe impl Send for T {}`; negative impls (`impl !Send for T {}`) are restricted to `std`.
- **`Copy` and `Clone`**: `Copy` is a marker trait (requiring `Clone`) that may only be implemented for types whose fields are all `Copy`.
- **Trait objects**: `dyn Trait` requires the trait to be dyn-compatible (same as Rust): methods must not have their own type parameters, must take a dispatchable receiver (`self`, `&self`, `&mut self`, `Box<Self>`, `Rc<Self>`, `Arc<Self>`, `Pin` of one; not `&Arc<Self>`), must not return `impl Trait` (nor be `async`) and must not mention `Self` elsewhere but in its associated types (`Self::Item`) — unless bounded by `where Self: Sized` (in which case the method is not callable through `dyn Trait`); the trait must have no associated consts, and neither it nor a supertrait may require `Self: Sized` (`Clone`, `Default`) or use `Self` as a supertrait's type argument (`PartialEq`). Associated types a supertrait bound fixes (`trait T: Iterator<Item = u8>`) need not be given again (`dyn T`).
- Traits may declare `async fn` and return-position `impl Trait` methods (matching Rust 1.75).

## 1.6 Generics

```fero
fn largest<T: PartialOrd>(xs: &[T]) -> &T { ... }
fn print_all<I>(it: I) where I: Iterator, I::Item: Display { ... }
struct Stack<T> { items: Vec<T> }
impl<T: Clone> Stack<T> { fn peek(&self) -> Option<T> { ... } }
enum Tree<K: Ord, V> { Leaf, Node(Box<Tree<K, V>>, K, V, Box<Tree<K, V>>) }
fn first_word<'a>(s: &'a str) -> &'a str { ... }
fn apply<F>(f: F) where F: for<'a> Fn(&'a str) -> &'a str { ... }

fn evens(v: &[i32]) -> impl Iterator<Item = i32> + '_ { ... }   // return-position impl Trait
fn sum(it: impl Iterator<Item = i32>) -> i32 { ... }           // argument-position impl Trait

let v = parse::<i64>("42");                 // turbofish
let n = <T as Figure>::SIDES;               // fully qualified path
```

- Generic function bodies are **type-checked once at their definition site** and may only use methods and operators provided by their trait bounds; errors are reported where the generic is defined.
- Supported: trait bounds, lifetime parameters and bounds, `where` clauses, `+` combined bounds, `?Sized`, default methods, associated types and associated constants, blanket impls, `impl Trait` (argument position, return position, and trait method returns; also inside another type, `Option<impl Trait>`, `&impl Trait`, and as an associated type of one, `impl Iterator<Item = impl Trait>`, but as in Rust not in the parameters or result of a `Fn` bound or fn pointer, nor as an argument of another `impl Trait`), generic methods, default type parameters, const generics (`struct Matrix<const R: usize, const C: usize>` with integer, `bool`, or `char` parameters; generic const expressions such as `[T; N + 1]` are not yet supported), and higher-ranked bounds `for<'a>`.
- **Generic associated types** (same as Rust): `type Item<'a> where Self: 'a;`, also with type parameters, bounds and defaults. Specialization is not planned.
- **Closures and `Fn` traits** (same as Rust): `Fn`, `FnMut`, and `FnOnce`. Closures that only read captured bindings implement `Fn`; closures that mutate captured bindings implement `FnMut`; closures that move out of captured bindings only implement `FnOnce`. Erase concrete closure types with `&dyn Fn(A) -> B` or `Box<dyn FnMut(A) -> B>`. Function pointers `fn(A) -> B` hold non-capturing functions and closures.
- Full monomorphization: separate code is generated for each distinct set of concrete type arguments (same as Rust; see [mono.md](../mono.md)). Lifetimes are erased before monomorphization.

## 1.7 Expressions

Every block is an expression whose value is its trailing expression without a semicolon.

```fero
// Literals and constructors
Point { x: 1.0, y }                         // field shorthand
Point { x: 0.0, ..origin }                  // struct update syntax (unmentioned fields are moved or copied)
Shape::Rect(1.0, 2.0)
[1, 2, 3]   [0u8; 256]   (a, b)   ()
format_args!("({}, {})", p.x, p.y)          // lazy fmt::Arguments (see 1.13)

// Operators (precedence and associativity match Rust)
-x  !b  *p  &x  &mut x
a * b / c % d    a + b - c    a << 2 >> 1    a & b ^ c | d
a == b  a != b  a < b  a <= b  a > b  a >= b
a && b  a || b
x as u64
a..b  a..=b  ..b  a..  ..                   // ranges
x = y   x += 1   x -= 1   x *= 2   x /= 2   x %= 3   x &= m   x |= m   x ^= m   x <<= 1   x >>= 1
f()?                                        // error propagation
fut.await                                   // await a Future (async contexts only, see 1.11)

// Access
p.x   t.0   v[i]   s[1..3]   obj.method(a)   Type::assoc(a)   crate::path::func()

// Control flow (all are expressions)
let y = if x > 0 { 1 } else { -1 };
let z = match shape { Shape::Circle { r } => r, _ => 0.0 };
let w = loop { if done() { break 42; } };
'outer: for i in 0..10 { for j in 0..10 { if j == i { continue 'outer; } } }
while n > 0 { n -= 1; }
for (i, x) in v.iter().enumerate() { ... }
for x in &mut v { *x += 1; }                // exclusive borrow of each element
for s in names { ... }                      // moves each element out of names
if let Some(x) = opt { ... } else { ... }
while let Some(x) = stack.pop() { ... }
let Some(x) = opt else { return; };         // let-else
if let Some(x) = a && let Ok(y) = f(x) && y > 0 { ... }   // let chains (Rust 2024), also valid in while

// Closures
let add = |a: i32, b: i32| -> i32 { a + b };
let inc = |x| x + 1;
let print_it = || println!("{s}");          // borrows s
let push_it = || v.push(1);                 // exclusively borrows v (FnMut)
let owned = move || consume(s);             // moves s into closure (FnOnce)

// Async
let f = async { fetch(url).await };         // async block implementing Future
let g = async move { use_it(s).await };     // move capture

// unsafe
let b = unsafe { *raw_ptr };
```

- **Closure capture** (matching Rust 2021): captures individual disjoint paths (`a.b.c` rather than all of `a`) according to usage — shared borrow for reads, exclusive borrow for mutations, by value for moves. A `move` closure captures everything by value (copying `Copy` types). Closures sent across threads generally use `move` (`thread::spawn` requires `F: 'static + Send`).
- `?` works on `Result<T, E>`, `Option<T>`, `ControlFlow<B, C>`, `Poll<Result<T, E>>` and `Poll<Option<Result<T, E>>>`, converting errors via the `From` trait (same as Rust).
- Operator overloading uses traits in `std::ops` (`Add`, `Sub`, `Mul`, `Div`, `Rem`, `Neg`, `Not`, `BitAnd`, `BitOr`, `BitXor`, `Shl`, `Shr`, their `*Assign` counterparts, `Index`, and `IndexMut`) and `std::cmp` (`PartialEq`, `PartialOrd`). Binary operator traits take operands by value (same as Rust), so non-`Copy` operands are moved. Numbers and `bool` also take shared references as operands (`&a + &b`, `total += x` with `x: &i32`, `-&x`, `!&x`), as in Rust.
- `==` compares by value (via `PartialEq`); compare addresses with `std::ptr::eq(a, b)`.
- **`Deref` / `DerefMut`** (same as Rust): method resolution follows the `Deref` chain automatically, and deref coercions apply (`&String` coerces to `&str`; `&Vec<T>` and `&Box<[T]>` coerce to `&[T]`). Unsizing coercions are Rust's too: `&[T; N]` to `&[T]`, `Box<[T; N]>` to `Box<[T]>`, `&T`/`Box<T>` to `&dyn Trait`/`Box<dyn Trait>`, also for an argument whose type the expected result gives (`Some(&[1, 2, 3])` as an `Option<&[u8]>`).
- There are no `++`/`--` operators and no ternary operator.

## 1.8 Statements and Bindings

```fero
let x = 5;                  // immutable binding
let mut y: i64 = 0;         // mutable binding
let (a, b) = pair;          // destructuring (non-Copy parts of pair move into a, b)
let x = x * 2;              // shadowing is allowed
(a, b) = (b, a);            // destructuring assignment (same as Rust): tuples, arrays/slices, structs, tuple structs, nested, with _ and ..
P { x, y: v[i], .. } = p;   // targets may be variables, fields, indices, or *p; RHS is evaluated first, then assigned left to right
let _guard = lock.lock().unwrap();   // dropped at end of scope (unlocks here)
let _ = f();                // _ does not bind: the result of f() is dropped at the end of this statement
```

- Statements end with `;`; `if`, `match`, `loop`, `for`, `while`, and block statements may omit the trailing semicolon.
- Reassigning a variable drops its previous value first.
- Variables are dropped at the end of their enclosing block in reverse declaration order (see 1.3). `let _x = ...` binds and holds the value until scope exit; `let _ = ...` does not bind and drops immediately.
- Variables must be initialized before use (`let x; if c { x = 1 } else { x = 2 }` is valid).

## 1.9 Pattern Matching

```fero
match v {
    0 => ...,                               // literal
    1 | 2 | 3 => ...,                       // or-pattern
    4..=9 => ...,                           // inclusive range
    n @ 10..=99 => ...,                     // binding + subpattern
    n if n < 0 => ...,                      // guard
    _ => ...,                               // wildcard
}
match p {
    Point { x: 0.0, y } => ...,             // struct pattern with field shorthand
    Point { x, .. } => ...,                 // ignore remaining fields
}
match &shape {                              // matching a reference: bindings become references (match ergonomics)
    Shape::Circle { r } => ...,             // r: &f64
    Shape::Rect(w, h) => ...,
    Shape::Empty => ...,
}
match t { (0, _) => ..., (x, y) => ... }
match s { [] => ..., [first, .., last] => ..., [x] => ... }   // slice patterns
match opt { Some(ref name) => ..., None => ... }   // ref: borrow instead of moving
match name { "admin" => ..., _ => ... }     // string literal pattern
```

- `match` must be exhaustive; the compiler performs exhaustiveness checking and emits an `unreachable pattern` warning for arms already covered by earlier arms (non-fatal, same as Rust). As in Rust, variants that cannot hold a value (a field of type `!`, an empty enum such as `Infallible`, or a struct, tuple or array containing one) need no arm when the value is not behind a reference: `let Ok(v) = r;` is irrefutable for `r: Result<T, Infallible>`, and an arm for such a variant is still allowed. Guarded arms do not count toward coverage; an or-pattern only warns if all of its alternatives are unreachable. Warnings inside `std` are suppressed; cached builds still replay warnings.
- **Binding modes** (matching Rust 2021): matching by value moves or copies matched parts (making moved parts unavailable in the original value); matching a reference automatically turns bindings into `&` or `&mut` references (match ergonomics); `ref` and `ref mut` borrow explicitly.
- A pattern is tested whole before anything it binds is moved. With `a | b if guard`, the guard is run for each alternative that matches, until it is true. A pattern may name a constant, an associated one too (`i32::MAX`, `Flag::A`), and compares with its value; `T::MAX` of a type parameter is not allowed.
- A constant in a pattern compares as `derive(PartialEq)` does, so every struct or enum in its type derives it (same as Rust).
- Patterns may be used in `let`, function parameters, `if let`, `while let`, `let-else`, and `for`.
- `matches!(expr, pat)` and `matches!(expr, pat if guard)` are available in the prelude.

## 1.10 Crates, Modules, and Imports (Same as Rust)

```text
myapp/
  fero.toml              # [package] name = "myapp"; [dependencies] ... (required)
  fero.lock              # resolved versions and git commits (written by fero)
  target/                # build output (fero build writes to target/myapp)
  src/
    main.fr              # binary crate root for myapp
    lib.fr               # library crate root (may coexist with binaries in the same package)
    bin/
      tool.fr            # additional binary tool (or bin/tool/main.fr)
    parser.fr            # mod parser;
    parser/
      lexer.fr           # mod lexer; inside parser.fr
      ast.fr
  tests/
    cli.fr               # integration test: compiled as its own crate, can `use` the package library
```

```fero
mod parser;                                 // declare submodule
mod tests { use super::*; #[test] fn t() { ... } }   // inline module

use std::fmt::{self, Display};
use crate::parser::{Parser, Token as Tok};
use super::util::*;                         // glob import
pub use crate::parser::Ast;                 // re-export
```

- **A crate is the compilation unit**, as well as the boundary for orphan rules and `pub(crate)`. Crates cannot have cyclic dependencies, while modules within a crate may reference one another freely.
- File lookup matches Rust: `mod foo;` loads `foo.fr` or `foo/mod.fr`. Unlike in Rust, a file is one module: a second `mod` naming the same file (with `#[path]`) is an error.
- An import of a module by `crate`, `self` or `super` alone needs a name: `use crate as root;`, `use super::{self as up};` (`use crate;` is an error, as in Rust).
- Paths start with `crate::`, `self::`, `super::`, an external crate name, or `std::`. Leading `::name::...` (matching Rust 2018) resolves from the root of crate `name` (a dependency, `std`, or the current crate) without being shadowed by local modules or imports; derive macro output must reference external crates this way (see [derive.md](../derive.md)).
- **Conditional compilation**: `#[cfg(target_os = "windows")]` applies to items and `mod` declarations; `#![cfg(...)]` at the top of a file applies to the entire module. Supported predicates: `target_os`, `target_arch`, `target_family`, `target_pointer_width` (`"64"`), `target_endian` (`"little"`), `unix`, `windows`, `test`, `feature = "..."` (the features enabled for the package, see [packages.md](../packages.md)), `true` and `false`, combined with `all(...)`, `any(...)` and `not(...)` (because there is only one build mode, `debug_assertions` does not exist — see 1.2). `#[cfg_attr(predicate, a, b(..))]` stands for the attributes `a` and `b(..)` where the predicate holds and for nothing elsewhere, wherever an attribute may be, `#![cfg_attr(...)]` at the top of a file included (same as Rust).
- **Dependencies** are declared under `[dependencies]` in `fero.toml` (Cargo syntax) as either a local path or a git repository tag/revision (omitting both `tag` and `rev` tracks the default branch):

  ```toml
  [dependencies]
  foo = { path = "../foo" }
  bar = { git = "https://github.com/x/bar", tag = "v1.2.0" }
  ```

  - The table key is the crate name used in code (`use bar::...`) and may differ from the dependency's own package name. Dependencies must be library crates (`src/lib.fr`). Transitive dependencies are loaded recursively from each dependency's `fero.toml`, with paths resolved relative to the declaring crate.
  - Dependencies are compiled from source alongside the program (as in Go); there are no precompiled binary libraries.
  - Multiple versions of the same repository may coexist in one build (as in Cargo): each is a distinct crate with distinct types; diagnostics disambiguate additional versions as `bar@v1.3.0`.
  - Resolved git commits are recorded in `fero.lock` at the project (or workspace) root so moving tags do not alter builds; `fero update` re-resolves all tags. Commit it to version control for a program. A library may leave it out: the `fero.lock` of a dependency is not used.
  - Dependencies may specify `{ workspace = true }` to inherit from `[workspace.dependencies]` (see below). A string (`foo = "1.0"`, or `{ version = "1.0" }`) is a version requirement of a crate in the registry.
  - `[dev-dependencies]` (same syntax as Cargo) are available only to tests — unit tests (`#[test]`, `#[cfg(test)]`), integration tests under `tests/`, doctests, and benchmarks. `fero build` and `fero run` neither read nor fetch them, and non-test code cannot import them. A dev-dependency may depend back on the current package (for test-helper crates), in which case unit tests compile a separate copy of the package while the dev-dependency uses the regular build.
  - `fero build` and `fero test` automatically fetch missing git dependencies (requiring `git` on `PATH`), caching checkouts under `<cache>/pkg/` (or `FERO_PKG`) shared across all projects. The language server uses only already-fetched checkouts.
- **Packages** (Cargo layout):
  - A package is a directory containing `fero.toml` with a required `[package] name` (letters, digits, `_`, `-`, not starting with a digit or `-`; `-` becomes `_` in code). `fero` searches upward from the current (or specified) directory for the nearest `fero.toml`.
  - `[package]` also supports `version`, `description`, `authors` (array of strings), `license`, `repository`, and `homepage`. Code reads them via `std::build::package_name()`, `package_version()`, `package_description()`, `package_authors()` (joined with `", "`), `package_license()`, `package_repository()`, and `package_homepage()`, reflecting the calling crate's package (like Cargo's `CARGO_PKG_*`). External build variables are passed via `fero build --var name=value` (also supported by `run` and `test`) and read with `std::build::var("name") -> Option<&str>` (literal key, like Go's `-ldflags -X`). These are compile-time constants; changing metadata or `--var` values recompiles the crates that reference them.
  - Standalone `.fr` files do not require `fero.toml` and can be built, run, or tested directly with `fero build x.fr`, `fero run x.fr`, or `fero test x.fr`, though they cannot declare dependencies.
  - A package may contain one library (`src/lib.fr`) and any number of binaries (Cargo auto-discovery): `src/main.fr` produces a binary named after the package, and `src/bin/<name>.fr` or `src/bin/<name>/main.fr` produces binary `<name>`. Each library and binary is a separate crate; when a library exists, every binary in the package depends on it under the package name (`-` replaced by `_`). Other packages depending on this package link against its library; binary-only packages cannot be dependencies.
  - `fero new <name>` / `fero init` (`--lib` for a library, `--vcs none` to skip git) scaffolds `fero.toml`, `src/main.fr` (or `src/lib.fr`), and `.gitignore`, running `git init` when not already inside a git repository.
  - `fero build` writes binaries to `target/<name>` at the project root (`-o` overrides the output path; `--bin <name>` builds a single binary) and type-checks library crates. When building multiple targets (workspace members or multiple binaries), shared crates are compiled once first, then targets build in parallel (`-j N`, defaulting to CPU count) with diagnostics printed in target order.
  - `fero run [-- args]` builds and runs a binary (requiring `--bin <name>` when a package has multiple binaries).
  - `fero test` runs unit tests (`#[test]`) for the library and each binary (`--bin <name>` filters to one binary), integration tests in `tests/*.fr`, and library doctests. Each integration test file is its own crate with access to package dependencies and the package library, and receives each binary's path via `FERO_BIN_EXE_<name>` (like Cargo's `CARGO_BIN_EXE_`). Passing explicit paths (`fero test a.fr b.fr dir ...`, with an optional trailing filter string) runs each path in parallel (`-j N`) and prints results in argument order; `-timeout <dur>` (default `10m`, `0` disables) kills timed-out test binaries. Test binaries share the build cache. Within a test binary, `#[test]` functions run in parallel (`fero test -- --test-threads=N`, defaulting to CPU count), capturing output and panic messages unless a test fails or `-- --nocapture` is passed.
- **Workspaces** (Cargo-style): root `fero.toml` declares `[workspace]`:

  ```toml
  [workspace]
  members = ["app", "crates/*"]      # * matches any characters within a single path segment
  exclude = ["crates/old"]
  default-members = ["app"]          # processed at root when -p is omitted (defaults to all members)

  [workspace.dependencies]
  regex2 = { git = "https://github.com/x/regex2", tag = "v1.2.0" }
  util = { path = "crates/util" }    # relative to workspace root

  [workspace.package]                # package metadata inheritable by members
  version = "2.1.0"
  authors = ["Fero"]
  ```

  - Member `fero.toml` files write `regex2 = { workspace = true }` so versions are defined once at the root.
  - Member `[package]` fields may inherit from `[workspace.package]` via `version.workspace = true` (or `version = { workspace = true }`), and similarly for `description`, `authors`, `license`, `repository`, and `homepage` (`name` cannot be inherited). `std::build::package_version()` etc. return the inherited values.
  - The workspace shares a single `fero.lock` and `target/` directory at the workspace root.
  - Running `fero build` or `fero test` at the workspace root processes `default-members` (or all members if unset), and `-p <name>` selects any member; running inside a member directory operates on that member.
  - The root `fero.toml` may contain only `[workspace]` (virtual workspace) or both `[workspace]` and `[package]`.
  - A crate located under a workspace that is neither in `members` nor in `exclude` is an error; `fero new` inside a workspace automatically adds the new crate to `members`.
  - When a git dependency's repository is itself a workspace, Fero selects the member matching the dependency key name (as in Cargo).
- **Compile-speed parallelism** (crates are coarser than Go packages, so compilation is also parallelized within each crate):
  - All files in a crate are parsed in parallel.
  - Item signatures are collected first, then function bodies are type-checked in parallel.
  - Backend code generation runs in parallel per function.
  - Within a crate, unchanged functions keep their compiled code (docs/crates.md, Function-Level Reuse).

## 1.11 Concurrency and Async

**OS Threads** (same as Rust):

```fero
use std::{sync::{mpsc, Arc, Mutex}, thread};

let h = thread::spawn(move || heavy(42));   // OS thread; h: JoinHandle<i32>
let r = h.join().unwrap();                  // wait and get return value (Err if panicked)

let counter = Arc::new(Mutex::new(0));
let c = Arc::clone(&counter);
thread::spawn(move || { *c.lock().unwrap() += 1; });   // unlocked when guard drops

let (tx, rx) = mpsc::channel::<String>();   // unbounded; mpsc::sync_channel(n) is bounded
let tx2 = tx.clone();
thread::spawn(move || tx2.send("hi".to_string()).unwrap());
drop(tx);                                   // channel closes once all Senders drop
for msg in rx { println!("{msg}"); }

thread::scope(|s| {                         // scoped threads may borrow local variables
    s.spawn(|| sum(&data[..half]));
    s.spawn(|| sum(&data[half..]));
});
```

- `thread::spawn` requires `F: FnOnce() -> T + Send + 'static` and `T: Send + 'static`; `thread::scope` allows threads to borrow local stack data and joins them all before the scope exits.
- **Data races are prevented at compile time**: cross-thread sharing requires `Sync` (`&T`), and transferring ownership requires `Send`. `Rc`, `Cell`, `RefCell`, and raw pointers are neither `Send` nor `Sync`; use `Arc`, `Mutex`, `RwLock`, and atomics across threads.
- Synchronization primitives (same as Rust): `Mutex<T>`, `RwLock<T>` (`lock()` returns an RAII guard; poisoning returns `Err` if a holder panics), `Condvar`, `Barrier`, `Once`, `OnceLock`, `LazyLock`, `atomic`, and `mpsc` (cloneable `Sender`, single `Receiver`; closes when all senders drop).
- **Thread panics are isolated**: a panic terminates only that thread (`join()` returns `Err`); a panic on the main thread terminates the process with exit code 101 (same as Rust).
- OS threads only, with no runtime scheduler; async multiplexing uses the contextual `select { ... }` expression (`select {` is special only in expression position and remains a regular identifier elsewhere).

**Async** (matching Rust's `async`/`.await`):

```fero
use std::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task,
};

async fn handle(mut s: TcpStream) -> std::io::Result<()> {
    let mut buf = [0u8; 1024];
    let n = s.read(&mut buf).await?;
    s.write_all(&buf[..n]).await
}

async fn main() -> std::io::Result<()> {
    let l = TcpListener::bind("127.0.0.1:8080").await?;
    loop {
        let (s, _) = l.accept().await?;
        task::spawn(handle(s));             // run concurrently without awaiting
    }
}
```

- `async fn f() -> T` has signature `fn f() -> impl Future<Output = T>`; `async { .. }` and `async move { .. }` produce futures. `.await` is valid only inside `async` functions and blocks and awaits any `IntoFuture`.
- `async fn main()` (returning any `std::process::Termination`, such as `()`, `ExitCode`, or `Result<T, E>`) and `#[test] async fn` are natively supported, driven on `std`'s built-in async executor without needing a proc macro or manual `task::block_on` wrapper.
- Futures are lazy: they do nothing until polled. The compiler lowers `async` bodies into state machines storing locals live across `.await` points; once polled, a state machine cannot move in memory (`Pin`).
- `std::future`: `Future`, `IntoFuture`, `ready`, `pending`, `poll_fn`; `std::task`: `Context`, `Poll`, `Waker`, `RawWaker`, `Wake`; `std::pin`: `Pin` and the function form `pin::pin`.
- **`std` includes a minimal async executor** (unlike Rust, which relies on external runtimes such as tokio):
  - `task::block_on(fut)`: drives `fut` to completion on the current thread and returns its output, starting the executor lazily on first use.
  - `task::spawn(fut)`: spawns a `Future + Send + 'static` onto the executor's worker pool, returning a `JoinHandle` (which itself implements `Future`). `task::spawn_blocking(f)` offloads blocking work to a dedicated thread pool.
  - Multi-threaded work-stealing scheduler defaulting to CPU count workers (overridable via `FERO_WORKERS`), backed by epoll (Linux), kqueue (macOS), and IOCP (Windows).
  - Async I/O (see [async.md](../async.md)): `std::net` (`TcpListener`, `TcpStream`, `UdpSocket`, modeled on `tokio::net`), `std::process` (`Command`, modeled on `tokio::process`), and `io::stdin()` are async-only; `std::time::{sleep, timeout, interval}` are async; `std::fs`, stdout, and stderr are synchronous (same as Rust); `AsyncRead`/`AsyncWrite` match tokio.
  - Combinators:
    - Native `select { ... }` expression (inside `async` only): supports `pat = fut => body`, `fut => body` (shorthand for `_ = fut => body`), `, if cond` preconditions (all guards are evaluated before any future; a false guard disables the branch without constructing its future), refutable patterns (a non-matching output disables the branch), and an optional `else => body` (runs if all branches are disabled; panics if omitted). Defaults to a random starting branch to prevent starvation, pins futures on the stack with zero heap allocation and no `Unpin` requirement, and drops all losing futures before running the winning arm. To reuse a future across loop iterations, pass `&mut fut` directly for `Unpin` futures, or pin non-`Unpin` futures with `std::pin::pin(fut)` first.
    - Function combinators (`std::future`): `future::join(a, b)`, `join3`, `join_all(iter)`, and `future::select(a, b)` (requires `Unpin`, returning `Either` with the winner's output and the remaining future).
- Traits support `async fn` methods (matching Rust 1.75).

## 1.12 Error Handling and Panics

- Recoverable errors use `Result<T, E>` and `?`; `Option<T>` and `std::ops::ControlFlow<B, C>` also support `?`.
- `panic!("bad value {}", x)` has type `!`. By default it **unwinds** the current thread's stack (same as Rust), dropping live values frame by frame; if uncaught, it prints a blank line, `thread 'name' (id) panicked at file:line:col:` (id: the operating system's thread id) and the message on the standard error, as Rust does; with `RUST_BACKTRACE` unset or `0`, the first panic adds Rust's note about it, otherwise each prints `stack backtrace:` and its frames (return addresses, and the functions' names where the dynamic linker knows them; on Windows and wasm, none). It then exits the thread (or exits the process with code 101 on the main thread).
- Catch panics with `std::panic::catch_unwind(f)` (`f: FnOnce() -> R + UnwindSafe`), returning `Result<R, PanicPayload>`; rethrow with `resume_unwind(payload)`.
- **`panic = "abort"`**: set `panic = "abort"` under `[profile]` in `fero.toml` to print the message and abort immediately without unwinding or running destructors (same as Rust), reducing binary size.
- A panic during `Drop` while already unwinding aborts the process (same as Rust). Panics cannot unwind across an `extern "C"` boundary and abort there.
- Out-of-bounds indexing, division by zero, integer overflow (when `-d overflow` is enabled), failed `unwrap()`, and conflicting `RefCell` mutable borrows all panic.

## 1.13 Formatting Macros (Matching Rust `std::fmt`)

```fero
let name = "fero";
let s: String = format!("hello {name}!");
let t = format!("sum = {}, first = {}", a + b, v[0]);
let d = format!("{point:?}");                        // Debug
let p = format!("{point:#?}");                       // pretty multi-line Debug
let h = format!("{point:x?} {point:#X?}");           // hexadecimal Debug
let f = format!("{pi:.3} {n:>8} {n:08} {n:x} {n:#b} {:p}", &n); // precision, alignment, zero-pad, radix, pointer
let dyn_w = format!("{:>w$.p$}", "hello");           // dynamic width and precision (N$ / name$ / .*)
let esc = format!("literal {{}} = {}", 1);           // escaped braces
```

- The compiler built-in macro `format_args!` (`#[builtin_macro]`) parses and validates format strings at compile time according to the full Rust `std::fmt` specification and expands to a lazy `fmt::Arguments<'a>`.
- Derive macros construct `Code` using the compiler built-in macro `std::macros::quote! { ... #ident ... }`.
- `format_args!` returns a lazy `fmt::Arguments<'a>`: each argument expression is evaluated **once** in source order when constructed and borrowed (not moved), with actual formatting deferred until written.
- `format!`, `write!`, `writeln!`, `print!`, `println!`, `eprint!`, `eprintln!`, `panic!`, `assert*!`, `todo!`, `unreachable!`, `unimplemented!`, and `log*!` are ordinary `macro_rules!` built on `format_args!`.

**Format specifier traits** (same as Rust):

| Specifier | Trait | Built-in derive |
|---|---|---|
| `{}` | `fmt::Display` | None (manual impl) |
| `{:?}` / `{:#?}` / `{:x?}` / `{:X?}` | `fmt::Debug` | `#[derive(Debug)]` |
| `{:x}` / `{:X}` | `fmt::LowerHex` / `fmt::UpperHex` | None |
| `{:o}` / `{:b}` | `fmt::Octal` / `fmt::Binary` | None |
| `{:p}` / `{:#p}` | `fmt::Pointer` | None (built in for pointers/references/smart pointers) |
| `{:e}` / `{:E}` | `fmt::LowerExp` / `fmt::UpperExp` | None |

- Format strings are validated at compile time (unknown specifiers, extra/missing arguments, unclosed braces, positional arguments after named arguments, etc. are compile errors).
- Any type implementing `Display` automatically implements `ToString` via a blanket impl.

**Implementing formatting for custom types**:

```fero
use std::fmt::{self, Display, Debug, Formatter};

struct Point { x: f64, y: f64 }

impl Display for Point {
    fn fmt(&self, f: &mut Formatter) -> fmt::Result {
        write!(f, "({}, {})", self.x, self.y)
    }
}

impl Debug for Point {
    fn fmt(&self, f: &mut Formatter) -> fmt::Result {
        f.debug_struct("Point").field("x", &self.x).field("y", &self.y).finish()
    }
}

struct Name(String);
impl Display for Name {
    fn fmt(&self, f: &mut Formatter) -> fmt::Result {
        f.pad(&self.0)                     // respects {:>10}, {:*^10}, etc.
    }
}

let p = Point { x: 1.0, y: 2.0 };
println!("p = {p}, debug = {p:?}");
let s: String = p.to_string();
```

`Formatter` API (matching Rust names and signatures):
- Writing: `write_fmt(Arguments)`, `write_str(&str)`; the `fmt::Write` trait additionally provides `write_char(char)`.
- Inspecting flags: `width()`, `precision()`, `align()`, `fill()`, `alternate()` (`#`), `sign_plus()`, `sign_minus()`, `sign_aware_zero_pad()`, `debug_lower_hex()`, `debug_upper_hex()`.
- Applying padding: `pad(&str)`, `pad_integral(..)`.
- Debug helpers: `debug_struct`, `debug_tuple`, `debug_list`, `debug_set`, `debug_map`.
- `fmt::Result` is `Result<(), fmt::Error>` and works with `?`.

## 1.14 Standard Library: Mirroring Rust `std`

There are no separate `core` and `alloc` crates — only a single `std` crate containing everything from `core`, `alloc`, and `std` under the same module paths. There is no runtime: programs start directly from the OS entry point, setting up only command-line arguments and panic handling before calling `main`.

**Design rules**:

1. **Mirror Rust `std`**: Module paths, type names, trait names, method names, parameter orders, return types, and lifetimes match Rust (e.g. `Option::ok_or`, `Vec::extend_from_slice`, `str::split_whitespace`, `HashMap::entry`, `Mutex::lock`). APIs documented in Rust `std` work the same way in Fero.
2. **Module-scoped declarative macros (`macro_rules!`)**:
   - Fero supports `macro_rules!` with the same module scoping and visibility modifiers as functions (`macro_rules!`, `pub macro_rules!`, `pub(crate) macro_rules!`, `pub(super) macro_rules!`), imported and re-exported with ordinary `use` / `pub use` (without Rust's `#[macro_export]` crate-root hoisting).
   - Expansion follows Rust: mixed-site hygiene (local variables and labels a template introduces are distinct from the caller's, and a template sees the locals in scope where its macro is defined; items, fields, methods and paths resolve at the call site), an `expr` or negative `literal` fragment is spliced as one operand (in invisible delimiters), and `stringify!` prints tokens with rustc's spacing. This holds across crates: `$crate` is the crate that defines the macro, whatever the caller calls it and even if it reaches the macro through another crate.
   - Fragments are Rust's (`pat_param` and `expr_2021` too). What is wrong with a macro's own patterns and templates (an unknown fragment, a name bound twice, a repetition that matches nothing, `$()*`) is an error at its definition, called or not. A fragment's follow set is not checked, and where rustc reports a local ambiguity (`$($a:ident)* $b:ident`) Fero takes the split that matches.
   - Standard library macros match Rust (internal helpers like `io::_print`, `io::_eprint`, `panic::_panic_fmt`, and `macros::_quote` are marked `#[doc(hidden)]`):
     - `std::fmt::{format_args!, format!, write!, writeln!}` (plus `fmt::format(Arguments) -> String`)
     - `std::io::{print!, println!, eprint!, eprintln!, dbg!}`
     - `std::panic::{panic!, assert!, assert_eq!, assert_ne!, debug_assert!, debug_assert_eq!, debug_assert_ne!, assert_matches!, debug_assert_matches!, todo!, unimplemented!, unreachable!}` (supporting format strings, lazy evaluation, and `#[track_caller]`)
     - `std::vec::vec!`, `std::matches!`, `std::macros::quote!`, `std::mem::offset_of!`, `std::task::ready!`, `std::ptr::{addr_of!, addr_of_mut!}`
     - `std::{concat!, stringify!, line!, column!, file!, module_path!, cfg!, cfg_select!, compile_error!, include_str!, include_bytes!}`, which the compiler expands itself (the last two to literals of a file's contents, see [packages.md](../packages.md)). A macro in an argument of `concat!`, `compile_error!` or `include_*!`, or in the place of a format string (`println!(concat!("{}", "\n"), x)`), is expanded first. `line!`, `column!` and `file!` give the place of the outermost macro call they come from. `cfg_select!` may stand for an expression, statements, items, a type or a pattern.
     - `std::pin::pin!`, which calls a hidden intrinsic of `std`.
   - Common macros (`format!`, `format_args!`, `write!`, `writeln!`, `vec!`, `matches!`, `assert*!`, `panic!`, `todo!`, `unimplemented!`, `unreachable!`, `print*!`, `dbg!`, `stringify!` and the group the compiler expands, but not `assert_matches!`, as in Rust) are in the prelude, where a macro a module defines or imports under the same name goes before them; submodule macros (`std::macros::quote!`, etc.) are imported by module path.
3. **Minimal `std` + official crate ecosystem**: `std` stays minimal—core collections, OS/file I/O, browser JS/Wasm bindings (`std::js`), and a built-in async executor with async networking/process I/O (see 1.11). Higher-level libraries (`http`, `tls`, `json`, `toml`, `regex`, `log`, `cli`, `csv`, `compress`, `crypto`, `base64`, `hex`, `chrono`, `rand`, `url`, `serde`, `term`, `zip`, `semver`, `markdown`, ...) are distributed as official crates under [fero-crates](https://github.com/fero-crates) and published on the [Fero Registry](https://fero-lang.github.io/registry/) (see [std-diff.md](std-diff.md) Section 6).
4. **Metaprogramming** uses derive macros (`#[derive(...)]`, see [derive.md](../derive.md)) and attribute macros (see [macros.md](../macros.md)), with no runtime reflection. Serialization is provided by the official `serde` crate, on which `json`, `toml`, and `csv` are built.
5. **Every deviation from Rust** is documented in [std-diff.md](std-diff.md).
6. **Bound style follows Rust `std` conventions**: a single bound on a type parameter is written inline (`fn max<T: Ord>`, `I: IntoIterator<Item = T>`); when any parameter has multiple bounds (`T: Hash + Eq`) or references another parameter of the same item (`A: PartialEq<B>`), all bounds on that function or impl are placed in a `where` clause.
- **Allocation**: `std::alloc` (`GlobalAlloc`, `Layout`), defaulting to system `malloc`/`free` (`HeapAlloc` on Windows), replaceable with `#[global_allocator]` (same as Rust). Allocation failure calls `handle_alloc_error` and aborts.
- Compiler intrinsics live in `std::intrinsics` and are internal to `std`.

## 1.15 Attributes

| Attribute | Purpose |
|---|---|
| `#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]` | Built-in compiler derives (same as Rust); `FromAttrs` (`std::macros`), `Serialize`/`Deserialize` (official `serde` crate), and user derive macros must be imported with `use` |
| `#[derive_macro(Name, attrs = [ns, ...])]` | Defines a derive macro `Name` from a `pub fn(&std::macros::TypeInfo) -> Result<Code, Error>` in a library crate (see [derive.md](../derive.md)) |
| `#[test]`, `#[bench]` | Compiled only under `fero test` / `fero bench`; `fero test` sets `FERO` to the path of the `fero` executable (like Cargo's `CARGO`) |
| `#[should_panic]`, `#[should_panic(expected = "...")]` | Asserts that a test panics (same as Rust) |
| `#[ignore]`, `#[ignore = "reason"]` | Skips a test by default (same as Rust); `fero test -- --ignored` runs only ignored tests, `-- --include-ignored` runs all |
| `#[cfg(...)]`, `#![cfg(...)]` | Conditional compilation |
| `#[inline]`, `#[inline(never)]`, `#[cold]` | Inlining hints |
| `#[track_caller]` | Implicitly passes the caller's source location |
| `#[path = "file"]` (on `mod name;`) | Overrides the module file path (same as Rust); a `$OUT_DIR/` prefix resolves inside the package's build-script output directory |
| `#[repr(C)]`, `#[repr(u8)]`, `#[repr(transparent)]` | Memory layout control |
| `#[global_allocator]` | Placed on a `static` implementing `GlobalAlloc` to replace the global allocator (same as Rust) |
| `#[link(name = "...", kind = "...")]` | Specifies which dynamic library provides an `extern` block's symbols (see 1.16) |
| `#[export_name = "..."]`, `#[no_mangle]` | Controls exported symbol names |
| `#[link_name = "..."]` | Symbol name used at link time for an `extern "C"` function (same as Rust) |
| `#[intrinsic]` | Declares a compiler-implemented function (bodyless); internal to `std` |
| `#[deprecated]` (`(since = "..", note = "..")` or `= ".."`: uses are warned of by the lint `deprecated`), `#[allow(...)]`, `#[warn(...)]`, `#[deny(...)]`, `#[must_use]` | Diagnostics and lints |

Attributes go on items (also those in a function's body), struct fields and enum variants. Unlike in Rust, statements, expressions, match arms and parameters take none; for conditional code in a body, put `#[cfg(...)]` on two versions of a function or constant, or use `cfg!(...)` (a `bool`; both branches are compiled) and `cfg_select! { predicate => { ... } _ => { ... } }` (only the code chosen is). `#[non_exhaustive]` on a struct, an enum or a variant works as in Rust: other crates cannot build such a struct or variant, need `..` in its patterns, and need a `_` arm to match such an enum.

## 1.16 `unsafe` and FFI

- `unsafe fn`, `unsafe { }`, `unsafe impl`, and `unsafe trait` match Rust; unsafe operations inside an `unsafe fn` belong in an explicit `unsafe { }` block too (without one the lint `unsafe_op_in_unsafe_fn` warns, matching Rust 2024).
- Unsafe operations: dereferencing raw pointers, calling `unsafe fn`, reading/writing `static mut`, reading `union` fields, and implementing `unsafe trait`.
- `&raw const place` and `&raw mut place` make a raw pointer to a place without a reference to it, as in Rust: to a field of a `#[repr(packed)]` struct, to memory not initialized yet, and to a `static mut` or `union` field without `unsafe`. `raw` is a name anywhere else.
- Raw pointers `*const T` / `*mut T` expose Rust's methods (`add`, `offset`, `read`, `write`, `copy_to`, `as_ref`, etc.), along with `std::ptr` and `std::mem` (`MaybeUninit`, `ManuallyDrop`, `transmute`, `size_of`, `align_of`).
- `extern "C"` functions follow the platform C ABI. Valid FFI parameter types are primitives, raw pointers, `#[repr(C)]` structs and unions, `Option<&T>`, and `Option<extern "C" fn>`.
- **Dynamic libraries only — no foreign object code**: static libraries and C object files are not supported (`kind = "static"` is an error). As a result, Fero needs neither a C compiler nor a system linker; its built-in linker cross-links executables for any target from any host:
  - An `extern` block without `#[link]` resolves against the system C library: `libSystem` on macOS, `libc`/`libm`/`libpthread` on Linux, and `kernel32.dll` (capitalized names) or `ucrtbase.dll` (others) on Windows.
  - `#[link(name = "z")]` (`kind` defaults to `"dylib"`): the linker records the library name and emits dynamic imports without needing the library binary at link time (like Rust's `kind = "raw-dylib"`). Library names map to `/usr/lib/libz.dylib` (macOS), `libz.so` (Linux), and `z.dll` (Windows); paths or names already containing `.so` or `.dll` are used verbatim.
  - `#[link(name = "CoreFoundation", kind = "framework")]`: links a macOS framework.
- C functions execute directly on the current OS thread (no runtime, no stack switching). C code may call back into Fero `extern "C" fn` functions freely; panics cannot unwind across a C stack frame and abort at the boundary.
- The caller is responsible for ensuring that any pointer passed to C remains valid for as long as C uses it (same as Rust).

## 1.17 Summary of Differences from Rust

Core semantics (ownership, borrowing, lifetimes, traits, generics, `async`, `unsafe`, and `std::fmt`) match Rust. The differences are:

| Area | Rust | Fero |
|---|---|---|
| Macros | `macro_rules!` (`#[macro_export]` hoisted to crate root), proc macros | Module-scoped `macro_rules!` (regular `pub`/`pub(crate)`/`pub(super)` visibility and `use` imports, no `#[macro_export]`), built-in `format_args!` and `quote!`, derive macros, and attribute macros (1.14) |
| Build mode | `debug` / `release` | Single build mode; integer overflow wraps by default (`-d overflow` enables checks) (1.2) |
| Linking | Static libraries, object files, dynamic libraries | Dynamic libraries only, built-in linker (1.16) |
| `std` | No executor; sync networking | Minimal `std` with built-in async executor and async I/O (1.11); higher-level libraries live in official crates on the Fero Registry (1.14) |
| Crates | `core`, `alloc`, `std` | Single `std` crate |
| Language features | Specialization (unstable) | No specialization |
| Syntax not supported | | Attributes on statements, expressions, match arms, parameters and generic parameters, and `#![...]` in a function (1.15); labeled blocks (`'a: { ... break 'a x }`); `if let` guards; bounds on associated types in place (`Iterator<Item: Copy>`); `use<...>` captures; `c"..."` literals; `safe fn` in `unsafe extern` blocks |

## 1.18 Complete Example

```fero
// src/main.fr
mod lexer;

use std::{sync::mpsc, thread};
use crate::lexer::{lex, Token};

fn main() {
    let src = "let x = 42 + y1".to_string();
    let (tx, rx) = mpsc::sync_channel::<Vec<Token>>(1);
    thread::spawn(move || {
        tx.send(lex(&src)).unwrap();
    });

    let tokens = rx.recv().unwrap();
    let idents: Vec<&str> = tokens
        .iter()
        .filter_map(|t| match t {
            Token::Ident(name) => Some(name.as_str()),
            _ => None,
        })
        .collect();
    println!("{} tokens, identifiers: {idents:?}", tokens.len());
}
```

```fero
// src/lexer.fr
#[derive(Debug, Clone, PartialEq)]
pub enum Token { Ident(String), Num(i64), Sym(char) }

pub fn lex(src: &str) -> Vec<Token> {
    let mut out = Vec::new();
    let mut chars = src.chars().peekable();
    while let Some(&c) = chars.peek() {
        match c {
            ' ' | '\n' => { chars.next(); }
            '0'..='9' => {
                let mut n = 0i64;
                while let Some(&d @ '0'..='9') = chars.peek() {
                    n = n * 10 + (d as i64 - '0' as i64);
                    chars.next();
                }
                out.push(Token::Num(n));
            }
            c if c.is_alphabetic() => {
                let mut s = String::new();
                while let Some(&a) = chars.peek() {
                    if !a.is_alphanumeric() { break; }
                    s.push(a);
                    chars.next();
                }
                out.push(Token::Ident(s));
            }
            _ => { out.push(Token::Sym(c)); chars.next(); }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lex_num() { assert_eq!(lex("42"), Vec::from([Token::Num(42)])); }
}
```
