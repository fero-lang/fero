// Runs a fero program built for js-wasm32 (docs/wasm.md), as Go's
// wasm_exec.js does Go's: the imports of module "fero" (output, clocks,
// memory, timers) and the run loop's driving (run, then resume after the
// timers it asks for or events).
//
//   const fero = new Fero({ args: ["app"], env: { KEY: "v" } });
//   const { instance } = await WebAssembly.instantiateStreaming(
//     fetch("app.wasm"), fero.importObject());
//   const code = await fero.run(instance);
"use strict";

(() => {
  class FeroExit extends Error {
    constructor(code) {
      super(`exit status ${code}`);
      this.code = code;
    }
  }

  // a * b + c rounded once (C's fma): exactly, with BigInts.
  function decompose(x) {
    const dv = new DataView(new ArrayBuffer(8));
    dv.setFloat64(0, x);
    const hi = dv.getUint32(0);
    const lo = dv.getUint32(4);
    const exp = (hi >>> 20) & 0x7ff;
    let m = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
    let e;
    if (exp === 0) {
      e = -1074;
    } else {
      m |= 1n << 52n;
      e = exp - 1075;
    }
    return [hi >>> 31 ? -m : m, e];
  }
  function fma(a, b, c) {
    // (A finite product, exact, plus an infinity or NaN is that.)
    if (isFinite(a) && isFinite(b) && !isFinite(c)) return c;
    if (!isFinite(a) || !isFinite(b) || a === 0 || b === 0) return a * b + c;
    if (c === 0) return a * b;
    const [ma, ea] = decompose(a);
    const [mb, eb] = decompose(b);
    const [mc, ec] = decompose(c);
    const pe = ea + eb;
    const e = Math.min(pe, ec);
    const t = ((ma * mb) << BigInt(pe - e)) + (mc << BigInt(ec - e));
    if (t === 0n) return 0;
    const neg = t < 0n;
    let q = neg ? -t : t;
    const n = q.toString(2).length;
    const shift = Math.max(n - 53, -1074 - e);
    if (shift > 0) {
      const s = BigInt(shift);
      const r = q & ((1n << s) - 1n);
      const half = 1n << (s - 1n);
      q >>= s;
      if (r > half || (r === half && (q & 1n) === 1n)) q += 1n;
    } else if (shift < 0) {
      q <<= BigInt(-shift);
    }
    const k = e + shift;
    // q * 2^k, scaled in two steps (2^k alone may not be a double).
    const h = Math.trunc(k / 2);
    const v = Number(q) * Math.pow(2, h) * Math.pow(2, k - h);
    return neg ? -v : v;
  }

  class Fero {
    // opts: args (strings), env ({name: value}), output(fd, text): where
    // standard output (1) and error (2) go (else the console, by lines),
    // imports: more modules (an extern block's #[link(wasm_import_module)]),
    // classes: the exported classes by name (#[wasm_export] on a struct),
    // modules: ES modules by spec (#[wasm_import(module = "...")]).
    constructor(opts) {
      opts = opts || {};
      this.args = opts.args || [];
      this.env = opts.env || {};
      this.imports = opts.imports || {};
      this.classes = opts.classes || {};
      this.modules = opts.modules || {};
      this.output = opts.output || null;
      this.exited = false;
      this.exitCode = 0;
      this.timer = null;
      this._lines = ["", "", ""];
      this._dec = [null, new TextDecoder(), new TextDecoder()];
      this._done = null;
      // std::js: JS values by index (see _jsImports), events JS made (calls
      // of Funcs), how deep in calls to JS fero is.
      this._values = [undefined, null, true, false, globalThis];
      this._free = [];
      this._events = [];
      this._inCall = 0;
      this._str = null;
    }

    _mem() {
      return this.exports.memory.buffer;
    }

    _write(fd, text) {
      if (this.output) {
        this.output(fd, text);
        return;
      }
      // By lines to the console.
      let s = this._lines[fd] + text;
      let i;
      while ((i = s.indexOf("\n")) >= 0) {
        (fd == 2 ? console.error : console.log)(s.slice(0, i));
        s = s.slice(i + 1);
      }
      this._lines[fd] = s;
    }

    importObject() {
      const self = this;
      const fero = {
        // (The compiler's own calls pass 64-bit integers: BigInts.)
        write(fd, p, n) {
          fd = Number(fd);
          p = Number(p);
          n = Number(n);
          const b = new Uint8Array(self._mem(), p, n);
          self._write(fd, self._dec[fd == 2 ? 2 : 1].decode(b, { stream: true }));
          return n;
        },
        exit(code) {
          code = Number(code);
          self.exited = true;
          self.exitCode = code;
          throw new FeroExit(code);
        },
        abort() {
          self.exited = true;
          self.exitCode = 134;
          throw new FeroExit(134);
        },
        nanotime() {
          return Math.floor(performance.now() * 1e6);
        },
        walltime() {
          return Date.now();
        },
        grow(pages) {
          try {
            return self.exports.memory.grow(pages);
          } catch (e) {
            return -1;
          }
        },
        memmove(d, s, n) {
          new Uint8Array(self._mem()).copyWithin(d, s, s + n);
        },
        memset(p, c, n) {
          new Uint8Array(self._mem(), p, n).fill(c);
        },
        floor: Math.floor,
        ceil: Math.ceil,
        trunc: Math.trunc,
        sqrt: Math.sqrt,
        // C's libm (std's f64 and f32 methods).
        fma,
        pow(x, y) {
          // (C: 1 to any power and -1 to an infinite one are 1.)
          if (x === 1 || (x === -1 && (y === Infinity || y === -Infinity))) return 1;
          return Math.pow(x, y);
        },
        exp: Math.exp,
        exp2: (x) => Math.pow(2, x),
        expm1: Math.expm1,
        log: Math.log,
        log1p: Math.log1p,
        log2: Math.log2,
        log10: Math.log10,
        hypot: Math.hypot,
        sin: Math.sin,
        cos: Math.cos,
        tan: Math.tan,
        asin: Math.asin,
        acos: Math.acos,
        atan: Math.atan,
        atan2: Math.atan2,
        sinh: Math.sinh,
        cosh: Math.cosh,
        tanh: Math.tanh,
        asinh: Math.asinh,
        acosh: Math.acosh,
        atanh: Math.atanh,
        rint(x) {
          // To nearest, ties to even (Math.round takes ties up).
          if (!isFinite(x)) return x;
          if (Math.abs(x % 1) === 0.5) return 2 * Math.round(x / 2);
          return Math.round(x);
        },
        // Seconds east of UTC at secs since the epoch.
        tz_offset(secs) {
          return -new Date(secs * 1000).getTimezoneOffset() * 60;
        },
        fmod(a, b) {
          return a % b;
        },
        fmodf(a, b) {
          return Math.fround(a % b);
        },
        random(p, n) {
          // (getRandomValues takes at most 65536 bytes at a time.)
          for (let i = 0; i < n; i += 65536) {
            const k = Math.min(65536, n - i);
            crypto.getRandomValues(new Uint8Array(self._mem(), p + i, k));
          }
        },
      };
      Object.assign(fero, this._jsImports());
      return Object.assign({ fero, env: fero }, this.imports);
    }

    // std::js's imports: values by their index in _values (0 undefined, 1
    // null, 2 true, 3 false, 4 globalThis); strings as (pointer, length) of
    // UTF-8 in memory.
    _jsImports() {
      const self = this;
      const enc = new TextEncoder();
      const dec = new TextDecoder();
      const str = (p, n) => dec.decode(new Uint8Array(self._mem(), p, n));
      const val = (i) => self._values[i];
      const ref = (v) => self._ref(v);
      const args = (p, n) => {
        const a = new Uint32Array(self._mem(), p, n);
        const out = new Array(n);
        for (let i = 0; i < n; i++) out[i] = self._values[a[i]];
        return out;
      };
      // A call that may call fero back (a nested callback, see _callback).
      const calling = (f) => {
        self._inCall++;
        try {
          return ref(f());
        } catch (e) {
          // (The program ending inside a callback: not an exception of
          // the call's, it goes on up.)
          if (e instanceof FeroExit) throw e;
          return -1 - ref(e);
        } finally {
          self._inCall--;
        }
      };
      return {
        js_get(v, p, n) {
          self._inCall++;
          try {
            return ref(Reflect.get(val(v), str(p, n)));
          } finally {
            self._inCall--;
          }
        },
        js_set(v, p, n, x) {
          self._inCall++;
          try {
            Reflect.set(val(v), str(p, n), val(x));
          } finally {
            self._inCall--;
          }
        },
        js_delete(v, p, n) {
          Reflect.deleteProperty(val(v), str(p, n));
        },
        js_index(v, i) {
          return ref(val(v)[i]);
        },
        js_set_index(v, i, x) {
          val(v)[i] = val(x);
        },
        js_call(v, p, n, a, na) {
          const o = val(v);
          const m = str(p, n);
          return calling(() => Reflect.apply(o[m], o, args(a, na)));
        },
        js_invoke(v, a, na) {
          return calling(() => Reflect.apply(val(v), undefined, args(a, na)));
        },
        js_new(v, a, na) {
          return calling(() => Reflect.construct(val(v), args(a, na)));
        },
        js_number(x) {
          return ref(x);
        },
        js_float(v) {
          return Number(val(v));
        },
        js_string(p, n) {
          return ref(str(p, n));
        },
        js_string_len(v) {
          self._str = enc.encode(String(val(v)));
          return self._str.length;
        },
        js_string_copy(p) {
          new Uint8Array(self._mem(), p, self._str.length).set(self._str);
          self._str = null;
        },
        js_type(v) {
          const x = val(v);
          if (x === null) return 1;
          return ["undefined", "", "boolean", "number", "string", "symbol", "object", "function", "bigint"].indexOf(typeof x);
        },
        js_truthy(v) {
          return val(v) ? 1 : 0;
        },
        js_instance_of(v, t) {
          return val(v) instanceof val(t) ? 1 : 0;
        },
        js_length(v) {
          return val(v).length >>> 0;
        },
        js_equal(a, b) {
          return val(a) === val(b) ? 1 : 0;
        },
        js_release(v) {
          self._unref(v);
        },
        js_copy_to_fero(p, n, v) {
          const src = val(v);
          const k = Math.min(n, src.length);
          new Uint8Array(self._mem(), p, k).set(src.subarray(0, k));
          return k;
        },
        js_copy_to_js(v, p, n) {
          const dst = val(v);
          const k = Math.min(n, dst.length);
          dst.set(new Uint8Array(self._mem(), p, k));
          return k;
        },
        js_func(id) {
          return ref(function (...a) {
            return self._callback(id, this, a);
          });
        },
        js_event_func() {
          const e = self._events[self._events.length - 1];
          return e && !e.taken ? e.id : -1;
        },
        // The call of the event on top blocked: fero went back to JS
        // before it returned (it waits: why, at rp, rn bytes; where, its
        // frames' text at fp, fn bytes). The call throws an Error saying so
        // (fero gives it up and goes on with another thread); none inside a
        // call to JS (0), which cannot go on without its result.
        js_event_stuck(rp, rn, fp, fn) {
          const e = self._events[self._events.length - 1];
          if (!e || e.done) return 0;
          const what = e.id === -2 ? e.name : "a Func";
          // JS called it inside a call from fero to JS (a callback run at
          // once, as forEach's): that call waits for it, and fero for that
          // call, so nothing can wake it; the program ends (2), as Go's
          // would in a deadlock.
          if (self._inCall > 0) {
            const also = e.id === -2 ? " or in a #[wasm_export(promise)] function" : "";
            self._write(
              2,
              `fatal error: ${what} blocked (${str(rp, rn)}) in a call from JS made inside a call from fero to JS:\n` +
                `${str(fp, fn)}  JS called fero back while fero waited for JS, so nothing can wake it: wait on a thread of its own${also}\n`,
            );
            return 2;
          }
          const hint =
            e.id === -2
              ? "export it with #[wasm_export(promise)], which returns a Promise"
              : "a Func must not wait for what only JS can do: wait on a green thread of its own";
          e.error = new Error(`${what} blocked (${str(rp, rn)}) in a call from JS:\n${str(fp, fn)}  ${hint}`);
          e.taken = true;
          e.done = true;
          return 1;
        },
        js_event_this() {
          return ref(self._events[self._events.length - 1].this);
        },
        js_event_nargs() {
          return self._events[self._events.length - 1].args.length;
        },
        js_event_arg(i) {
          return ref(self._events[self._events.length - 1].args[i]);
        },
        js_event_return(v) {
          const e = self._events[self._events.length - 1];
          e.taken = true;
          e.result = val(v);
          e.done = true;
        },
        // A call of an export (#[wasm_export], callExport): its name, and
        // the error it threw ("TypeError: ..." for a TypeError).
        js_event_export() {
          return ref(self._events[self._events.length - 1].name);
        },
        // An instance of exported class name (its UTF-8 at p, n bytes) for
        // handle h (the class's __wrap).
        js_instance(p, n, h) {
          const name = str(p, n);
          const c = self.classes[name];
          if (!c) throw new Error(`fero: no exported class ${name}`);
          return ref(c.__wrap(h));
        },
        js_module(p, n) {
          const spec = str(p, n);
          const m = self.modules[spec];
          if (!m) throw new Error(`fero: no imported module ${spec}`);
          return ref(m);
        },
        js_event_throw(v) {
          const e = self._events[self._events.length - 1];
          const m = String(val(v));
          e.taken = true;
          e.error = m.startsWith("TypeError: ") ? new TypeError(m.slice(11)) : new Error(m);
          e.done = true;
        },
      };
    }

    _ref(v) {
      if (v === undefined) return 0;
      if (v === null) return 1;
      if (v === true) return 2;
      if (v === false) return 3;
      if (v === globalThis) return 4;
      const i = this._free.length > 0 ? this._free.pop() : this._values.length;
      this._values[i] = v;
      return i;
    }

    _unref(i) {
      if (i >= 5) {
        this._values[i] = undefined;
        this._free.push(i);
      }
    }

    // JS called Func id: fero runs it, now (on the G calling JS, if fero is
    // in a call to JS; else on its event handler, the program waiting for
    // events), and its result comes back.
    _callback(id, thisv, args) {
      if (this.exited) throw new Error("fero: the program has exited");
      const e = { id, this: thisv, args, done: false, taken: false, result: undefined };
      this._events.push(e);
      try {
        if (this._inCall > 0) {
          this.exports.callback();
        } else {
          this._step(() => this.exports.resume());
        }
      } finally {
        this._events.pop();
      }
      if (e.error !== undefined) throw e.error;
      if (!e.done && this.exited) throw new Error("fero: the program has exited (in a call of a Func)");
      if (!e.done) throw new Error("fero: a Func did not return (it waited for something)");
      return e.result;
    }


    // Calls the export name (#[wasm_export]) with args: its result, or
    // what it threw. Fero runs it as a Func's call (_callback).
    callExport(name, args) {
      if (this.exited) throw new Error("fero: the program has exited");
      const e = { id: -2, name, this: undefined, args, done: false, taken: false, result: undefined, error: undefined };
      this._events.push(e);
      try {
        if (this._inCall > 0) {
          this.exports.callback();
        } else {
          this._step(() => this.exports.resume());
        }
      } finally {
        this._events.pop();
      }
      if (e.error !== undefined) throw e.error;
      if (!e.done && this.exited) throw new Error(`fero: the program has exited (in a call of ${name})`);
      if (!e.done) throw new Error(`fero: ${name} did not return (it waited for something)`);
      return e.result;
    }

    // Runs the program; resolves with its exit status.
    run(instance) {
      this.exports = instance.exports;
      const done = new Promise((resolve) => {
        this._done = resolve;
      });
      const [argc, argv] = this._argv();
      this._step(() => this.exports.run(argc, argv));
      return done;
    }

    // The arguments and the environment in memory grown for them, as C's
    // argv and envp (envp after argv's null): [argc, argv].
    _argv() {
      const enc = new TextEncoder();
      const args = this.args.map((s) => enc.encode(s + "\0"));
      const env = Object.entries(this.env).map(([k, v]) => enc.encode(`${k}=${v}\0`));
      const n = args.length + env.length + 2;
      let size = 8 * n;
      for (const b of args.concat(env)) size += b.length;
      const base = this.exports.memory.grow(Math.ceil(size / 65536)) * 65536;
      const dv = new DataView(this._mem());
      let p = base + 8 * n;
      let k = 0;
      const put = (b) => {
        new Uint8Array(this._mem(), p, b.length).set(b);
        dv.setBigUint64(base + 8 * k++, BigInt(p), true);
        p += b.length;
      };
      args.forEach(put);
      dv.setBigUint64(base + 8 * k++, 0n, true);
      env.forEach(put);
      dv.setBigUint64(base + 8 * k++, 0n, true);
      return [args.length, base];
    }

    // Runs f (run or resume): it returns when the program waits (the
    // milliseconds until its next timer, or -1) or exits.
    _step(f) {
      if (this.timer !== null) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      let ms;
      try {
        ms = f();
      } catch (e) {
        this._end(e);
        return;
      }
      if (ms >= 0) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this._step(() => this.exports.resume());
        }, ms);
      }
    }

    _end(e) {
      if (this.timer !== null) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      // What is left of the last lines.
      for (const fd of [1, 2]) {
        const t = this._dec[fd].decode();
        if (t.length > 0) this._write(fd, t);
        if (!this.output && this._lines[fd].length > 0) {
          (fd == 2 ? console.error : console.log)(this._lines[fd]);
          this._lines[fd] = "";
        }
      }
      if (e instanceof FeroExit) {
        this._done(e.code);
        return;
      }
      this.exited = true;
      this.exitCode = 2;
      this._write(2, `fero: ${e && e.stack ? e.stack : e}\n`);
      this._done(2);
    }
  }

  globalThis.Fero = Fero;
})();
