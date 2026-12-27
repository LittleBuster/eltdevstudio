#pragma once

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>

#include <spice-client.h>

// The data pointer is owned by SPICE until display-primary-destroy. Only
// sample it on the GLib thread, between iterations of the main context.
struct Surface {
    const uint8_t* data = nullptr;
    int width = 0, height = 0, stride = 0, format = 0;
    int x = 0, y = 0, right = 0, bottom = 0;

    bool ready() const { return data && right > x && bottom > y; }
    int w() const { return right - x; }
    int h() const { return bottom - y; }
    void clearDamage() { right = bottom = 0; }

    bool create(int fmt, int width, int height, int stride, const void* ptr) {
        *this = {};
        const bool narrow = fmt == SPICE_SURFACE_FMT_16_555 || fmt == SPICE_SURFACE_FMT_16_565;
        if (!narrow && fmt != SPICE_SURFACE_FMT_32_xRGB && fmt != SPICE_SURFACE_FMT_32_ARGB)
            return false;
        if (!ptr || width <= 0 || height <= 0 || width > 16384 || height > 16384 ||
            width * height > 32 * 1024 * 1024 ||
            stride < width * (narrow ? 2 : 4) || stride > 128 * 1024)
            return false;
        *this = {static_cast<const uint8_t*>(ptr), width, height, stride, fmt};
        invalidate(0, 0, width, height);
        return true;
    }

    // Merge overlapping updates and throttle copies, never drop dirty pixels.
    void invalidate(int left, int top, int w, int h) {
        if (!data || w <= 0 || h <= 0) return;
        const int r = std::min<int64_t>(width, int64_t(left) + w);
        const int b = std::min<int64_t>(height, int64_t(top) + h);
        left = std::max(0, left);
        top = std::max(0, top);
        if (r <= left || b <= top) return;
        const bool dirty = ready();
        x = dirty ? std::min(x, left) : left;
        y = dirty ? std::min(y, top) : top;
        right = std::max(right, r);
        bottom = std::max(bottom, b);
    }

    // Output tightly packed BGRX. The fragment shader supplies opaque alpha.
    void copy(uint8_t* out) const {
        const size_t rowSize = size_t(w()) * 4;
        for (int row = y; row < bottom; ++row, out += rowSize) {
            const auto* src = data + size_t(row) * stride;
            if (format == SPICE_SURFACE_FMT_32_xRGB || format == SPICE_SURFACE_FMT_32_ARGB) {
                std::memcpy(out, src + x * 4, rowSize);
                continue;
            }
            const int bits = format == SPICE_SURFACE_FMT_16_565 ? 6 : 5;
            for (int col = x; col < right; ++col) {
                uint16_t p;
                std::memcpy(&p, src + col * 2, sizeof(p));
                auto* pixel = out + (col - x) * 4;
                pixel[0] = (p & 31) * 255 / 31;
                pixel[1] = bits == 6 ? ((p >> 5) & 63) * 255 / 63 : ((p >> 5) & 31) * 255 / 31;
                pixel[2] = ((p >> (5 + bits)) & 31) * 255 / 31;
                pixel[3] = 255;
            }
        }
    }
};
