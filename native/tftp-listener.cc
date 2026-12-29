#include "node.hpp"

#include <uv.h>
#include <arpa/inet.h>
#include <cerrno>
#include <cmath>
#include <cstring>
#include <fcntl.h>
#include <ifaddrs.h>
#include <memory>
#include <net/if.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

namespace {

// Darwin allows a wildcard bind to UDP 69 where binding a specific address
// may return EACCES. Scope reception to one local interface at the kernel,
// then require the exact unicast destination from recvmsg before calling JS.
// For clients requiring replies from the listening port, sendmsg also pins
// the source IP instead of letting the wildcard socket select a different one.
unsigned interfaceIndex(in_addr address) {
    ifaddrs* list = nullptr;
    if (getifaddrs(&list) != 0) return 0;
    unsigned index = 0;
    for (auto* entry = list; entry; entry = entry->ifa_next) {
        if (!entry->ifa_addr || entry->ifa_addr->sa_family != AF_INET || !(entry->ifa_flags & IFF_UP)) continue;
        auto* local = reinterpret_cast<sockaddr_in*>(entry->ifa_addr);
        if (local->sin_addr.s_addr == address.s_addr) {
            index = if_nametoindex(entry->ifa_name);
            break;
        }
    }
    freeifaddrs(list);
    return index;
}

bool matches(msghdr& message, in_addr address) {
    if (message.msg_flags & (MSG_TRUNC | MSG_CTRUNC)) return false;
    for (auto* p = CMSG_FIRSTHDR(&message); p; p = CMSG_NXTHDR(&message, p)) {
        if (p->cmsg_level != IPPROTO_IP || p->cmsg_type != IP_RECVDSTADDR) continue;
        if (p->cmsg_len != CMSG_LEN(sizeof(in_addr))) return false;
        return std::memcmp(CMSG_DATA(p), &address, sizeof(address)) == 0;
    }
    return false;
}

struct Listener {
    napi_env env;
    napi_ref onMessage = nullptr, onError = nullptr;
    uv_poll_t* poll = nullptr;
    bool cleanupHook = false;
    in_addr address{};
    int fd = -1;

    explicit Listener(napi_env env) : env(env) {}
    ~Listener() { stop(); }

    static void cleanup(void* data) {
        auto* self = static_cast<Listener*>(data);
        self->cleanupHook = false;
        self->stop();
    }

    void stop() {
        if (cleanupHook) {
            napi_remove_env_cleanup_hook(env, cleanup, this);
            cleanupHook = false;
        }
        if (poll) {
            poll->data = nullptr;
            uv_poll_stop(poll);
            uv_close(reinterpret_cast<uv_handle_t*>(poll), [](uv_handle_t* h) {
                delete reinterpret_cast<uv_poll_t*>(h);
            });
            poll = nullptr;
        }
        if (fd >= 0) ::close(fd);
        fd = -1;
        if (onMessage) napi_delete_reference(env, onMessage);
        if (onError) napi_delete_reference(env, onError);
        onMessage = onError = nullptr;
    }

    int bindSocket(uint16_t port) {
        const unsigned index = interfaceIndex(address);
        if (!index) return UV_EADDRNOTAVAIL;
        fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
        if (fd < 0) return uv_translate_sys_error(errno);
        const int yes = 1;
        sockaddr_in local{};
        local.sin_len = sizeof(local);
        local.sin_family = AF_INET;
        local.sin_port = htons(port);
        local.sin_addr.s_addr = htonl(INADDR_ANY);
        if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 || fcntl(fd, F_SETFL, O_NONBLOCK) < 0 ||
            setsockopt(fd, IPPROTO_IP, IP_BOUND_IF, &index, sizeof(index)) < 0 ||
            setsockopt(fd, IPPROTO_IP, IP_RECVDSTADDR, &yes, sizeof(yes)) < 0 ||
            bind(fd, reinterpret_cast<sockaddr*>(&local), sizeof(local)) < 0)
            return uv_translate_sys_error(errno);
        uv_loop_t* loop = nullptr;
        if (napi_get_uv_event_loop(env, &loop) != napi_ok) return UV_EIO;
        auto handle = std::make_unique<uv_poll_t>();
        const int status = uv_poll_init_socket(loop, handle.get(), fd);
        if (status < 0) return status;
        poll = handle.release();
        poll->data = this;
        return uv_poll_start(poll, UV_READABLE, readable);
    }

