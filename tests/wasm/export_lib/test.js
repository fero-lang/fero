// Calls the exports of the module fero build made of this library
// (tools/wasm_test.sh runs it with fero wasm-page): results, conversions
// and errors. Its output goes to __out, its status to __exit.
import init, * as m from "./export_lib.js";

const log = (s) => __out(1, String(s) + "\n");

function eq(got, want, what) {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g !== w) throw new Error(`${what}: got ${g}, want ${w}`);
}

function throws(f, type, msg, what) {
  try {
    f();
  } catch (e) {
    if (!(e instanceof type)) throw new Error(`${what}: threw ${e}, not a ${type.name}`);
    if (!String(e.message).includes(msg)) throw new Error(`${what}: threw ${JSON.stringify(e.message)}`);
    return;
  }
  throw new Error(`${what}: did not throw`);
}

try {
  throws(() => m.greet("early"), Error, "call init() first", "before init");
  await init();
  await init();
  eq(m.started(), 42, "the start function ran");
  eq(m.greet("fero"), "hello, fero", "greet");
  eq(m.add(2, 0.5), 2.5, "add");
  eq(m.sum([1, 2, 3.5]), 6.5, "sum");
  eq(m.sum(new Float64Array([1, 2])), 3, "sum of a typed array");
  const r = m.reversed(new Uint8Array([1, 2, 3]));
  eq(r instanceof Uint8Array, true, "bytes come back as a Uint8Array");
  eq(Array.from(r), [3, 2, 1], "reversed");
  eq(Array.from(m.reversed([7, 8])), [8, 7], "reversed from an array");
  eq(m.words("a b  c"), ["a", "b", "c"], "words");
  eq(m.first_char("héllo"), "h", "first_char");
  eq(m.first_char(""), undefined, "first_char of nothing");
  eq(m.half(10), 5, "half");
  throws(() => m.half(3), Error, "3 is odd", "an Err throws");
  eq(m.countKeys({ a: 1, b: 2 }), 2, "js_name");
  eq(m.default_or(undefined), -1, "None from undefined");
  eq(m.default_or(null), -1, "None from null");
  eq(m.default_or(7), 7, "Some");
  eq(m.type_name("s"), "String", "a Value as it is");
  eq(m.nothing(), undefined, "()");
  throws(() => m.add("x", 1), TypeError, "a: expected a number, got a string", "a wrong type");
  throws(() => m.add(1.5, 1), TypeError, "a: expected an integer", "not an integer");
  throws(() => m.add(2 ** 40, 1), TypeError, "a: 1099511627776 is out of range", "out of range");
  throws(() => m.sum("x"), TypeError, "xs: expected an array", "not an array");
  throws(() => m.countKeys([1]), TypeError, "m: expected an object", "not an object");
  eq(m.moved({ x: 1, y: 2, label: "a", tags: ["t"] }, 0.5), { label: "a", tags: ["t"], x: 1.5, y: 2 }, "serde in and out");
  eq(m.moved({ x: 1, y: 2, tags: [] }, 1), { label: null, tags: [], x: 2, y: 2 }, "a missing Option");
  eq(m.line(2), [{ label: null, tags: [], x: 0, y: 0 }, { label: null, tags: [], x: 1, y: 0 }], "a Vec of serde data");
  throws(() => m.moved({ x: "no" }, 1), TypeError, "p:", "serde's error names the parameter");
  const c = new m.Counter(5);
  eq(c instanceof m.Counter, true, "an instance");
  eq(c.incr(), 6, "a method");
  c.step = 10;
  eq(c.incr(), 16, "a setter");
  eq(c.value, 16, "a getter");
  const s = c.snapshot();
  eq(s instanceof m.Counter && s !== c, true, "self by value: a copy");
  c.incr();
  eq([c.value, s.value], [26, 16], "the copy is apart");
  eq(m.Counter.from_pair(2, 3).value, 5, "a static function");
  eq(m.total([c, s]), 42, "instances in a Vec");
  m.bump(c, 4);
  eq(c.value, 30, "&mut of an instance is the object itself");
  const a = m.shared();
  a.incr();
  eq(m.shared().value, 101, "&mut returned: the same object");
  eq(c.hidden, undefined, "private functions are not methods");
  c.free();
  c.free();
  throws(() => c.incr(), Error, "the Counter was freed", "using a freed instance");
  throws(() => m.bump({}, 1), TypeError, "c: expected a Counter", "not an instance");
  eq(m.imports(), ["2.5", "2", "6", "5 10", "HI!"], "imports");
  const b = m.a_box(4);
  eq(b.twice(), 8, "an imported class's instance");
  const p = m.slow_add(1, 2);
  eq(p instanceof Promise, true, "a promise export returns a Promise");
  eq(await p, 3, "it resolves to the result");
  eq(await Promise.all([m.slow_add(1, 1), m.slow_add(2, 2), m.after(4)]), [2, 4, 50], "calls at once, one waiting for JS");
  try {
    await m.refuse("not today");
    throw new Error("refuse resolved");
  } catch (e) {
    eq(e instanceof Error && e.message, "not today", "an Err rejects");
  }
  try {
    await m.slow_add("x", 1);
    throw new Error("a bad argument resolved");
  } catch (e) {
    eq(e instanceof TypeError, true, "a bad argument rejects with a TypeError");
  }
  eq(await m.gather(10), 45, "async tasks inside");
  log("ok");
  __exit(0);
} catch (e) {
  __out(2, `${e}\n${e.stack || ""}\n`);
  __exit(1);
}
