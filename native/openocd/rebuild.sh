#!/usr/bin/env bash
# Recompile both complete applications from the locked upstream 782e24ef5 snapshot, offline.
# Inputs and scope are pinned to this upgrade only. build.sh remains the full xPack recipe.
set -euo pipefail
recipe=$(cd "$(dirname "$0")" && pwd)
inputs=$(realpath "${1:?Pass a directory of locked inputs}")
base=$(realpath -m "${2:?Pass a new build directory}")
[[ $base =~ ^[a-zA-Z0-9_./-]+$ && ! -e $base && $(uname -sm) == 'Linux x86_64' ]]
cd "$inputs"
sha256sum -c - <<'HASHES'
669aa377f266fdc0b558bbf207fa7ec23da3314de134b353f77a6f10d96bb9e5  openocd-782e24ef5.tar.gz
732957b4587c6d8e1ac16add014ed7a0d195dacc63195118493809c5830e9753  emberprobe-openocd-source.tar.gz
e44650748c0844628b02e6af7c629c612721950baa749d9c2568e5f013684db5  openocd-linux-x64.tar.gz
d5f3cc004c4d6b9f47a0a9c5b262cba4b5207e641fefb92440985172ea65bba5  openocd-win32-x64.tar.gz
d27b09c677cefde24bdaacdde045d35ea1a391fbb5b4525d057e1974af912c4d  gcc.tar.gz
f6b185fef3031d4f79b4fd69a838a383ac08bc5e6eee11ea33ee9404d4d85345  mingw.tar.gz
76b8413920d91a9a4289f99839933d0d30095e0ec12b05bb4f1a7f27e5ef4a55  libc6-dev.deb
0ee0f0bfcd7b59ffda1dbc76ef58fa79512913204f2a336206467bfbf45bc69f  libc6.deb
c512f30f5abe413464b79ed23b54958df8cc104446c3ae93d83d28e23728a571  linux-libc-dev.deb
8d44ad2c4e9f963814011e47a3ed12a039eb2be0db041105676360b514641f62  patchelf.deb
HASHES
mkdir "$base"
cd "$base"
mkdir archive linux win gcc mingw sdk output
tar -xzf "$inputs/emberprobe-openocd-source.tar.gz" -C archive
tar -xzf "$inputs/openocd-linux-x64.tar.gz" -C linux
tar -xzf "$inputs/openocd-win32-x64.tar.gz" -C win
rm -rf archive/openocd archive/runtime-script-overrides
mkdir archive/openocd
tar -xzf "$inputs/openocd-782e24ef5.tar.gz" -C archive/openocd
for patch in "$recipe"/0001-*.patch "$recipe"/0003-*.patch "$recipe"/0004-*.patch "$recipe"/0005-*.patch "$recipe"/0006-*.patch "$recipe"/0007-*.patch "$recipe"/0008-*.patch "$recipe"/0009-*.patch "$recipe"/0010-*.patch; do
    patch --batch --fuzz=0 -p1 -d archive/openocd < "$patch"
done
tar -xzf "$inputs/gcc.tar.gz" -C gcc --strip-components=1
tar -xzf "$inputs/mingw.tar.gz" -C mingw --strip-components=1
for deb in libc6 libc6-dev linux-libc-dev patchelf; do dpkg-deb -x "$inputs/$deb.deb" sysroot; done
unzip -q archive/downloads/hidapi-0.15.0.zip -d sdk
tar -xf archive/downloads/libusb-1.0.29.tar.bz2 -C sdk
tar -xf archive/downloads/libftdi1-1.5.tar.bz2 -C sdk

