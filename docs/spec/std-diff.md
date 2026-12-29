# Differences Between Fero `std` and Rust `std`

Fero's standard library (`lib/std`) mirrors Rust's `std`: module paths, type names, trait names, method names, signatures (including lifetimes), and `Drop` behavior all match Rust. This document records the deviations from Rust: the intentional ones, and in Section 5 what is not there yet. See [language.md](language.md) Section 1.14 for the design rules; any new deviation must be documented here first.

## 1. Uniform Adaptation Rules

| Rule | Rust | Fero | Rationale |
|---|---|---|---|
| Macros | `println!`, `panic!`, `assert_eq!`, `format!`, `format_args!`, `write!`, `vec!`, `matches!`, `include_str!`, `pin!`, `thread_local!`, `env!` | Formatting, printing, assertions, panicking, `dbg!`, `vec!`, `matches!`, `offset_of!`, `json!`, `quote!`, and `log*!` are provided as module-scoped `macro_rules!` (`format_args!`, `concat!`, `stringify!`, `line!`, `column!`, `file!`, `module_path!`, `cfg!`, `cfg_select!`, `compile_error!` and `quote!` are `#[builtin_macro]`); `env!` and `option_env!` are functions of `std::build` (Section 6); `include_str(path)`, `include_bytes(path)`, and `std::pin::pin(v)` are direct compiler built-in functions with no wrapper macros; `thread_local!` is the attribute `#[thread_local] static X: T = init;` | Module-scoped macros; avoid trivial 1-to-1 wrapper macros |
| Crates | `core`, `alloc`, `std` | Single `std` crate; items from `core` and `alloc` live at the same paths under `std` | Simplicity |

## 2. Added APIs

