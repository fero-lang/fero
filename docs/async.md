# Async and Asynchronous I/O

Fero supports Rust-style `async fn`, `async {}` / `async move {}`, `.await`, native `select {}`, and `async fn` in traits, paired with a built-in multi-threaded work-stealing runtime, OS event reactor, hierarchical timer wheel, and asynchronous I/O in `std`.

By design, networking (`std::net`), subprocesses (`std::process`), and standard input (`std::io::stdin()`) are asynchronous only; filesystem operations (`std::fs`) and standard output/error remain synchronous (use `task::spawn_blocking` for filesystem I/O inside async code).

## 1. Language and Compiler

### Syntax and Semantics

- **`async fn f(..) -> T`**: Desugared during name resolution into a function returning `impl Future<Output = T>` whose body is `async move { let <params> = <args>; <body> }`. All parameters are moved into the returned future, which captures all input lifetimes.
- **Native `async fn main` and `#[test] async fn`**: Binary and example entry points declared as `async fn main() -> T` (for any `T: std::process::Termination`, such as `()`, `ExitCode`, or `Result<T, E>`) are driven directly by `std::rt::lang_start_async` via `std::task::block_on`. Test functions declared as `#[test] async fn name()` (supporting `#[should_panic]` and `#[ignore]`) and doctests defining `async fn main()` are wrapped by the test harness to run on `std::task::block_on`. Both retain normal `async fn` semantics (`-> impl Future<Output = T>`), so library crates exporting `pub async fn main()` are unaffected.
- **`async {}` and `async move {}`**: Anonymous future types (one distinct type per expression, represented internally as `K_CLOSURE` with kind `2`), implementing `Future<Output = T>`. Futures are `!Copy`, `!Clone`, and `!Unpin`.
- **`.await`**: Permitted only inside async contexts; awaits any type implementing `IntoFuture` and evaluates to `<F as IntoFuture>::Output`.
- **`async fn` in traits**: Supported for both required and default trait methods via static dispatch (`impl Future` return-position types; default method hidden types are resolved via `query::trait_hidden`). Methods returning `impl Trait` cannot be invoked through `dyn Trait`.
- **Async closures** (same as Rust): `async |x| ...` implements `AsyncFn` / `AsyncFnMut` / `AsyncFnOnce`; the future it returns may borrow from the closure's captures.
- **`std::pin::pin!(v)`**: Calls a compiler `#[intrinsic]` (`mir::coroutine::pin_call`) constructing `Pin { pointer: &mut <temp> }` with temporary lifetime extension matching `&mut` operands, so `let f = pin::pin!(fut);` keeps the temporary alive through the enclosing block.

### MIR Coroutine Transformation (`compiler/crates/fero-frontend/src/mir/coroutine.fr`)

1. **MIR construction**: An async body is lowered as a closure-like function taking `(env, &mut Context)` and holding `(state, env)`. Each `.await` lowers to a poll loop:

   ```fero
   match IntoFuture::into_future(expr) {
       mut __awaitee => loop {
           match Future::poll(unsafe { Pin::new_unchecked(&mut __awaitee) }, cx) {
               Poll::Ready(v) => break v,
               Poll::Pending => intrinsics::coroutine_yield(),
           }
       }
   }
   ```

   Move checking, borrow checking (including borrows held across suspension points, valid because the state machine is pinned), and drop elaboration run normally on this MIR.
2. **State machine transformation**: After drop elaboration (`build::finish_func`), unwind landing pads are planned (`movecheck::plan_unwinds`) and liveness analysis determines every local that must persist across suspension points: locals used after a yield, locals borrowed across a yield without `StorageDead`, and locals/drop flags needed by the yield point's unwind pad.
3. **Field rewriting and dispatch**: Saved locals are moved into the future struct and rewritten to `(*self.pointer).k` (including inside unwind landing pads, so panics during `poll` drop live state in place). At each suspension point, the state discriminant is stored before returning `Poll::Pending`; on return, state is set to *completed* and `Poll::Ready` is returned. Entry dispatches on state and transitions to *poisoned* while executing; polling a completed or poisoned future panics (`"async fn resumed after completion"` / `"resumed after panicking"`).
4. **Drop glue**: A dedicated coroutine drop function (`Func::coroutine_drop`) drops the environment if never polled, or runs the active suspension point's landing pad if dropped while suspended.
5. **Layout optimization**: The state discriminant is `u8` (or `u32` when there are more than 253 suspension points). Variables live across multiple suspension points—or whose `MaybeRequiresStorage` lifetimes conflict across suspension points—are placed in a shared prefix sorted by descending alignment (using a greedy conflict-count heuristic). Variables exclusive to a single suspension point are grouped into per-point tuples that overlap at the same offset (`Ctx::tuple_overlap`).
6. **`Send` and `Sync` checking**: During type checking, auto-trait checks on opaque closures/async blocks are deferred (with auto-trait leakage through `impl Trait` return types). Once every body is built, `mir/autobound.fr` decides them in the function each is of (called or not, generic or not, in `fero check` too) against the captured/saved state, reporting diagnostics at the call site identifying the offending non-`Send` field or type. Only the future of a trait's `async fn` on a type parameter waits for monomorphization, which knows the impl.
7. **Compiler diagnostics and cross-crate support**:
   - `-d asyncdump=<name>` prints the locals captured and stored in each async state machine.
   - `dyn` dispatch supports `self: Pin<&mut Self>`, `Pin<&Self>`, and `Box<Self>` receivers (`coherence::dyn_receiver`).
   - Bodies of `async fn` items are always exported in `.feroh` so downstream crates can instantiate their hidden `impl Future` layouts and code.