compile() (
    platform=$1
    build=$base/build-$platform
    src=$build/openocd
    sdk=$base/sdk
    export CCACHE_DIR=$build/ccache CCACHE_DISABLE=1
    inc=$build/include
    lib=$build/lib
    mkdir -p "$inc" "$lib/pkgconfig"
    if ! test -d "$src"; then cp -a "$base/archive/openocd" "$src"; fi
    cp "$sdk/libusb-1.0.29/libusb/libusb.h" "$sdk/libftdi1-1.5/src/ftdi.h" "$sdk/hidapi-hidapi-0.15.0/hidapi/hidapi.h" "$inc/"
    export PKG_CONFIG_LIBDIR=$lib/pkgconfig PKG_CONFIG_PATH=
    export CPPFLAGS="-I$inc" CFLAGS="-O2 -g0 -ffile-prefix-map=$src=."
    export LDFLAGS="-L$lib -static-libgcc"
    pc() {
      printf 'Name: %s\nDescription: %s\nVersion: %s\nLibs: -L%s %s\nCflags: -I%s\n' "$1" "$1" "$2" "$lib" "$3" "$inc" > "$lib/pkgconfig/$1.pc"
    }
    pc libusb-1.0 1.0.29 -lusb-1.0
    pc libftdi1 1.5 -lftdi1
    options=(--prefix=/opt/openocd --datarootdir=/opt/openocd --enable-internal-jimtcl --enable-internal-libjaylink
     --enable-cmsis-dap --enable-cmsis-dap-v2 --enable-cmsis-dap-tcp --enable-jlink --enable-ftdi
     --enable-amtjtagaccel --enable-parport --enable-gw16012 --disable-werror --disable-gccwarnings --disable-wextra
     --disable-debug --disable-dependency-tracking --disable-doxygen-html --disable-doxygen-pdf --disable-shared)
    case "$platform" in
     linux)
        export PATH="$base/gcc/bin:$PATH"
        sys=$base/sysroot
        # Resolve absolute Debian multiarch symlinks against the extracted sysroot.
        for file in "$sys"/usr/lib/x86_64-linux-gnu/*.so; do
            if [[ -L $file && $(readlink "$file") == /lib/* ]]; then ln -sfn "$sys$(readlink "$file")" "$file"; fi
        done
        export CC="gcc --sysroot=$sys -B$sys/usr/lib/x86_64-linux-gnu/ -isystem $sys/usr/include/x86_64-linux-gnu"
        export LDFLAGS="$LDFLAGS -L$sys/usr/lib/x86_64-linux-gnu -L$sys/lib/x86_64-linux-gnu -Wl,-rpath-link,$base/linux/libexec:$sys/lib/x86_64-linux-gnu"
        for so in "$base"/linux/libexec/*.so.?.*; do ln -sf "$so" "$lib/$(basename "${so%%.so.*}").so"; done
        pc hidapi-hidraw 0.15.0 "-lhidapi-hidraw -ludev"
        options+=(--enable-ep93xx --enable-at91rm9200 --enable-bcm2835gpio --enable-imx_gpio --enable-sysfsgpio
         --enable-linuxspidev --enable-xlnx-xvc --enable-buspirate)
        ;;
     win)
        export PATH="$base/mingw/bin:$PATH"
        export CC=x86_64-w64-mingw32-gcc
        export LDFLAGS="$LDFLAGS -Wl,--no-insert-timestamp"
        for dll in "$base"/win/bin/*.dll; do ln -sf "$dll" "$lib/$(basename "$dll")"; done
        "$CC" -O2 -I"$inc" -I"$sdk/hidapi-hidapi-0.15.0/hidapi" -c "$sdk/hidapi-hidapi-0.15.0/windows/hid.c" -o "$build/hid.o"
        x86_64-w64-mingw32-ar rcs "$lib/libhidapi.a" "$build/hid.o"
        pc hidapi 0.15.0 -lhidapi
        options+=(--host=x86_64-w64-mingw32 --disable-buspirate --disable-parport-ppdev)
        ;;
     *) exit 2;;
    esac
    cd "$src"
    if ! test -x configure; then bash bootstrap nosubmodule; fi
    ./configure "${options[@]}"
    for flag in CMSIS_DAP_TCP CMSIS_DAP_USB CMSIS_DAP_HID JLINK FTDI CH347 HLADAPTER_STLINK CKLINK; do
        grep -q "^#define BUILD_$flag 1" config.h || { echo "Missing $flag"; exit 1; }
    done
    make -j8 MAKEINFO=true
    make install-data DESTDIR="$build/install" MAKEINFO=true
    if [[ $platform == linux ]]; then
        strip -o "$build/openocd.bin" src/openocd
        "$base/sysroot/usr/bin/patchelf" --force-rpath --set-rpath '$ORIGIN/../libexec' "$build/openocd.bin"
    else
        x86_64-w64-mingw32-strip -o "$build/openocd.exe" src/openocd.exe
    fi
)
compile linux >linux.log 2>&1 &
linux_pid=$!
compile win >win.log 2>&1 &
win_pid=$!
failure=0
wait "$linux_pid" || { tail -40 linux.log >&2; failure=1; }
wait "$win_pid" || { tail -40 win.log >&2; failure=1; }
(( failure == 0 ))
linux/bin/openocd -c 'echo [adapter list]' -c shutdown >original.txt 2>&1
install -m 755 build-linux/openocd.bin linux/bin/openocd
install -m 755 build-win/openocd.exe win/bin/openocd.exe
rm -rf linux/openocd/scripts win/openocd/scripts linux/distro-info/emberprobe-targets.json win/distro-info/emberprobe-targets.json
cp -a build-linux/install/opt/openocd/openocd/scripts linux/openocd/scripts
cp -a build-win/install/opt/openocd/openocd/scripts win/openocd/scripts
linux/bin/openocd -c 'echo [adapter list]' -c shutdown >rebuilt.txt 2>&1
# Every adapter available in the previous runtime must remain available after upgrading.
LC_ALL=C comm -23 <(tail -n+2 original.txt | LC_ALL=C sort) <(tail -n+2 rebuilt.txt | LC_ALL=C sort) >missing-adapters.txt
if [[ -s missing-adapters.txt ]]; then
    echo "Regressed adapters:" >&2
    cat missing-adapters.txt >&2
    exit 1
fi
node "$recipe/prepare-build.js" rebuild "$base" "$base/archive" "$base/output"
