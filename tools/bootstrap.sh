#!/bin/sh
# Bootstraps fero from an earlier release: the release in
# tools/bootstrap-version (downloaded and verified, or $FERO_BOOTSTRAP) builds
# stage1 from compiler/ with this checkout's std, stage1 builds stage2, stage2
# builds stage3; stage2 and stage3 must be byte-identical.
#
#   tools/bootstrap.sh [outdir]      (output: outdir/stage2/fero)
set -e
cd "$(dirname "$0")/.."
root=$PWD
out=${1:-$(mktemp -d)}
mkdir -p "$out/stage1" "$out/stage2" "$out/stage3"
exe=
ext=tar.gz
case "$(uname -s)" in
Darwin) os=macos ;;
Linux) os=linux ;;
MINGW* | MSYS* | CYGWIN*) os=windows exe=.exe ext=zip ;;
*) echo "bootstrap: unsupported host $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
arm64 | aarch64) arch=arm64 ;;
x86_64 | amd64) arch=x64 ;;
*) echo "bootstrap: unsupported host $(uname -m)" >&2; exit 1 ;;
esac
if [ $os = windows ]; then
	FERO_STD=$(cygpath -m "$root/lib/std")
else
	FERO_STD=$root/lib/std
fi
export FERO_STD

boot=${FERO_BOOTSTRAP:-}
if [ -z "$boot" ]; then
	v=$(cat tools/bootstrap-version)
	dir=$out/boot
	mkdir -p "$dir"
	url=https://github.com/fero-lang/fero/releases/download/$v
	if [ ! -f "$dir/SHA256SUMS" ]; then
		curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o "$dir/SHA256SUMS" "$url/SHA256SUMS"
	fi
	if grep -q " fero-$v-$os-$arch\.$ext\$" "$dir/SHA256SUMS"; then
		pkg=fero-$v-$os-$arch
		binname=fero$exe
	else
		# Transition bootstrap releases prior to v0.3.0 packaged bin/navi.
		pkg=navi-$v-$os-$arch
		binname=navi$exe
	fi
	boot=$dir/$pkg/bin/$binname
	if [ ! -x "$boot" ]; then
		curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o "$dir/$pkg.$ext" "$url/$pkg.$ext"
		if command -v sha256sum > /dev/null; then sum="sha256sum"; else sum="shasum -a 256"; fi
		(cd "$dir" && grep " $pkg.$ext\$" SHA256SUMS | $sum -c -)
		if [ $ext = zip ]; then
			if command -v unzip > /dev/null; then
				(cd "$dir" && unzip -q "$pkg.$ext")
			else
				(cd "$dir" && "$(cygpath -u "$SYSTEMROOT")/System32/tar.exe" -xf "$pkg.$ext")
			fi
		else
			tar xzf "$dir/$pkg.$ext" -C "$dir"
		fi
	fi
fi
echo "bootstrap: $boot"
"$boot" build -o "$out/stage1/fero$exe" compiler
"$out/stage1/fero$exe" build -o "$out/stage2/fero$exe" compiler
"$out/stage2/fero$exe" build -o "$out/stage3/fero$exe" compiler
cmp "$out/stage2/fero$exe" "$out/stage3/fero$exe"
echo "stage2 == stage3 ($out/stage2/fero$exe)"
