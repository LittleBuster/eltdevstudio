#include "surface.hpp"

#include <cassert>
#include <climits>

int main() {
    // Two rows of four BGRX pixels with a padding pixel at the end of each.
    const uint32_t rows[] = {1, 2, 3, 4, 99, 5, 6, 7, 8, 99};
    Surface s;
    assert(!s.ready());
    assert(s.create(SPICE_SURFACE_FMT_32_xRGB, 4, 2, 20, rows));
    assert(s.ready() && s.x == 0 && s.y == 0 && s.w() == 4 && s.h() == 2);
    uint32_t pixels[8]{};
    s.copy(reinterpret_cast<uint8_t*>(pixels));
    for (unsigned i = 0; i < 8; ++i) assert(pixels[i] == i + 1);
    s.clearDamage();
    s.invalidate(3, 1, INT_MAX, 1);
    s.invalidate(2, 0, 1, 1);
    assert(s.x == 2 && s.y == 0 && s.w() == 2 && s.h() == 2);
    s.copy(reinterpret_cast<uint8_t*>(pixels));
    assert(pixels[0] == 3 && pixels[1] == 4 && pixels[2] == 7 && pixels[3] == 8);
    s.clearDamage();
    s.invalidate(4, 0, 1, 1);
    s.invalidate(-3, -3, 1, 1);
    s.invalidate(1, 0, -1, 1);
    assert(!s.ready());
    s.invalidate(-1, -1, 2, 2);
    assert(s.x == 0 && s.y == 0 && s.w() == 1 && s.h() == 1);

    for (int format : {SPICE_SURFACE_FMT_16_555, SPICE_SURFACE_FMT_16_565}) {
        const bool rgb565 = format == SPICE_SURFACE_FMT_16_565;
        const uint16_t rgb[] = {uint16_t(rgb565 ? 0xf800 : 0x7c00),
                                uint16_t(rgb565 ? 0x07e0 : 0x03e0), 0x001f};
        assert(s.create(format, 3, 1, 6, rgb));
        s.copy(reinterpret_cast<uint8_t*>(pixels));
        assert(pixels[0] == 0xffff0000 && pixels[1] == 0xff00ff00 && pixels[2] == 0xff0000ff);
    }
    assert(!s.create(SPICE_SURFACE_FMT_32_ARGB, 4, 2, 12, rows));
    assert(!s.create(SPICE_SURFACE_FMT_32_ARGB, INT_MAX, INT_MAX, 16, rows));
    assert(!s.create(SPICE_SURFACE_FMT_32_ARGB, 4, 2, 16, nullptr));
    assert(!s.create(SPICE_SURFACE_FMT_INVALID, 4, 2, 16, rows));
    assert(!s.ready());
}
