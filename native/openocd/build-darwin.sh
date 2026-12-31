#!/usr/bin/env bash
# Native Apple Silicon build from the already patched corresponding source archive.
# Requires Xcode Command Line Tools, autoconf, automake, GNU libtool, pkg-config and Node.
set -euo pipefail
[[ $(uname -sm) == "Darwin arm64" ]]
recipe=$(cd "$(dirname "$0")" && pwd)/build-darwin.sh
input=$(cd "${1:?Pass the directory containing emberprobe-openocd-source.tar.gz}" && pwd)
work=$(mktemp -d /tmp/emberprobe-darwin.XXXXXXXX)
trap 'chmod -R u+w "$work" && rm -rf "$work"' EXIT
cd "$work"
tar xzf "$input/emberprobe-openocd-source.tar.gz"
node - "$recipe" "$(clang --version | head -1)" "$(xcrun --show-sdk-version)" <<'JS'
const fs = require("fs"), assert = require("assert");
const digest = bytes => require("crypto").createHash("sha256").update(bytes).digest("hex");
const { files, identity } = require("./source-manifest.json");
for (const [name, hash] of Object.entries(files)) assert.equal(digest(fs.readFileSync(name)), hash, name);
assert.equal(files["recipes/build-lock.json"], identity.lockSha256);
for (const [name, {sha256}] of Object.entries(require("./recipes/build-lock.json").downloads))
    assert.equal(files["downloads/" + name], sha256, name);
const info = { platform: "darwin-arm64", identity, buildId: digest(JSON.stringify(identity)),
    recipeSha256: digest(fs.readFileSync(process.argv[2])), compiler: process.argv[3], sdk: process.argv[4] };
fs.writeFileSync("BUILD-INFO.json", JSON.stringify(info, null, 4) + "\n");
JS

export MACOSX_DEPLOYMENT_TARGET=11.0 CC=clang CFLAGS="-O2 -g0 -ffile-prefix-map=$work=."
export PKG_CONFIG_PATH= PKG_CONFIG_LIBDIR="$work/sdk/lib/pkgconfig"
export COPYFILE_DISABLE=1
out=$work/runtime
licenses=$out/distro-info/licenses
mkdir -p "$out/bin" "$out/libexec" "$licenses" "$PKG_CONFIG_LIBDIR"
mv BUILD-INFO.json "$out/"
tar xf downloads/libusb-1.0.29.tar.bz2
tar xf downloads/libftdi1-1.5.tar.bz2
unzip -q downloads/hidapi-0.15.0.zip
for dep in libusb-1.0.29 libftdi1-1.5 hidapi-hidapi-0.15.0; do
    mkdir "$licenses/$dep"
    for file in "$dep"/{AUTHORS*,COPYING*,LICENSE*}; do
        if [[ -f $file ]]; then cp "$file" "$licenses/$dep/"; fi
    done
done
mkdir "$licenses"/{openocd-0.12.0,jimtcl-0.84,libjaylink-0.5.0}
cp -R openocd/{COPYING,AUTHORS,LICENSES} "$licenses/openocd-0.12.0/"
cp openocd/jimtcl/{LICENSE,tcl.license.terms} "$licenses/jimtcl-0.84/"
cp openocd/src/jtag/drivers/libjaylink/{AUTHORS,COPYING} "$licenses/libjaylink-0.5.0/"

# Use executable-relative install names, including libftdi's reference to libusb.
(cd libusb-1.0.29 && ./configure --prefix="$work/sdk" --disable-static && make -j4 && make install)
usb=libusb-1.0.0.dylib
cp "sdk/lib/$usb" "$out/libexec/"
install_name_tool -id "@executable_path/../libexec/$usb" "$out/libexec/$usb"
ln -sf "$out/libexec/$usb" sdk/lib/libusb-1.0.dylib
rm -f sdk/lib/libusb-1.0.la
build_library() {
    name=$1 version=$2
    shift 2
    clang $CFLAGS -dynamiclib -install_name "@executable_path/../libexec/lib$name.dylib" \
        -o "$out/libexec/lib$name.dylib" "$@"
    ln -s "$out/libexec/lib$name.dylib" sdk/lib/
    printf 'Name: %s\nDescription: %s\nVersion: %s\nLibs: -L%s/sdk/lib -l%s\nCflags: -I%s/sdk/include\n' \
        "$name" "$name" "$version" "$work" "$name" "$work" > "$PKG_CONFIG_LIBDIR/$name.pc"
}
cp hidapi-hidapi-0.15.0/hidapi/hidapi.h libftdi1-1.5/src/ftdi.h sdk/include/
build_library hidapi 0.15.0 -Ihidapi-hidapi-0.15.0/hidapi hidapi-hidapi-0.15.0/mac/hid.c \
    -framework IOKit -framework CoreFoundation
sed -e 's/@MAJOR_VERSION@/1/g;s/@MINOR_VERSION@/5/g;s/@VERSION_STRING@/1.5/g;s/@SNAPSHOT_VERSION@//g' \
    libftdi1-1.5/src/ftdi_version_i.h.in > libftdi1-1.5/src/ftdi_version_i.h
build_library ftdi1 1.5 -Isdk/include/libusb-1.0 libftdi1-1.5/src/{ftdi,ftdi_stream}.c -Lsdk/lib -lusb-1.0
mv sdk/lib/pkgconfig/{ftdi1,libftdi1}.pc
for lib in "$out"/libexec/*.dylib; do codesign -f -s - "$lib"; done

cd openocd
bash bootstrap nosubmodule
./configure --prefix=/opt/openocd --datarootdir=/opt/openocd --disable-shared \
    --enable-internal-jimtcl --enable-internal-libjaylink --enable-cmsis-dap --enable-cmsis-dap-v2 \
    --enable-cmsis-dap-tcp --enable-jlink --enable-ftdi --disable-werror --disable-gccwarnings \
    --disable-dependency-tracking --disable-doxygen-html --disable-doxygen-pdf
for flag in CMSIS_DAP_TCP CMSIS_DAP_USB CMSIS_DAP_HID JLINK FTDI CH347 HLADAPTER_STLINK CKLINK; do
    grep -q "^#define BUILD_$flag 1" config.h || { echo "Missing $flag"; exit 1; }
done
make -j4 MAKEINFO=true
make install-data DESTDIR="$work/install" MAKEINFO=true
cp -R "$work/install/opt/openocd/openocd" "$out/"
strip -o "$out/bin/openocd" src/openocd
codesign -f -s - "$out/bin/openocd"
cd "$out"
env -i PATH=/usr/bin:/bin bin/openocd -c 'echo [adapter list]' -c shutdown
env -i PATH=/usr/bin:/bin bin/openocd -c noinit -f interface/cmsis-dap.cfg -c "transport select swd" -f target/stm32c5x.cfg -c shutdown
otool -L bin/openocd libexec/*.dylib
tar czf "$input/darwin-arm64.tar.gz" .