### Native `select { ... }`

`select` is a contextual keyword recognized only at `select {` in expression position inside an `async` context (so `std::future::select` remains an ordinary identifier):

- Supports `pat = fut => body`, `fut => body`, optional precondition guards (`, if cond`, evaluated before any branch future is created), refutable patterns (disabling a branch on mismatch), and an optional `else => body` (executed if all branches are disabled; otherwise panics via `rt::lang::select_all_disabled`).
- Branch futures are stored as `Option<Fut>` locals and pinned directly on the coroutine stack—requiring neither `Unpin` nor heap allocation.
- `rt::lang::select_start` chooses a randomized starting branch on each poll to prevent starvation. Once a branch completes, all losing futures are dropped before binding the pattern and executing the winning arm.
- To reuse a future across loop iterations, pass `&mut fut` for `Unpin` futures, or pin it first with `let mut fut = std::pin::pin!(fut);` and pass `&mut fut`.

## 2. Core Async Primitives

- **`std::future`**: `Future`, `IntoFuture`, `ready`, `pending`, `poll_fn`, `join`, `join3`, `join_all`, and `select` (returning `Either`).
- **`std::task`**: `Context`, `Poll`, `Waker`, `RawWaker`, `RawWakerVTable`, `Wake`, `block_on`, `spawn`, `spawn_blocking`, `yield_now`, `JoinHandle`, `AbortHandle`, `JoinError`, and `Id`.
- **`std::pin`**: `Pin` and `pin::pin!(v)`.

## 3. Executor, Reactor, and Timer

### Work-Stealing Runtime (`lib/std/src/task/executor.fr`)

- **Initialization**: Lazily spawns `FERO_WORKERS` worker threads (named `async-worker`, defaulting to the host CPU count) on first use; workers live for the duration of the process.
- **Scheduling**: Each worker maintains a local queue and a LIFO "next-run" slot (capped at 3 consecutive uses to prevent starving the queue), alongside a global injection queue for submissions from non-worker threads. Every 61 polled tasks, a worker checks the global queue, timers, and the OS poller non-blockingly. When empty, a worker steals half of another worker's local queue.
- **Parking**: When idle, one worker blocks on the OS event poller (with timeout set to the next timer deadline) while remaining idle workers sleep on a condition variable. Newly spawned work wakes a sleeping worker first, or wakes the worker in the poller if none are sleeping. A worker that leaves its park to run a task hands the poller over to a sleeping one first, so that timers and I/O events are served however long the task takes.
- **Tasks and handles**: Each spawned task is an `Arc<Task>` holding an atomic state word (queued, running, woken-while-running, finished, cancelled) and a type-erased `Pin<Box<dyn Future<Output = ()> + Send>>`. Polling runs under `catch_unwind`, and so does dropping the future (a panic of the drop is the `JoinError` of an aborted task, and does not end the worker); the result, panic payload, or cancellation status is written into shared `JoinState` read by `JoinHandle` (`abort`, `is_finished`, `abort_handle`, `id`). Calling `block_on` from a worker thread panics. `block_on` parks on a parker of its own, so code in its future may park the thread (`thread::park`, `thread::scope`).
- **Blocking pool**: `task::spawn_blocking` dispatches blocking closures onto a dedicated thread pool (up to 512 threads, exiting after 10 seconds idle).

### Event Poller (`lib/std/src/sys/poller.fr`) and I/O Driver (`lib/std/src/task/driver.fr`)

- **Platform backends**:
  - Linux: `epoll` + `eventfd` wakeup.
  - macOS: `kqueue` + `EVFILT_USER` wakeup.
  - Windows: IOCP + `PostQueuedCompletionStatus` wakeup, using `\Device\Afd` and `IOCTL_AFD_POLL` per base socket (matching `mio`) with on-demand re-arming after `WouldBlock`.
- **Readiness driver**: Registered descriptors use edge-triggered readiness with generation-indexed tokens, a readiness bitmask plus event counter, and per-direction waker lists (supporting multiple concurrent waiters on the same direction). Operations attempt I/O directly when ready; on `WouldBlock`, they clear the observed readiness (unless a newer event arrived) and register a waker.

