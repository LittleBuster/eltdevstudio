#pragma once

#include <node_api.h>
#include <cstdint>
#include <string>
#include <vector>

namespace js {

inline napi_value property(napi_env env, napi_value obj, const char* name) {
    napi_value value = nullptr;
    if (obj) napi_get_named_property(env, obj, name, &value);
    return value;
}

inline std::string string(napi_env env, napi_value value, size_t limit = 1024 * 1024) {
    size_t bytes = 0;
    if (!value || napi_get_value_string_utf8(env, value, nullptr, 0, &bytes) != napi_ok ||
        bytes > limit) return {};
    std::string result(bytes, '\0');
    napi_get_value_string_utf8(env, value, result.data(), bytes + 1, &bytes);
    return result;
}

inline int integer(napi_env env, napi_value value) {
    int32_t result = 0;
    if (value) napi_get_value_int32(env, value, &result);
    return result;
}

inline bool boolean(napi_env env, napi_value value) {
    bool result = false;
    if (value) napi_get_value_bool(env, value, &result);
    return result;
}

struct Options {
    napi_env env;
    napi_value obj;
    napi_value get(const char* key) const { return property(env, obj, key); }
    std::string text(const char* key) const { return string(env, get(key)); }
    int number(const char* key) const { return integer(env, get(key)); }
    bool flag(const char* key) const { return boolean(env, get(key)); }
    std::vector<std::string> strings(const char* key) const {
        std::vector<std::string> result;
        napi_value list = get(key);
        uint32_t length = 0;
        if (napi_get_array_length(env, list, &length) != napi_ok) return result;
        for (uint32_t i = 0; i < length && i < 32; ++i) {
            napi_value value = nullptr;
            napi_get_element(env, list, i, &value);
            result.push_back(string(env, value, 64));
        }
        return result;
    }
};

struct Object {
    napi_env env;
    napi_value value;

    Object(napi_env env, const char* type) : env(env) {
        napi_create_object(env, &value);
        text("type", type);
    }

    void set(const char* name, napi_value field) {
        napi_set_named_property(env, value, name, field);
    }
    void text(const char* name, const char* data, size_t length = NAPI_AUTO_LENGTH) {
        napi_value field;
        napi_create_string_utf8(env, data, length, &field);
        set(name, field);
    }
    void number(const char* name, int num) {
        napi_value field;
        napi_create_int32(env, num, &field);
        set(name, field);
    }
    void bytes(const char* name, uint64_t count) {
        napi_value field;
        napi_create_double(env, static_cast<double>(count), &field);
        set(name, field);
    }
    void flag(const char* name, bool on) {
        napi_value field;
        napi_get_boolean(env, on, &field);
        set(name, field);
    }
    uint8_t* pixels(size_t bytes) {
        napi_value buf;
        void* data = nullptr;
        if (napi_create_buffer(env, bytes, &data, &buf) != napi_ok) return nullptr;
        set("data", buf);
        return static_cast<uint8_t*>(data);
    }
};

} // namespace js