    int sendPacket(void* bytes, size_t size, sockaddr_in& peer) {
        if (fd < 0) return UV_EBADF;
        iovec vec{bytes, size};
        alignas(cmsghdr) unsigned char control[CMSG_SPACE(sizeof(in_pktinfo))]{};
        msghdr message{};
        message.msg_name = &peer;
        message.msg_namelen = sizeof(peer);
        message.msg_iov = &vec;
        message.msg_iovlen = 1;
        message.msg_control = control;
        message.msg_controllen = sizeof(control);
        auto* header = CMSG_FIRSTHDR(&message);
        header->cmsg_level = IPPROTO_IP;
        header->cmsg_type = IP_PKTINFO;
        header->cmsg_len = CMSG_LEN(sizeof(in_pktinfo));
        // A nonzero ipi_ifindex overrides both the source choice and IP_BOUND_IF.
        in_pktinfo info{};
        info.ipi_spec_dst = address;
        std::memcpy(CMSG_DATA(header), &info, sizeof(info));
        ssize_t sent;
        do {
            sent = sendmsg(fd, &message, 0);
        } while (sent < 0 && errno == EINTR);
        if (sent < 0) return uv_translate_sys_error(errno);
        return static_cast<size_t>(sent) == size ? 0 : UV_EIO;
    }

    void notify(napi_ref callback, size_t count = 0, napi_value* args = nullptr) {
        napi_value receiver, fn;
        if (napi_get_global(env, &receiver) != napi_ok ||
            napi_get_reference_value(env, callback, &fn) != napi_ok) return;
        napi_make_callback(env, nullptr, receiver, fn, count, args, nullptr);
    }

    static void readable(uv_poll_t* handle, int status, int) {
        auto* self = static_cast<Listener*>(handle->data);
        if (!self) return;
        auto env = self->env;
        napi_handle_scope scope;
        if (napi_open_handle_scope(env, &scope) != napi_ok) return;
        if (status < 0) {
            uv_poll_stop(handle);
            self->notify(self->onError);
        } else {
            // A callback can synchronously close the listener. Bound the work
            // per tick so a flood of datagrams cannot monopolize the UI loop.
            for (int n = 0; n < 32 && handle->data; ++n) {
                if (!self->receive()) break;
            }
        }
        napi_close_handle_scope(env, scope);
    }

    bool receive() {
        char packet[512];
        alignas(cmsghdr) unsigned char control[CMSG_SPACE(sizeof(in_addr))]{};
        sockaddr_in from{};
        iovec vec{packet, sizeof(packet)};
        msghdr message{};
        message.msg_name = &from;
        message.msg_namelen = sizeof(from);
        message.msg_iov = &vec;
        message.msg_iovlen = 1;
        message.msg_control = control;
        message.msg_controllen = sizeof(control);
        const auto size = recvmsg(fd, &message, 0);
        if (size < 0) {
            if (errno == EINTR) return true;
            if (errno != EAGAIN && errno != EWOULDBLOCK) {
                uv_poll_stop(poll);
                notify(onError);
            }
            return false;
        }
        if (size < 2 || size > ssize_t(sizeof(packet)) || from.sin_family != AF_INET || !from.sin_port ||
            !matches(message, address)) return true;

        char ip[INET_ADDRSTRLEN];
        if (!inet_ntop(AF_INET, &from.sin_addr, ip, sizeof(ip))) return true;
        napi_value args[2], host, port;
        if (napi_create_buffer_copy(env, size, packet, nullptr, &args[0]) != napi_ok ||
            napi_create_object(env, &args[1]) != napi_ok ||
            napi_create_string_utf8(env, ip, NAPI_AUTO_LENGTH, &host) != napi_ok ||
            napi_create_uint32(env, ntohs(from.sin_port), &port) != napi_ok ||
            napi_set_named_property(env, args[1], "address", host) != napi_ok ||
            napi_set_named_property(env, args[1], "port", port) != napi_ok) return false;
        notify(onMessage, 2, args);
        return true;
    }
};

napi_value closeListener(napi_env env, napi_callback_info info) {
    void* data = nullptr;
    napi_get_cb_info(env, info, nullptr, nullptr, nullptr, &data);
    static_cast<Listener*>(data)->stop();
    return nullptr;
}

