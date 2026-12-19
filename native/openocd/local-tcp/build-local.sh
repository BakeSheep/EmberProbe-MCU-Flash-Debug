#!/usr/bin/env bash
# Local Windows x64 CMSIS-DAP test build only. Run from Ubuntu on WSL2.
set -euo pipefail
dir=$(cd "$(dirname "$0")" && pwd)
archive="$dir/../emberprobe-openocd-source.tar.gz"
cache=${EMBERPROBE_OPENOCD_BUILD_DIR:-$HOME/.cache/emberprobe-openocd-release}
image=ilegeul/debian@sha256:bce3e1f8db63c5fe3ad382bfcaeb8b595214b90b45facf9170de96e2c76334e9
dest=${1:?Pass an unused output directory}
test ! -e "$dest" || { echo "Refusing to overwrite $dest" >&2; exit 1; }
test -f "$cache/p1-win32-deps/lib/libusb-1.0.a"
digest=$(node -p "require(process.argv[1]).source.sha256" "$dir/../../../resources/openocd-targets-manifest.json")
echo "$digest  $archive" | sha256sum -c -
base=$(mktemp -d "$HOME/openocd-local.XXXXXXXX")
echo "Build tree and logs: $base"
tar -xzf "$archive" -C "$base" ./openocd
src="$base/openocd"
grep -q "static const uint8_t pipeline_v1" "$src/src/jtag/drivers/cmsis_dap_tcp.c"
python3 "$dir/check-io.py" "$src/src/jtag/drivers/cmsis_dap_tcp.c"
docker run --rm --pull=never --network none -v "$cache:/cache:ro" -v "$base:/work" \
    -w /work/openocd -u "$(id -u):$(id -g)" "$image" bash -ec '
export PATH=/cache/xpacks-store/@xpack-dev-tools/mingw-w64-gcc/14.2.0-1.1/.content/bin:$PATH
sed "s|^prefix=.*|prefix=/cache/p1-win32-deps|" /cache/p1-win32-deps/lib/pkgconfig/libusb-1.0.pc >/work/libusb-1.0.pc
export PKG_CONFIG_LIBDIR=/work HOME=/work
x86_64-w64-mingw32-gcc --version
bash bootstrap nosubmodule >/work/boot.log 2>&1 || { tail -30 /work/boot.log; exit 1; }
./configure --host=x86_64-w64-mingw32 --enable-internal-jimtcl --enable-cmsis-dap-tcp \
    --enable-cmsis-dap-v2 --disable-werror --disable-doxygen-html --disable-doxygen-pdf \
    --disable-shared CFLAGS="-O2 -g0" LDFLAGS="-static -static-libgcc" >/work/configure.log 2>&1 || { tail -30 /work/configure.log; exit 1; }
grep -q "define BUILD_CMSIS_DAP_TCP 1" config.h
grep -q "define BUILD_CMSIS_DAP_USB 1" config.h
make -j8 MAKEINFO=true CPPFLAGS=-I/cache/p1-win32-deps/include/libusb-1.0 >/work/make.log 2>&1 || { tail -30 /work/make.log; exit 1; }
x86_64-w64-mingw32-strip -o /work/openocd.exe src/openocd.exe
x86_64-w64-mingw32-objdump -p /work/openocd.exe | grep "DLL Name"
'
mkdir -p "$(dirname "$dest")"
mkdir "$dest"
mkdir -p "$dest/bin" "$dest/share/openocd"
cp "$base/openocd.exe" "$dest/bin/"
cp -R "$src/tcl" "$dest/share/openocd/scripts"
cp -R "$src/COPYING" "$src/LICENSES" "$dest/"
sha256sum "$dest/bin/openocd.exe"