### Hierarchical Timing Wheel (`lib/std/src/task/timer.fr`)

- 6 levels × 64 slots at 1 ms resolution with per-level occupancy bitmaps.
- Provides `std::time::sleep`, `sleep_until`, `Sleep::reset`, `timeout`, `timeout_at` (`Elapsed`), `interval`, and `interval_at` (burst mode for missed ticks). Registering a timer earlier than the poller's current deadline wakes the poller immediately. A timer dropped before it fires (a `timeout` whose future was ready) leaves the wheel at once. Deadlines past what the clock can tell are some 30 years away.

## 4. Asynchronous I/O and Synchronization

Async types whose names collide with blocking counterparts live under `std::io::aio` and `std::sync::aio`; non-colliding traits live directly in `std::io`.

- **`std::io` & `std::io::aio`**:
  - Traits and buffers: `ReadBuf` (backed by initialized bytes), `AsyncRead`, `AsyncWrite`, `AsyncBufRead`, `AsyncReadExt` (`read`, `read_exact`, `read_to_end`, `read_to_string`), `AsyncWriteExt` (`write`, `write_all`, `flush`, `shutdown`), `AsyncBufReadExt` (`read_until`, `read_line`, `lines`), implemented for `&[u8]`, `Vec<u8>`, `&mut T`, `Box<T>`, and `Pin<P>`.
  - `std::io::stdin()` is asynchronous (backed by the blocking pool); every handle reads through one buffer, which `stdin().lock().await` keeps for one reader (`StdinLock`). `stdout`, `stderr` and `std::io::pipe` remain synchronous.
  - `AsyncWriteExt::write_vectored` writes several `IoSlice`s with one call.
  - `std::io::aio`: `BufReader`, `BufWriter`, `Lines` (`next_line`), `copy`, `split`, `empty`, and `sink`.
- **`std::net`**:
  - `IpAddr`, `SocketAddr`, `ToSocketAddrs` (direct for literal addresses; `getaddrinfo` on the blocking pool for hostnames), `lookup_host`.
  - `TcpListener` (`bind`, `accept`, `incoming`, `local_addr`, `ttl`), `TcpStream` (`connect`, async read/write, `split`, `into_split` with half-close on drop, `readable`/`writable`, `try_read`/`try_write`, `peek`, `nodelay`, `ttl`, `shutdown_std` with a `Shutdown`), and `UdpSocket` (`bind`, `connect`, `send`/`recv`, `send_to`/`recv_from`, `peek_from`, `broadcast`, `ttl`).
  - Non-blocking sockets on Unix (`SO_NOSIGPIPE` on macOS, `MSG_NOSIGNAL` on Linux) and Winsock (`FIONBIO`) on Windows. `TryFrom<OwnedFd>` (`OwnedSocket` on Windows) makes one of an existing socket, and `OwnedFd::from` gives it back, blocking again.
- **`std::process`**:
  - `Command` (`arg`, `args`, `env`, `envs`, `env_remove`, `env_clear`, `current_dir`, `stdin`/`stdout`/`stderr`, `kill_on_drop`, `spawn`, `status`, `output`), `Child` (`id`, `wait`, `try_wait`, `start_kill`, `kill`, `wait_with_output`), `ChildStdin`/`ChildStdout`/`ChildStderr` (convertible to `Stdio` via `TryInto`), `Stdio`, `ExitStatus`, and `Output`.
  - `kill` and reaping hold the child's lock, so a signal never goes to a process that took over the id; `kill` of a child that ended succeeds. On Unix, a `Child` dropped before its end is reaped when it ends (a task looks at such children from time to time until they end), leaving no zombie.
  - On Windows, a program's name is looked up as Rust's: in the child's `PATH` if it was changed, the application's directory, the system directories and `PATH`, never in the current directory. `.bat` and `.cmd` files run with `cmd.exe`, their arguments quoted for it (one with a line break is an `InvalidInput` error).
  - Process waiting runs on the blocking pool; Unix stdio pipes are registered as non-blocking descriptors with the reactor, while Windows anonymous pipes use the blocking I/O adapter (`io::blocking::Blocking`).
- **`std::sync::aio`**:
  - Fair FIFO `Semaphore` (`acquire`, `acquire_many`, `try_acquire`, `acquire_owned`, `close`), `Mutex`/`MutexGuard`/`OwnedMutexGuard`, `RwLock`, `Notify` (storing a permit if notified with no waiters and passing permits on drop; `notify_waiters` reaches every `notified()` made before it, polled or not; `Notified::enable` takes a place in line before the first poll), `oneshot`, and `mpsc` (bounded `channel(n)` and `unbounded_channel`; after `close`, or once the receiver is dropped, sends fail, and dropping the receiver drops what is queued).
