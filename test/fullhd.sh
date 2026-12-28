#!/bin/sh
# Run in a separate terminal, interrupt with Ctrl+C. Uses a disposable, offline
# x86 guest; the SPICE server is exposed only through localhost on the Mac.
set -eu
cd "$(dirname "$0")"
work=$(mktemp -d)
container=sb512-fullhd-$$
cleanup() {
  docker stop -t 1 "$container" >/dev/null 2>&1 || true
  rm "$work/test.vv"
  rmdir "$work"
}
cat > "$work/test.vv" <<'VV'
[virt-viewer]
type=spice
host=127.0.0.1
port=51241
title=Eltex Developer Studio Full HD
VV
trap cleanup EXIT
trap 'exit 130' INT TERM
echo "After the guest starts, open: $work/test.vv"
docker run --name "$container" --rm -p 127.0.0.1:51241:5900 \
  -v "$PWD/display.asm:/display.asm:ro" debian:13-slim sh -ec '
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    qemu-system-x86 seabios qemu-system-modules-spice nasm >/dev/null
  nasm -f bin /display.asm -o /display.img
  truncate -s 1474560 /display.img
  echo "Booting 1920x1080 test guest on port 51241..."
  exec qemu-system-x86_64 -machine pc,accel=tcg -m 128M -nic none \
    -vga qxl -display none -monitor none -serial none -device usb-ehci -device usb-tablet \
    -drive file=/display.img,format=raw,if=floppy,readonly=on -boot a \
    -spice port=5900,addr=0.0.0.0,disable-ticketing=on'