| API | Description |
|---|---|
| `include_str(path)`, `include_bytes(path)` | Equivalents of Rust's `include_str!` and `include_bytes!`, provided as compiler built-in functions in the prelude: take a string literal path relative to the calling file; `include_bytes` returns `&'static [u8]` (Rust returns `&'static [u8; N]`) |
| `std::pin::pin(v)` | Equivalent of Rust's `pin!` (compiler built-in function) |
| Async executor (`std::task::{block_on, spawn, spawn_blocking, JoinHandle}`), async I/O (`std::net`, `std::process`, `io::stdin`, `std::time` timers; see [async.md](../async.md)), `std::future::{join, select}` | Rust `std` does not bundle an executor ([language.md](language.md) Section 1.11); APIs mirror common tokio primitives (`spawn`, `spawn_blocking`, `JoinHandle`, `net::TcpListener`/`TcpStream`/`UdpSocket`, `time::sleep`/`timeout`/`interval`) |
| `Location::args()` | Source text of call-site arguments when the callee has `#[caller_args]`; otherwise `""` |
| `thread::cpu_count() -> usize` | Number of logical CPUs (equivalent to Go's `runtime.NumCPU`) |
| `std::bench::Bencher` | Used by `fero bench` (analogous to Rust's unstable `test::Bencher`): `iter(f)` |
| `std::any::type_name` | Same as Rust, except names omit module paths (`Vec<i32>` vs Rust's `alloc::vec::Vec<i32>`) |
| `std::js` (`js-wasm32` only) | Analogous to Go's `syscall/js`: `global()`, `Value`, and `Func::new` to expose Fero closures to JavaScript |
| `std::build` | Compile-time package metadata (`package_name`, `package_version`, etc.) and explicit CLI build variables (`std::build::var`, see Section 6) |

## 3. Behavioral Differences and Simplifications

| Item | Rust | Fero | Rationale |
|---|---|---|---|
| `f32` math functions | Calls `f32` libm routines | Converts to `f64`, computes, and rounds back to `f32` | Simplicity |
| `std::str::Pattern` | Unstable trait over an `unsafe trait Searcher` | One `unsafe trait Pattern` (`find_in`, `prefix_of`, `suffix_of`, `rfind_in`), which programs may implement; the `str` methods use the offsets it returns unchecked | No associated searcher types |
| `char` classification and case mapping | Tracks Unicode version per Rust release | Same rules, with tables pinned to Unicode 15.0 | Compact Unicode tables |
| `env::home_dir` | Falls back to `getpwuid_r` when `HOME` is unset | Checks `HOME` only (`USERPROFILE` on Windows) | Simplicity |
| `thread::Builder::spawn` | Returns `Err` if OS thread creation fails | Same as Rust | — |
| Blocking I/O | `std::process::Command`, `io::stdin`, and `std::net` are blocking | Async-only; synchronous `std::process` items are limited to `exit`, `abort`, `id`, and `ExitCode` (`Command`/`Child` are async); `std::fs`, stdout, and stderr remain synchronous, as in Rust | Network and process I/O are async-only |
| `sync::atomic` memory ordering | Uses the passed `Ordering` | All operations execute with `SeqCst` (stronger than requested, observationally valid) | Correctness first |
| `ffi::c_char` | `i8` or `u8`, by target | `u8` on every target | A C string's bytes are the same type everywhere |
| Descriptors, handles and sockets into async types | `From<OwnedFd> for TcpStream` (`TcpListener`, `UdpSocket`, `ChildStdin`, ...) | `TryFrom<OwnedFd>`, `TryFrom<OwnedHandle>`, `TryFrom<OwnedSocket>`: it is made non-blocking and registered with the reactor, which can fail. The other way (`From<TcpStream> for OwnedFd`) it is made blocking again, as is a `ChildStdout` made a `Stdio` (`TryFrom`) | Async-only types |
| `io::Stdin::lock`, `StdinLock` | Waits, blocking the thread | `lock()` is async (`stdin().lock().await`), and the lock reads with `AsyncRead` and `AsyncBufRead` | Stdin is async-only |
| `TcpListener::incoming`, `TcpStream::shutdown(Shutdown)` | An `Iterator`; `shutdown` | `Incoming::next` is async; the method is `shutdown_std(Shutdown)`, as `shutdown` is `AsyncWriteExt`'s | Networking is async-only |
| `backtrace::Backtrace` | Functions with files and lines | Functions only (`{:#}` adds addresses), without files and lines; the status is `Unsupported` on Windows and `js-wasm32` (see [traceback.md](../traceback.md)) | The runtime does not read the line tables |
| `panic::{UnwindSafe, RefUnwindSafe}` | Auto traits | Implemented for every type | Simplicity |
| Number of thread-local variables | Unlimited | One OS TLS key per `LocalKey`: up to ~512 on macOS, 128 on Windows (FLS) | Separate crate compilation without link-time TLS layout merging |
| `panic = "abort"` | `[profile.*]` in `Cargo.toml` | `[profile]` in `fero.toml` | Single build mode |

## 4. Networking (`std::net`)

Networking is async-only, so what only a blocking socket has (`set_nonblocking`, `set_read_timeout`, `connect_timeout`, ...) is not there: use `time::timeout`. The APIs are modeled after common `tokio::net` types (`TcpListener`, `TcpStream`, `UdpSocket`, `lookup_host`, etc.) built on `std`'s async executor and reactor.

## 5. Temporary Differences

| Rust | Fero (current) | Rationale |
|---|---|---|
| Platform extensions `std::os` | `os::fd`, `os::unix::{ffi, fs, io, process, thread}`, `os::windows::{ffi, fs, io, process}` and `os::macos::fs::FileTimesExt` are implemented. Not yet provided: `os::unix::net` (Unix domain sockets), `os::{macos, linux}::fs::MetadataExt`, `os::linux::net`, the `raw` and `prelude` modules | Not needed yet |
| Stable items of Rust 1.100 | Not yet provided: collections and boxes with an allocator of their own (`alloc::{Allocator, Global, AllocError}`, `new_in` and the other `*_in` functions, `allocator`); `ptr::fn_addr_eq`; `ffi::VaList`; `panic::Location::file_as_c_str`. Items Rust has deprecated (`hash::SipHasher`, `str::trim_left`, `mem::uninitialized`, ...) are left out | Not needed yet |

## 6. Official Ecosystem Crates (Extracted from `std`)

Higher-level libraries that previously lived in `std` are maintained as official crates under [github.com/fero-crates](https://github.com/fero-crates) and published on the [Fero Registry](https://fero-lang.github.io/registry/), keeping `std` minimal. Their APIs are modeled after widely used Rust crates (matching their signatures, lifetimes, and `Drop` semantics, following the rules in Section 1). `tls` and `http` sit on `std`'s async executor and provide async APIs only (matching `std::net` and `std::process`).

### `url` (`url` crate)

| Item | `url` crate | Fero | Rationale |
|---|---|---|---|
| Internationalized domain names | Converts to punycode via IDNA | Non-ASCII hostnames return `ParseError::IdnaError` | No IDNA tables |
| `url[Position::A..Position::B]` | Slices by `Position` range | `url.slice(Position::A, Position::B)` | Custom range types are not supported for `Index` |
| `socket_addrs` | Synchronous `fn` | `async fn` (uses async `net::lookup_host`), generic over `F: Fn() -> Option<u16>` | Network resolution is async-only |
| `percent_encoding::AsciiSet` | `&'static AsciiSet` constants | Passed and stored by value (`NON_ALPHANUMERIC`, `CONTROLS`); `add`/`remove`/`union`/`complement` are `const fn` | Set is only 16 bytes |
| `make_relative`, `from_file_path`, `to_file_path` | Present | Omitted | Not needed yet |

### `http` (types from `http`, client from `reqwest` async API, router from Go's `ServeMux`)

| Item | Reference | Fero | Rationale |
|---|---|---|---|
| Async model | `reqwest` provides both async and `blocking` | Async-only (`http::get`/`post`, `RequestBuilder::send`, `Response::bytes`/`text`/`json`, `Request::bytes`/`text`/`json`, `Server::bind`/`serve`, `Router::handle` are all `async fn`); handlers take `Request` by value and return `Future<Output = Response>` (supporting `async fn` handlers and `\|req\| async move {}`) | Networking is async-only |
| TLS | `reqwest` uses `native-tls` or `rustls` (TLS 1.2 and 1.3) | HTTPS uses the official `tls` crate (TLS 1.3 and 1.2); `ClientBuilder::add_root_certificate`, `tls_built_in_root_certs`, `danger_accept_invalid_certs`, and `danger_accept_invalid_hostnames` match `reqwest`; certificate type is `crypto::x509::Certificate` (re-exported as `http::Certificate`) | — |
| `HeaderMap` | Typed `HeaderName` keys and `HeaderValue` values | String keys and values: `get` returns `Option<&str>`, `get_all` returns `Vec<&str>`; names are case-insensitive, stored lowercase, preserving multiple values in insertion order | Simplicity |
| `Request<T>` / `Response<T>` | Generic over body type | Non-generic; body is `Body` (`Vec<u8>` or `Pin<Box<dyn AsyncRead + Send>>`); incoming bodies stream asynchronously from the connection | Simplicity |
| `Method` | `Method::GET` constants, etc. | Same (internally `Cow<'static, str>`, zero-allocation for standard methods; `Clone` rather than `Copy`) | — |
| Reading responses | `reqwest` `text()` / `bytes()` / `json()` | Same (async, takes `self` by value); `json::<T>()` uses the `json` crate (`T: DeserializeOwned`) | — |
| Building server responses | `tiny_http` `Response::from_string`, etc. | `Response::from_string`, `from_html`, `from_json(&x)`, `from_body`, `error(status, msg)` (like Go's `http.Error`), `redirect`; builder-style modifiers `with_status`, `with_header`, `with_body` | `text`/`json` are already reader methods |
| `http::get` / `http::post` | `reqwest` constructs a new `Client` each call | Shares a default `Client` (like Go's `DefaultClient`) for connection reuse | Avoids leaking open connections per call |
| Retrying on reused connections | Retries if request not yet written (`hyper`) | Retries only replayable requests: idempotent methods (`GET`, `HEAD`, `OPTIONS`, `TRACE`, `PUT`, `DELETE`) or requests with `Idempotency-Key`, when the body can be resent (like Go's `shouldRetryRequest`); never retries on timeout | `POST` may already have been processed by the server |
| Client timeouts | `reqwest` `timeout` covers the full request (connect through reading body) | Same (like Go's `Client.Timeout`): single deadline covering connect, TLS handshake, request write, response headers, body read, and redirects for both HTTP/1.1 and HTTP/2; closes the connection on HTTP/1.1 or resets the stream on HTTP/2. `RequestBuilder::timeout` overrides the client timeout; `connect_timeout` covers TCP connect and TLS handshake | — |
| Server timeouts | Go `ReadTimeout`, `WriteTimeout`, `IdleTimeout` | `Server::read_timeout` (deadline from request start — first line for subsequent requests on a keep-alive connection — through reading headers and body; slow writes do not extend it), `write_timeout` (from end of request headers through writing response, including handler time; both also cover TLS handshake), and `idle_timeout` match Go; read timeouts close the connection without a response; does not apply to HTTP/2 streams | — |
| Handler panics | Go server recovers panics and closes only that connection | Same (catches panics both synchronously and after `.await` resumption; closes the connection on HTTP/1.1, resets the stream with `INTERNAL_ERROR` on HTTP/2) | — |
| `Content-Type` | Go sniffs with `DetectContentType` | Defaults to `text/plain; charset=utf-8` when a body is present without a `Content-Type` header | Simplicity |
| Unread request bodies | Go drains up to 256 KiB before reusing the connection | Same | — |
| Routing | Go 1.22 `ServeMux` patterns | Supports `[METHOD ][HOST]/path`, `{name}`, `{name...}`, `{$}`, trailing `/` subtrees, 404/405 (with `Allow`), and 301 trailing-slash redirects for subtree roots; no path-cleaning (`//`, `..`) redirects; conflict detection checks exact pattern duplicates only | Simplicity |
| HTTP/2 | Auto-negotiated in both `reqwest` and Go | Same as Go: ALPN negotiates `h2` over TLS; cleartext requires `Protocols::set_unencrypted_http2(true)` on the server (Go 1.24 `http.Protocols`) and `http2_prior_knowledge()` on the client (`reqwest` naming); `http1_only()` disables it; no server push, priority, trailers (dropped on receipt), or `Upgrade: h2c` (removed in RFC 9113) | — |
| Proxies, cookie jar, compression | Present in `reqwest` | Omitted | Not needed yet |

### `tls` (API from `native-tls` / `tokio-native-tls`, implementation modeled on Go's `crypto/tls`)

| Item | `native-tls` | Fero | Rationale |
|---|---|---|---|
| Implementation | Calls platform TLS libraries (OpenSSL, Secure Transport, SChannel) | Pure Fero implementation (like Go), using `crypto::x509` for certificate verification (delegating to system verifiers on macOS and Windows) | Self-contained, portable TLS stack |
| Protocol versions | Whatever the OS library supports | TLS 1.3 and 1.2 client and server (matching Go defaults): TLS 1.2 supports ECDHE with AES-GCM, ChaCha20-Poly1305, or AES-CBC-SHA; no renegotiation; no TLS 1.1 or earlier | Matches Go |
| `connect` / `accept` | Synchronous, returns `Result<TlsStream<S>, HandshakeError<S>>` | Async-only: `async fn connect/accept` over `S: AsyncRead + AsyncWrite + Unpin`, returning `Result<TlsStream<S>, Error>`; `TlsStream<S>` implements `AsyncRead + AsyncWrite` | Networking is async-only |
| `Certificate` | `native_tls::Certificate` | Type alias for `crypto::x509::Certificate` | Avoids duplicate certificate types |
| `Identity`, `TlsAcceptor` | `Identity::from_pkcs8`, `from_pkcs12` | `Identity::from_pkcs8` (also accepts PKCS#1 and SEC 1 PEM private keys), `from_parts`; no PKCS#12; adds `TlsAcceptorBuilder::alpn_protocols` (like Go's `NextProtos`) | PKCS#12 not needed |
| Client certificates | `TlsConnectorBuilder::identity`; unsupported on server | Client matches `native-tls`; server follows Go with `TlsAcceptorBuilder::client_auth(ClientAuth::...)` (Go's five `ClientAuthType` modes), `add_client_ca`, and `TlsStream::peer_certificate` | `native-tls` lacks server-side client auth |
| Session resumption, 0-RTT | Platform-dependent | Matches Go: server issues tickets by default (encrypted with a per-`TlsAcceptor` random AES-GCM key, 7-day lifetime, including client cert); client disables caching by default, enabled via `TlsConnectorBuilder::session_cache(n)` (per-server-name LRU shared across clones of a connector); `TlsStream::did_resume()` (Go's `DidResume`). TLS 1.3 uses PSK with (EC)DHE; TLS 1.2 uses RFC 5077 session tickets (sent only when caching is enabled); no 0-RTT and no TLS 1.2 session ID cache | Matches Go defaults |
| EOF without `close_notify` | Implementation-defined | EOF on a record boundary is treated as clean end-of-stream (like Go) | Many servers close connections this way |

### `regex` (`regex` crate)

Syntax and semantics match the `regex` crate (RE2-style: no backreferences or lookaround, linear-time matching in input length). Unicode tables are those of Unicode 15.0.

| Item | `regex` crate | Fero | Rationale |
|---|---|---|---|
| Closure-based replacement | `replace_all(text, \|caps\| ...)` (`Replacer` implemented for `FnMut`) | `replace_all_with(text, \|caps\| ...)` (plus `replace_with`, `replacen_with`); `Replacer` is implemented only for `&str`, `String`, `&String`, `Cow<str>`, and `NoExpand` | A blanket closure impl would overlap with `&str`, etc. |
| `&caps[i]`, `&caps["name"]` | `Index`, panics if group did not match | `caps.at(i)` (returns `""` if unmatched); `caps.name("n")` for named groups | Cannot overload `Index` returning `str` |
| `Match::range` | `Range<usize>` | Same | — |
| `regex::bytes`, `Regex::captures_read`, `CaptureLocations`, `RegexSet::matches_read_at` | Present | Omitted | Not needed yet |
| `\p{..}` | Full Unicode property set | General categories, scripts, and core properties (`Alphabetic`, `White_Space`, `Lowercase`, `Uppercase`, etc.) | Table size |
| Case folding | Simple case folding | Same | — |
| Performance | Lazy DFA and literal optimizations | Literal prefix and first-byte skip, followed by Pike VM (bounded backtracking for short capture matches); no DFA yet | Correctness first |

### `rand` (`rand` crate 0.9)

Produces identical outputs to `rand` 0.9 for the same seed (`StdRng` uses ChaCha12, `SmallRng` uses Xoshiro256++; `random_range`, `Uniform`, `shuffle`, `choose`, `WeightedIndex`, etc. match 0.9 algorithms), verified against the crate. `rand` 0.8 names (`thread_rng`, `gen`, `gen_range`, `gen_bool`) are kept as aliases.

| Item | `rand` | Fero | Rationale |
|---|---|---|---|
| `OsRng` entropy source | `getrandom` crate | `getentropy` on macOS; `getrandom` syscall on Linux/Android (falling back to `/dev/urandom`); `rand_s` on Windows | — |
| `StandardUniform` tuples | Up to 12 elements | Up to 6 elements | Covers common cases |
| `IteratorRandom::choose`, `choose_multiple`, `IndexedRandom::choose_multiple` | Present | Present with identical distributions, but different draw order (outputs differ for the same seed) | Simplicity |
| Other `rand::distr` / `rand_distr` distributions (`Slice`, `WeightedAliasIndex`, normal, etc.) | Present | Omitted | Not needed yet |

### `chrono` (`chrono` crate 0.4)

Formatting, parsing, RFC 3339/2822, calendar arithmetic, and `TimeDelta` match `chrono` 0.4.44 (cross-checked with identical test programs, including `Local` across multiple `TZ` values).

| Item | `chrono` | Fero | Rationale |
|---|---|---|---|
| `Local` | Reads tzdb on Unix or Win32 APIs | Uses libc `localtime_r` (Windows: `_localtime64_s`), respecting `TZ` | No bundled tzdb |
| `Local` `Ambiguous` ordering | Documented as `(earliest, latest)`, though 0.4.44 sorts by offset ascending on Unix | Follows the documented `(earliest, latest)` order | Matches documented semantics |
| `format` return type | `DelayedFormat<StrftimeItems>` | `DelayedFormat<'a>` (non-generic, borrows format string); parsed on display and panics on invalid format in `to_string` (same as `chrono`) | Simplicity |
| `StrftimeItems`, per-field setters on `Parsed`, `format::Locale`, `serde` support, `chrono-tz` | Present | Omitted (`Parsed` exposes `to_*` methods only) | Not needed yet |
| Deprecated panicking constructors (`NaiveDate::from_ymd`, etc.) | Present (deprecated in 0.4) | Only `_opt` variants are provided | Follows modern API |

### `base64`, `hex`, `crypto`, `crc32`, `adler32`

APIs follow `base64` 0.22 (`Engine`), `hex`, RustCrypto (`Digest`, `Mac`, `Hmac<D>`), `crc32fast`, and `adler32`.

| Item | Reference crate | Fero | Rationale |
|---|---|---|---|
| `Digest::finalize` | Returns fixed-size `GenericArray` | Returns `Vec<u8>` | No const-generic array output |
| `Hmac<D>` | `Hmac<Sha256>`, etc. | Same; `Mac::finalize` returns `Vec<u8>` (crate returns constant-time `CtOutput`); use `verify_slice` or `crypto::subtle::constant_time_eq` to compare | Simplicity |
| Hasher writing | `Digest::update`, `io::Write` | Same (implements `io::Write`, usable with `io::copy`) | — |
| `base64` engines | `GeneralPurpose`, `GeneralPurposeConfig`, `alphabet`, `read`/`write` wrappers | Same `engine::GeneralPurpose::new(&alphabet, config)`, presets under `general_purpose`, and `alphabet` presets + `Alphabet::new`; no `EncoderWriter`/`DecoderReader` wrappers | Not needed yet |
| `crc32::Hasher::new_with_initial` | Present | Present; no SIMD acceleration | — |
| AEAD (`aead`, `aes`, `aes-gcm`, `chacha20poly1305`, `hkdf`) | Keys, nonces, and tags are `GenericArray`; `encrypt_in_place_detached` returns `Tag` | `crypto::aead`, `crypto::aes`, `crypto::aes_gcm`, `crypto::chacha20poly1305`, `crypto::hkdf` take `&[u8]` and return an error on invalid length; `encrypt_in_place_detached` returns `Vec<u8>` | No fixed-size array outputs |
| SHA-256 implementation | Uses CPU instructions when available (`sha2`) | Same: arm64 SHA2 and x86 SHA extensions in `.s` assembly; ~2.8 GB/s on Apple M4 (~0.16 GB/s software); `FERO_DEBUG=noaes` forces software | — |
| AES / AES-GCM implementation | Uses CPU instructions when available, software fallback | Same: arm64 AES/PMULL and x86 AES-NI/PCLMULQDQ in `.s` assembly (see [asm.md](../asm.md)), single-pass stitched 8-block CTR + 8-way GHASH (~9.4 GB/s for AES-128-GCM on Apple M4); software fallback uses constant-time GHASH (BearSSL `ctmul64`) and table-based AES; `FERO_DEBUG=noaes` forces software | — |
| ChaCha20-Poly1305 | SIMD assembly | arm64 NEON 4-block ChaCha20, amd64 SSE2 1-block ChaCha20; 64-bit-limb Poly1305 block loop in assembly on arm64/amd64; software fallback elsewhere (~1.3 GB/s on Apple M4) | — |
| X25519 (`x25519-dalek`) | `StaticSecret`, `PublicKey`, `SharedSecret`, `x25519` | `crypto::x25519`, identical API; constant-time 51-bit-limb Montgomery ladder | — |
| Ed25519 (`ed25519-dalek`) | `SigningKey`, `VerifyingKey`, `Signature`, `Signer`/`Verifier` traits | `crypto::ed25519` with the same types and inherent `sign`/`verify` methods (no `signature` crate traits); verification follows Go's `crypto/ed25519` (`S < L`, accepts non-canonical `A`/`R`), `verify_strict` matches `verify`; no Ed25519ph/ctx | Correctness first |
| P-256, P-384 (`p256`, `p384`) | `ecdsa::{VerifyingKey, SigningKey, Signature}`, `ecdh` | `crypto::p256` and `crypto::p384`: ECDSA signing/verification (DER or fixed-width `Signature`, OS-random nonces) and ECDH (`ecdh::{EphemeralSecret, PublicKey, SharedSecret}`); specialized code generated by `tools/gennistec.py` with arm64/amd64 P-256 field/table assembly from `tools/genp256asm.py` | Covers TLS signing, verification, and key exchange |
| RSA (`rsa` crate) | `RsaPublicKey`, `RsaPrivateKey`, `verify`/`sign` (`Pkcs1v15Sign`, `Pss`), encryption/decryption | `crypto::rsa`: signing and verification (`RsaPrivateKey::from_pkcs1_der` / `from_pkcs8_der`, constant-time fixed-window exponentiation with CRT when present, Montgomery multiplication with arm64/amd64 assembly inner loop); no RSA encryption/decryption; `Pss::new_with_any_salt` matches Go's `PSSSaltLengthAuto` | TLS requires signing and verification only |
| PEM (`pem` crate) | `parse`, `parse_many`, `encode`, `Pem` | `pem` crate, same API; RFC 1421 headers are skipped on parse and not retained | Not needed |
| X.509 (modeled on Go's `crypto/x509`) | `Certificate`, `CertPool`, `VerifyOptions`, `Verify`, `VerifyHostname`, `SystemCertPool` | `crypto::x509`: parsing (`Certificate::from_der` / `from_pem`) and chain verification matching Go 1.26 behavior and error messages; fields exposed as methods, timestamps in Unix seconds; supports RSA (PKCS#1 v1.5, PSS), ECDSA P-256/P-384, and Ed25519 (RFC 8410); skips certificate policies; checks DNS and IP name constraints (rejecting email/URI constraints when matching SANs exist); system root verification uses `SecTrustEvaluateWithError` on macOS, `CertGetCertificateChain` on Windows, and CA bundle files elsewhere. Includes `crypto::der` DER cursor | Covers TLS verification needs |

### `compress` (`flate2` crate)

DEFLATE, zlib, and gzip are implemented in pure Fero (no `miniz` or `zlib` dependency): encoding uses hash-chain LZ77 (lazy matching at level 4+) with dynamic Huffman coding achieving compression ratios comparable to `zlib`, and decoding supports all block types. Cross-verified against Python `zlib`/`gzip` and system `gzip`.

| Item | `flate2` | Fero | Rationale |
|---|---|---|---|
| `write::*Decoder` | Decompresses incrementally on write | Buffers written bytes and decompresses on `try_finish`/`finish` | Pull-based decoder |
| `bufread::*`, low-level `Decompress`/`Compress`, `GzHeader::mtime_as_datetime`, zlib preset dictionaries | Present | Omitted | Not needed yet |
| Encoder `flush` | Sync flush | Same | — |
| Performance | C (`miniz`/`zlib`) | Pure-Fero DEFLATE implementation without SIMD | — |

### `log` (`log` + `env_logger`)

| Item | `log` / `env_logger` | Fero | Rationale |
|---|---|---|---|
| `log!`, `error!`, `warn!`, `info!`, `debug!`, `trace!`, `log_enabled!` | Macros (lazy argument evaluation when disabled) | Both module-scoped `macro_rules!` (matching Rust `log` macros, including `target: "..."` and skipping argument evaluation when disabled) and underlying `#[track_caller]` functions (`log::error`, `log::info`, `log::log_target`, `log::log_enabled`, etc.) taking `impl Display` | Rust-compatible macros plus ergonomic function API |
| Default target | `module_path!()` | Same: derived from the caller's source location via `#[track_caller]` | — |
| Environment variable | `RUST_LOG` | `FERO_LOG` (same filter syntax: `info`, `net=debug,warn`) | Fero naming |
| Colors, `WriteStyle` | Supported | Accepted in API, no ANSI colors emitted | Simplicity |
| `kv` (structured fields) | Present | Omitted | Not needed yet |

### `std::build` (Fero addition: build metadata)

| Item | Rust / Go | Fero | Rationale |
|---|---|---|---|
| Package metadata | `env!("CARGO_PKG_NAME")`, `CARGO_PKG_VERSION`, `CARGO_PKG_DESCRIPTION`, `CARGO_PKG_AUTHORS` (`:`-joined), `LICENSE`, `REPOSITORY`, `HOMEPAGE` | `std::build::package_name()`, `package_version()`, `package_description()`, `package_authors()` (`, `-joined), `package_license()`, `package_repository()`, `package_homepage()` — compile-time constants from the calling crate's `fero.toml` | Direct typed functions instead of env-var names |
| External build variables | Rust `option_env!("X")`; Go `-ldflags "-X main.x=..."` | `fero build --var x=...`, read via `std::build::var("x") -> Option<&str>` (literal key) | Build inputs are explicit on the CLI instead of ambient env vars; only crates referencing `std::build` include `--var` in cache keys |

### `cli` (`clap` 4 builder API and derive)

Help text, version output, and error diagnostics (including similar-argument suggestions, `--` hints, and usage lines) match `clap` 4.6 verbatim, cross-checked with identical programs.

| Item | `clap` | Fero | Rationale |
|---|---|---|---|
| Derive API | `#[derive(Parser, Args, Subcommand, ValueEnum)]` | Same (derive macros in `cli` generating builder code): field types determine behavior (`bool` flag, `Option` optional, `Vec` multi-value, others required), `///` doc comments become help text, `#[command(...)]`, `#[arg(...)]`, `#[value(name)]`; `#[command(version)]`/`about`/`author` without values pull from `std::build`, defaulting `name` to package name; `ValueEnum` also generates `FromStr` and `Display`; each value field generates `ValueParser::of::<T>()` so `FromStr` errors are reported during CLI parsing | — |
| `value_parser!(T)`, `value_parser!(u16).range(..)`, `["a", "b"]` | Macros and `IntoResettable` impls | `ValueParser::of::<T>()` (or `value_parser::<T>()`, `T: FromStr`, `T::Err: Display`; 8/16/32-bit integers report ranges like `300 is not in 0..=255`), `i64_range(lo, hi)`, `u64_range`, `possible(&[..])`, `i64()`, `u64()`, `f64()`, `bool()`, `string()` | Direct functions instead of macros |
| `get_one::<T>` | Returns `Option<&T>`, parsed upfront into type-erased storage; panics on type mismatch | Returns `Option<T>`: `value_parser` validates values (including env vars and defaults) during CLI parsing, and `get_one` converts from string via `T::FromStr`, panicking on mismatch (`try_get_one` returns `Result`) | No `Any` type-erased storage |
| `get_many::<T>` | `ValuesRef<T>` | `vec::IntoIter<T>` | Same as above |
| Colors, terminal-width wrapping, `long_help` vs `help` | Present | No ANSI colors, no width wrapping; `render_long_help` matches `render_help` | Simplicity |
| `allow_negative_numbers`, `ArgGroup`, `Command::mut_arg`, shell completions | Present | Omitted | Not needed yet |

### `csv` (`csv` crate)

Parsing, writing, and error messages match `csv` 1.4 (cross-checked with identical programs), with the exceptions below.

| Item | `csv` crate | Fero | Rationale |
|---|---|---|---|
| `Position` `line` and `byte` | Derived from `csv-core` state machine (`\n` of `\r\n` counted on next record; newlines inside quoted fields not counted) | Records the offset of the record's first byte and its true starting line | Matches actual record position |
| `deserialize` / `serialize` | `serde` | Via the official `serde` crate (full `'de` zero-copy deserialization and `DeserializeOwned`), matching `csv`: structs match by header name (or position without headers), tuples/arrays/`Vec` by position, empty string maps to `None` for `Option` | Same |
| Ending a record written via `write_field` | `write_record(None::<&[u8]>)` | Pass an empty iterator (e.g. an empty `Vec`) | API ergonomics |
| `Reader::seek`, `csv::invalid_option`, etc. | Present | Omitted | Not needed yet |
