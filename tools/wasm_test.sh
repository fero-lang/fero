#!/bin/sh
# The tests of js-wasm32 (docs/wasm.md): tests/run but for what a browser
# has not (files, sockets, processes, C functions, assembly), and
# tests/wasm (std::js, the DOM), each run in a headless browser (fero test
# finds Chrome or Chromium, else Firefox; FERO_BROWSER names one), and the
# library tests/wasm/export_lib called from JS.
#
#   tools/wasm_test.sh path/to/fero
set -e
fero=${1:-fero}
cd "$(dirname "$0")/.."
skip=" asm async_runtime atomic atomics c_abi c_callback c_link c_many_args c_narrow c_variadic catch chan_many cli cli_more env_process fs_ops hpack http http2 http2_abuse http_client_pool http_server_panic http_timeout io_adapters log_builder net net_deadline never_fallback os os_unix panics rand_os static_data std_edges sync_prims syntax_forms threads timers tls tls_server unicode_os url windows_ext "
files=""
for f in tests/test/*.fr; do
	n=$(basename "$f" .fr)
	case "$skip" in *" $n "*) continue ;; esac
	files="$files $f"
done
for f in tests/wasm/*.fr; do
	files="$files $f"
done
fail=0
for f in $files; do
	if out=$("$fero" test --target js-wasm32 --timeout 2m "$f" 2>&1); then
		echo "ok   $f ($(echo "$out" | grep -E '^[0-9]+ passed' | tail -1))"
	else
		echo "FAIL $f"
		echo "$out" | grep -v '^ok ' | tail -20
		fail=1
	fi
done
# A library's exports (docs/wasm-bindgen.md): fero build makes the module,
# its JS and TypeScript; test.js calls them in a headless browser (fero
# wasm-page), and the declarations are as expected.
lib=tests/wasm/export_lib
out=$(mktemp -d)
# (fero from the library's directory: a relative path made absolute.)
case "$fero" in
*/*) fero_abs=$(cd "$(dirname "$fero")" && pwd)/$(basename "$fero") ;;
*) fero_abs=$fero ;;
esac
if (cd $lib && "$fero_abs" build --target js-wasm32 -o "$out/export_lib.wasm") >"$out/build.log" 2>&1 &&
	cp $lib/*.js "$out/" && "$fero" wasm-page "$out" test.js >"$out/run.log" 2>&1 &&
	cmp -s "$out/export_lib.d.ts" $lib/expected.d.ts; then
	echo "ok   $lib"
else
	echo "FAIL $lib"
	cat "$out/build.log" "$out/run.log" | tail -20
	diff $lib/expected.d.ts "$out/export_lib.d.ts" | head -20
	fail=1
fi
rm -rf "$out"
exit $fail
