#!/bin/bash
# Keep the client library local and dynamically linked. The source and hashes
# follow Homebrew spice-gtk 0.43_1, including the upstream macOS DRM fix.
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$PWD
arch=$(uname -m)
if [[ $(uname -s) != Darwin || ( $arch != arm64 && $arch != x86_64 ) ]]; then
    echo "Expected a native arm64 or x86_64 macOS build" >&2
    exit 1
fi
mkdir -p build/spice-cache build/spice-notices
cd build/spice-cache
build="$root/build"
notices="$build/spice-notices"
lib=libspice-client-glib-2.0.8.dylib
patchfile="$root/native/spicebridge.patch"
stamp="$arch:$(cat "$root/scripts/compilation/build-spice.sh" "$patchfile" | shasum -a 256)"
if [[ -f ready && $(cat ready) == "$stamp" && -f "$build/$lib" && -f "$notices/source.tar.gz" && -f out/src/spice-version.h ]] &&
    lipo "$build/$lib" -verify_arch "$arch" &&
    otool -L "$build/$lib" | awk '/^\t\//{print $1}' | while read -r dep; do
        [[ "$dep" == /usr/lib/* || "$dep" == /System/* || -f "$dep" ]] || exit 1
    done; then
    exit 0
fi
fetch() {
    local name=$1 sha=$2 url=$3
    if ! echo "$sha  $name" | shasum -a 256 -c --status 2>/dev/null; then
        curl --fail --silent --show-error --location --proto '=https' --retry 3 "$url" -o "$name"
        echo "$sha  $name" | shasum -a 256 -c
    fi
}
fetch spice.tar.xz cee26e5b2d22909f35b40a94398d1e863ca3962ee46494ca97aab206abc3203b \
    https://www.spice-space.org/download/gtk/spice-gtk-0.43.tar.xz
fetch drm.diff f2cc068e62d4310825f1107820fefb4c29c318acd45cabc4247528a91f7945be \
    https://gitlab.freedesktop.org/spice/spice-gtk/-/commit/02377912fe173e4af7714aef036d0555ee7531bc.diff
fetch pyparsing.tar.gz 928ae7e20211f3b6f3915a72f06a0cfd29ab9d24279dd6346b6b1a7146397d36 \
    https://files.pythonhosted.org/packages/e4/11/b213bebff182584360cb8d17c72c1677fec5c5c228de439e63bcf8ab1c8f/pyparsing-3.3.3.tar.gz

# Only regenerate disposable build trees. Keep the verified source downloads.
rm -rf -- spice-gtk-0.43 pyparsing-3.3.3 out
tar xf spice.tar.xz
tar xf pyparsing.tar.gz
patch -d spice-gtk-0.43 -p1 < drm.diff
patch -d spice-gtk-0.43 -p1 < "$patchfile"
cp spice-gtk-0.43/{AUTHORS,COPYING} drm.diff "$patchfile" "$root/scripts/compilation/build-spice.sh" "$notices/"
tar czf "$notices/source.tar.gz" spice-gtk-0.43
export PYTHONPATH="$PWD/pyparsing-3.3.3"
export PYTHONDONTWRITEBYTECODE=1
export CFLAGS="${CFLAGS:-} -arch $arch"
export CXXFLAGS="${CXXFLAGS:-} -arch $arch"
export LDFLAGS="${LDFLAGS:-} -arch $arch"
meson setup --prefix="$PWD/prefix" --libdir=lib --buildtype=release --wrap-mode=nodownload \
    -Dauto_features=disabled -Dbuiltin-mjpeg=true -Dopus=enabled -Dlz4=enabled -Dspice-common:tests=false out spice-gtk-0.43
ninja -C out "src/$lib"
lipo "out/src/$lib" -verify_arch "$arch"
cp "out/src/$lib" "$build/$lib"
install_name_tool -id "@loader_path/$lib" "$build/$lib"
codesign --force --sign - "$build/$lib"
echo "$stamp" > ready