napi_value sendReply(napi_env env, napi_callback_info info) {
    size_t count = 3, size = 0;
    napi_value args[3]{};
    void *data = nullptr, *bytes = nullptr;
    napi_get_cb_info(env, info, &count, args, nullptr, &data);
    const auto host = js::string(env, args[2], INET_ADDRSTRLEN - 1);
    sockaddr_in peer{};
    napi_typedarray_type type;
    double port = 0;
    if (count != 3 || napi_get_typedarray_info(env, args[0], &type, &size, &bytes, nullptr, nullptr) != napi_ok ||
        type != napi_uint8_array || size < 4 || size > 1472 ||
        napi_get_value_double(env, args[1], &port) != napi_ok || !(port >= 1 && port <= 65535) ||
        std::floor(port) != port || host.find('\0') != std::string::npos ||
        inet_pton(AF_INET, host.c_str(), &peer.sin_addr) != 1 || peer.sin_addr.s_addr == INADDR_ANY ||
        peer.sin_addr.s_addr == INADDR_BROADCAST || IN_MULTICAST(ntohl(peer.sin_addr.s_addr))) {
        napi_throw_type_error(env, "EINVAL", "send(packet, port, address)");
        return nullptr;
    }
    peer.sin_family = AF_INET;
    peer.sin_len = sizeof(peer);
    peer.sin_port = htons(static_cast<uint16_t>(port));
    const int status = static_cast<Listener*>(data)->sendPacket(bytes, size, peer);
    if (status != 0) napi_throw_error(env, uv_err_name(status), uv_strerror(status));
    return nullptr;
}

// Each method can be extracted and used after the result object is collected.
using Owner = std::shared_ptr<Listener>;
bool method(napi_env env, napi_value result, const Owner& self, const char* name, napi_callback fn) {
    napi_value callback;
    auto owner = std::make_unique<Owner>(self);
    if (napi_create_function(env, name, NAPI_AUTO_LENGTH, fn, self.get(), &callback) != napi_ok ||
        napi_add_finalizer(env, callback, owner.get(), [](napi_env, void* data, void*) {
            delete static_cast<Owner*>(data);
        }, nullptr, nullptr) != napi_ok) return false;
    owner.release();
    return napi_set_named_property(env, result, name, callback) == napi_ok;
}

napi_value listen(napi_env env, napi_callback_info info) {
    size_t count = 4;
    napi_value args[4]{};
    napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
    auto self = std::make_shared<Listener>(env);
    const auto host = js::string(env, args[0], INET_ADDRSTRLEN - 1);
    double port = 0;
    napi_valuetype a, b;
    if (count != 4 || host.find('\0') != std::string::npos ||
        inet_pton(AF_INET, host.c_str(), &self->address) != 1 || self->address.s_addr == INADDR_ANY ||
        napi_get_value_double(env, args[1], &port) != napi_ok || !(port >= 1 && port <= 65535) ||
        std::floor(port) != port || napi_typeof(env, args[2], &a) != napi_ok || a != napi_function ||
        napi_typeof(env, args[3], &b) != napi_ok || b != napi_function) {
        napi_throw_type_error(env, "EINVAL", "listen(address, port, onMessage, onError)");
        return nullptr;
    }
    const int status = self->bindSocket(static_cast<uint16_t>(port));
    if (status != 0) {
        napi_throw_error(env, uv_err_name(status), uv_strerror(status));
        return nullptr;
    }
    napi_value result;
    if (napi_create_reference(env, args[2], 1, &self->onMessage) != napi_ok ||
        napi_create_reference(env, args[3], 1, &self->onError) != napi_ok ||
        napi_create_object(env, &result) != napi_ok ||
        !method(env, result, self, "close", closeListener) || !method(env, result, self, "send", sendReply) ||
        napi_add_env_cleanup_hook(env, Listener::cleanup, self.get()) != napi_ok) {
        self->stop();
        napi_throw_error(env, "EIO", "Cannot initialize TFTP listener");
        return nullptr;
    }
    self->cleanupHook = true;
    return result;
}

} // namespace

NAPI_MODULE_INIT() {
    napi_value fn;
    napi_create_function(env, "listen", NAPI_AUTO_LENGTH, listen, nullptr, &fn);
    napi_set_named_property(env, exports, "listen", fn);
    return exports;
}
