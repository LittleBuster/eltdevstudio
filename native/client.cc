#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#include <mstcpip.h>
#else
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#endif

#include "node.hpp"
#include "playback.hpp"
#include "surface.hpp"

#include <spice/vd_agent.h>
#include <uv.h>

#include <functional>
#include <memory>
#include <string_view>
#include <utility>

// One SPICE session per Electron utility process. GLib and JS run on the
// same thread. No JS is called from a SPICE coroutine or an audio callback.
namespace {

constexpr int clipboardLimit = 16 * 1024 * 1024;
constexpr guint selection = VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD;
constexpr guint32 plainText = VD_AGENT_CLIPBOARD_UTF8_TEXT;

struct Event {
    const char* type;
    std::function<void(js::Object&)> fill;
};

struct Client;
// Owned by the async completion callback, which may run after Client::dispose.
struct FileSend {
    Client* owner;
    std::string id;
    SpiceFileTransferTask* task = nullptr;
    gint64 nextProgress = 0;
    gint64 deadline = g_get_monotonic_time() + 90 * G_USEC_PER_SEC;
    const char* failure = nullptr;

    void cancel(const char* error = nullptr);

    ~FileSend() {
        if (task) g_signal_handlers_disconnect_by_data(task, this);
        g_clear_object(&task);
    }
};

struct Client {
    napi_env env = nullptr;
    napi_ref callback = nullptr;
    napi_async_context context = nullptr;
    uv_timer_t* timer = nullptr;
    SpiceSession* session = nullptr;
    SpiceMainChannel* main = nullptr;
    SpiceInputsChannel* inputs = nullptr;
    SpiceChannel* display = nullptr;
    Playback audio;
    Surface surface;
    std::vector<std::string> disabled;
    std::vector<Event> events;
    std::string localText;
    bool started = false, stopping = false, mainReady = false, paused = false;
    bool sync = false, offered = false, requested = false, relative = false;
    bool guestText = false, direct = false;
    bool agentConnected = false, fileTransfer = false;
    FileSend* upload = nullptr;
    int clipboardEpoch = 0;
    int mouseX = -1, mouseY = -1;
    gint64 nextFrame = 0, nextStats = 0;

    void post(const char* type, std::function<void(js::Object&)> fill = {}) {
        if (!stopping) events.push_back({type, std::move(fill)});
    }

    void fileEvent(const std::string& id, const char* phase, guint64 sent, guint64 total,
                   const char* message = nullptr) {
        post("file", [=](js::Object& e) {
            e.text("id", id.c_str());
            e.text("phase", phase);
            e.bytes("sent", sent);
            e.bytes("total", total);
            if (message) e.text("message", message);
        });
    }

    void end(const char* error = nullptr) {
        if (stopping) return;
        if (error) post("error", [error](js::Object& event) { event.text("message", error); });
        post("disconnected");
        stopping = true;
    }

    bool blocked(const char* channel) const {
        return std::find(disabled.begin(), disabled.end(), channel) != disabled.end();
    }

    bool clipboardReady() const {
        return main && mainReady && spice_main_channel_agent_test_capability(
            main, VD_AGENT_CAP_CLIPBOARD_BY_DEMAND);
    }

    void offer() {
        if (!sync || localText.empty() || !clipboardReady()) return;
        guestText = requested = false;
        guint32 type = plainText;
        spice_main_channel_clipboard_selection_grab(main, selection, &type, 1);
        offered = true;
        requested = false;
    }

    void release() {
        if (offered && clipboardReady())
            spice_main_channel_clipboard_selection_release(main, selection);
        offered = requested = false;
        localText.clear();
    }

    void stats() {
        if (!mainReady || !main) return;
        GSocket* socket = nullptr;
        g_object_get(main, "socket", &socket, nullptr);
        if (!socket) return;
#if defined(__APPLE__)
        tcp_connection_info info{};
        socklen_t len = sizeof(info);
        if (getsockopt(g_socket_get_fd(socket), IPPROTO_TCP, TCP_CONNECTION_INFO, &info, &len) == 0)
            post("stats", [ms = info.tcpi_srtt](js::Object& e) { e.number("rtt", ms); });
#elif defined(__linux__)
        tcp_info info{};
        socklen_t len = sizeof(info);
        if (getsockopt(g_socket_get_fd(socket), IPPROTO_TCP, TCP_INFO, &info, &len) == 0)
            post("stats", [ms = (info.tcpi_rtt + 500) / 1000](js::Object& e) { e.number("rtt", ms); });
#elif defined(_WIN32) && defined(SIO_TCP_INFO)
        TCP_INFO_v0 info{};
        DWORD version = 0, bytes = 0;
        if (WSAIoctl(static_cast<SOCKET>(g_socket_get_fd(socket)), SIO_TCP_INFO, &version,
                     sizeof(version), &info, sizeof(info), &bytes, nullptr, nullptr) == 0)
            post("stats", [ms = (info.RttUs + 500) / 1000](js::Object& e) { e.number("rtt", ms); });
#endif
        g_object_unref(socket);
    }

    void emit(js::Object& event) {
        napi_value fn, receiver;
        napi_get_reference_value(env, callback, &fn);
        napi_get_global(env, &receiver);
        if (napi_make_callback(env, context, receiver, fn, 1, &event.value, nullptr) != napi_ok)
            stopping = true;
    }

    void frame() {
        js::Object event(env, "frame");
        event.number("width", surface.width);
        event.number("height", surface.height);
        event.number("x", surface.x);
        event.number("y", surface.y);
        event.number("w", surface.w());
        event.number("h", surface.h());
        auto* out = event.pixels(size_t(surface.w()) * surface.h() * 4);
        if (!out) {
            end("Недостаточно памяти для кадра.");
            return;
        }
        surface.copy(out);
        surface.clearDamage();
        emit(event);
    }

    void dispose() {
        if (upload) {
            auto* file = std::exchange(upload, nullptr);
            file->owner = nullptr;
            file->cancel();
        }
        if (timer) {
            uv_timer_stop(timer);
            uv_close(reinterpret_cast<uv_handle_t*>(timer), [](uv_handle_t* h) {
                delete reinterpret_cast<uv_timer_t*>(h);
            });
            timer = nullptr;
        }
        if (session) {
            g_signal_handlers_disconnect_by_data(session, this);
            GList* channels = spice_session_get_channels(session);
            for (GList* it = channels; it; it = it->next) {
                auto* ch = SPICE_CHANNEL(it->data);
                g_signal_handlers_disconnect_by_data(ch, this);
                audio.detach(ch);
            }
            g_list_free(channels);
            spice_session_disconnect(session);
            // Disconnect runs as an idle source. Never block waiting for the network.
            for (int i = 0; i < 32 && g_main_context_iteration(nullptr, FALSE); ++i) {}
            g_clear_object(&session);
        }
        if (callback) napi_delete_reference(env, callback);
        if (context) napi_async_destroy(env, context);
        context = nullptr;
        callback = nullptr;
        localText.clear();
        surface = {};
        events.clear();
    }

    void tick() {
        if (!started && !stopping) {
            started = true;
            if (!spice_session_connect(session))
                end("Не удалось начать подключение SPICE.");
        }
        // Keep each slice short enough for input and IPC to get a turn even
        // during high-motion redraws. Copy at most one dirty region per frame.
        const auto until = g_get_monotonic_time() + 2500;
        while (!stopping && events.size() < 32 && g_main_context_iteration(nullptr, FALSE)) {
            if (g_get_monotonic_time() >= until) break;
        }
        auto now = g_get_monotonic_time();
        if (!stopping && upload && upload->deadline && now >= upload->deadline)
            upload->cancel("ВМ не подтвердила приём файла. Проверьте spice-vdagent.");
        if (!stopping && now >= nextStats) {
            stats();
            nextStats = now + G_USEC_PER_SEC;
        }
        std::vector<Event> pending;
        pending.swap(events);
        for (auto& item : pending) {
            js::Object event(env, item.type);
            if (item.fill) item.fill(event);
            emit(event);
        }
        if (!stopping && !paused && surface.ready() && now >= nextFrame) {
            nextFrame = now + 16000;
            frame();
        }
        if (stopping && events.empty()) dispose();
    }

    static void poll(uv_timer_t* timer) {
        auto* self = static_cast<Client*>(timer->data);
        napi_handle_scope scope;
        if (napi_open_handle_scope(self->env, &scope) != napi_ok) return;
        self->tick();
        napi_close_handle_scope(self->env, scope);
    }
};

void FileSend::cancel(const char* error) {
    if (!task || !deadline) return;
    deadline = 0;
    failure = error;
#ifdef SB512_SYSTEM_SPICE
    // Stock spice-gtk may only observe cancellation on the next I/O, even
    // when the guest has stopped replying. Retire our UI transfer now. The
    // operation still owns this context until its async completion callback.
    if (owner) {
        owner->fileEvent(id, error ? "error" : "cancelled",
                         spice_file_transfer_task_get_transferred_bytes(task),
                         spice_file_transfer_task_get_total_bytes(task), error);
        owner->upload = nullptr;
        owner = nullptr;
    }
#endif
    spice_file_transfer_task_cancel(task);
}

void onChannelEvent(SpiceChannel* channel, SpiceChannelEvent event, Client* c) {
    if (c->stopping) return;
    if (SPICE_IS_PLAYBACK_CHANNEL(channel)) {
        const bool available = event == SPICE_CHANNEL_OPENED;
        c->post("audio", [available](js::Object& e) { e.flag("available", available); });
        if (!available) c->audio.stop();
        return;
    }
    if (event == SPICE_CHANNEL_OPENED) {
        if (SPICE_IS_MAIN_CHANNEL(channel)) {
            c->mainReady = true;
            c->post("connected");
        } else if (SPICE_IS_INPUTS_CHANNEL(channel)) {
            c->inputs = SPICE_INPUTS_CHANNEL(channel);
        }
        return;
    }
    if (!SPICE_IS_MAIN_CHANNEL(channel) && !SPICE_IS_DISPLAY_CHANNEL(channel)
        && !SPICE_IS_INPUTS_CHANNEL(channel)) return;
    // Do not forward raw errors containing connection details to the renderer.
    switch (event) {
        case SPICE_CHANNEL_CLOSED:
            if (SPICE_IS_MAIN_CHANNEL(channel)) c->end();
            if (SPICE_IS_INPUTS_CHANNEL(channel)) c->inputs = nullptr;
            break;
        case SPICE_CHANNEL_ERROR_CONNECT:
            c->end("Сервер SPICE недоступен. Проверьте адрес, порт и VPN.");
            break;
        case SPICE_CHANNEL_ERROR_TLS:
            c->end("Не удалось установить TLS. Проверьте сертификат и параметры подключения.");
            break;
        case SPICE_CHANNEL_ERROR_AUTH:
            c->end("Сервер отклонил авторизацию. Попробуйте скачать свежий файл .vv.");
            break;
        case SPICE_CHANNEL_ERROR_LINK:
            c->end("Сервер отклонил подключение SPICE.");
            break;
        case SPICE_CHANNEL_ERROR_IO:
            c->end("Соединение с сервером SPICE прервано.");
            break;
        default: break;
    }
}

void onMouseMode(SpiceMainChannel* main, Client* c) {
    int mode = 0;
    g_object_get(main, "mouse-mode", &mode, nullptr);
    c->relative = mode == SPICE_MOUSE_MODE_SERVER;
    c->mouseX = c->mouseY = -1;
    c->post("mouseMode", [relative = c->relative](js::Object& e) { e.flag("relative", relative); });
}

void onAgent(SpiceMainChannel* main, Client* c) {
    gboolean connected = false;
    g_object_get(main, "agent-connected", &connected, nullptr);
    if (!connected) c->guestText = c->offered = c->requested = false;
    else if (!c->offered) c->offer();
    // The first update signals connection, the next one carries agent capabilities.
    // Until then even the negative FILE_XFER_DISABLED capability is unknown.
    c->fileTransfer = connected && c->agentConnected &&
        !spice_main_channel_agent_test_capability(main, VD_AGENT_CAP_FILE_XFER_DISABLED);
    c->agentConnected = connected;
    if (!c->fileTransfer && c->upload)
        c->upload->cancel("Передача прервана. Проверьте spice-vdagent и разрешения ВМ.");
    c->post("agent", [connected, allowed = c->fileTransfer](js::Object& e) {
        e.flag("connected", connected);
        e.flag("fileTransfer", allowed);
    });
}

void fileProgress(goffset sent, goffset total, gpointer data) {
    auto* file = static_cast<FileSend*>(data);
    if (!file->owner || !file->deadline) return;
    const auto now = g_get_monotonic_time();
    file->deadline = now + 90 * G_USEC_PER_SEC;
    if (now < file->nextProgress && sent != total) return;
    file->nextProgress = now + 100 * G_TIME_SPAN_MILLISECOND;
    file->owner->fileEvent(file->id, "sending", sent, total);
}

void onFileSize(SpiceFileTransferTask* task, GParamSpec*, gpointer data) {
    fileProgress(0, spice_file_transfer_task_get_total_bytes(task), data);
}

void onNewFile(SpiceMainChannel*, SpiceFileTransferTask* task, FileSend* file) {
    file->task = SPICE_FILE_TRANSFER_TASK(g_object_ref(task));
    g_signal_connect(task, "notify::total-bytes", G_CALLBACK(onFileSize), file);
}

const char* fileError(guint status) {
    switch (status) {
        case VD_AGENT_FILE_XFER_STATUS_NOT_ENOUGH_SPACE: return "На ВМ недостаточно свободного места.";
        case VD_AGENT_FILE_XFER_STATUS_SESSION_LOCKED: return "Разблокируйте сеанс ВМ и повторите отправку.";
        case VD_AGENT_FILE_XFER_STATUS_VDAGENT_NOT_CONNECTED: return "На ВМ не подключён spice-vdagent.";
        case VD_AGENT_FILE_XFER_STATUS_DISABLED: return "На ВМ запрещена передача файлов.";
        case VD_AGENT_FILE_XFER_STATUS_ERROR: return "ВМ не смогла сохранить файл. Проверьте имя и права доступа.";
        default: return "Не удалось отправить файл. Проверьте доступ к файлу и соединение с ВМ.";
    }
}

void onFileDone(GObject* source, GAsyncResult* result, gpointer data) {
    std::unique_ptr<FileSend> file(static_cast<FileSend*>(data));
    GError* error = nullptr;
    const bool success = spice_main_channel_file_copy_finish(SPICE_MAIN_CHANNEL(source), result, &error);
    const bool cancelled = g_error_matches(error, G_IO_ERROR, G_IO_ERROR_CANCELLED);
    g_clear_error(&error);
    auto* c = file->owner;
    if (!c) return;
    c->upload = nullptr;
    auto* task = file->task;
    if (!task) {
        c->fileEvent(file->id, "error", 0, 0, "Не удалось создать передачу SPICE.");
        return;
    }
#ifdef SB512_SYSTEM_SPICE
    // The distribution library reports guest acknowledgement through
    // file_copy_finish. Only our bundled macOS patch exposes individual codes.
    const auto status = success ? VD_AGENT_FILE_XFER_STATUS_SUCCESS : VD_AGENT_FILE_XFER_STATUS_ERROR;
#else
    const auto status = GPOINTER_TO_UINT(g_object_get_data(G_OBJECT(task), "spicebridge-xfer-status"));
#endif
    const auto total = spice_file_transfer_task_get_total_bytes(task);
    const auto sent = spice_file_transfer_task_get_transferred_bytes(task);
    // 100% in the progress callback only means local bytes are flushed.
    if (success && status == VD_AGENT_FILE_XFER_STATUS_SUCCESS && sent == total)
        c->fileEvent(file->id, "sent", sent, total);
    else if (!file->failure && (cancelled || status == VD_AGENT_FILE_XFER_STATUS_CANCELLED))
        c->fileEvent(file->id, "cancelled", sent, total);
    else
        c->fileEvent(file->id, "error", sent, total, file->failure ? file->failure : fileError(status));
}

void sendFile(Client* c, const std::string& id, const std::string& path) {
    if (!c->mainReady || !c->main || !c->fileTransfer) {
        c->fileEvent(id, "error", 0, 0, "Передача файлов недоступна. Проверьте spice-vdagent и разрешения ВМ.");
        return;
    }
    if (c->upload) {
        c->fileEvent(id, "error", 0, 0, "Дождитесь окончания передачи файла.");
        return;
    }
    if (id.empty() || path.find('\0') != std::string::npos || !g_path_is_absolute(path.c_str())) {
        c->fileEvent(id, "error", 0, 0, "Выберите локальный файл.");
        return;
    }
    GFile* sources[] = {g_file_new_for_path(path.c_str()), nullptr};
    auto* file = c->upload = new FileSend{c, id};
    // libspice emits new-file-transfer synchronously once per source. Passing
    // NULL creates the task's own cancellable. The library streams the file.
    const auto handler = g_signal_connect(c->main, "new-file-transfer", G_CALLBACK(onNewFile), file);
    spice_main_channel_file_copy_async(c->main, sources, G_FILE_COPY_NONE, nullptr,
                                       fileProgress, file, onFileDone, file);
    g_signal_handler_disconnect(c->main, handler);
    g_object_unref(sources[0]);
}

gboolean onOffer(SpiceMainChannel* main, guint sel, const guint32* types, guint count, Client* c) {
    if (sel != selection || !c->clipboardReady()) return FALSE;
    c->guestText = c->offered = c->requested = false;
    c->localText.clear();
    for (guint i = 0; i < count; ++i) {
        if (types[i] != plainText) continue;
        // Remember the format, not the contents. A Buffer512 invitation can
        // arrive before the user explicitly binds this tab to the direct link.
        c->guestText = true;
        if (!c->sync) return FALSE;
        c->requested = true;
        spice_main_channel_clipboard_selection_request(main, selection, plainText);
        return TRUE;
    }
    return FALSE;
}

void onRelease(SpiceMainChannel*, guint sel, Client* c) {
    if (sel == selection) c->guestText = c->requested = false;
}

gboolean onRequest(SpiceMainChannel* main, guint sel, guint type, Client* c) {
    if (sel != selection || type != plainText || !c->sync || !c->offered || !c->clipboardReady())
        return FALSE;
    const auto* bytes = reinterpret_cast<const guchar*>(c->localText.data());
    spice_main_channel_clipboard_selection_notify(main, sel, type, bytes, c->localText.size());
    return TRUE;
}

void onClipboard(SpiceMainChannel*, guint sel, guint type, const char* data, guint size, Client* c) {
    if (sel != selection || !c->sync || !c->requested) return;
    c->requested = false;
    if (!data || type != plainText || size > clipboardLimit) return;
    while (size && data[size - 1] == '\0') --size;
    if (!size || (c->direct && size > 65536) || !g_utf8_validate(data, size, nullptr)) return;
    c->post("clipboard", [epoch = c->clipboardEpoch, text = std::string(data, size)](js::Object& e) {
        e.number("epoch", epoch);
        e.text("text", text.data(), text.size());
    });
}

void onPrimary(SpiceChannel*, int fmt, int width, int height, int stride, int, void* data, Client* c) {
    if (!c->surface.create(fmt, width, height, stride, data))
        c->end("Неподдерживаемый размер или формат экрана SPICE.");
    c->nextFrame = 0;
}
void onDestroy(SpiceChannel*, Client* c) { c->surface = {}; }
void onMark(SpiceChannel*, gboolean, Client* c) {
    // Both initial exposure and a server-side reset can change the entire
    // primary plane without a separate rectangular invalidation.
    c->surface.invalidate(0, 0, c->surface.width, c->surface.height);
}
void onDamage(SpiceChannel*, int x, int y, int w, int h, Client* c) {
    c->surface.invalidate(x, y, w, h);
}

void onCursor(SpiceCursorChannel*, int w, int h, int hx, int hy, void* pixels, Client* c) {
    if (!pixels || w < 1 || h < 1 || w > 256 || h > 256) {
        c->post("cursor", [](js::Object& e) { e.flag("hidden", false); });
        return;
    }
    const auto* data = static_cast<uint8_t*>(pixels);
    c->post("cursor", [=, rgba = std::vector<uint8_t>(data, data + w * h * 4)](js::Object& e) {
        e.number("width", w);
        e.number("height", h);
        e.number("hotX", hx);
        e.number("hotY", hy);
        if (auto* out = e.pixels(rgba.size())) std::memcpy(out, rgba.data(), rgba.size());
    });
}
void onHide(SpiceCursorChannel*, Client* c) {
    c->post("cursor", [](js::Object& e) { e.flag("hidden", true); });
}
void onReset(SpiceCursorChannel*, Client* c) {
    c->post("cursor", [](js::Object& e) { e.flag("hidden", false); });
}
void onMove(SpiceCursorChannel*, int x, int y, Client* c) {
    if (c->relative) c->post("cursorMove", [x, y](js::Object& e) {
        e.number("x", x);
        e.number("y", y);
    });
}

void onNew(SpiceSession*, SpiceChannel* ch, Client* c) {
    int id, type;
    g_object_get(ch, "channel-id", &id, "channel-type", &type, nullptr);
    if (id != 0 || c->stopping) return;
    if (c->blocked("all") || c->blocked(spice_channel_type_to_string(type))) {
        if (type == SPICE_CHANNEL_MAIN || type == SPICE_CHANNEL_DISPLAY)
            c->end("Файл .vv отключает обязательный канал SPICE.");
        return;
    }
    g_signal_connect(ch, "channel-event", G_CALLBACK(onChannelEvent), c);
    switch (type) {
        case SPICE_CHANNEL_MAIN:
            c->main = SPICE_MAIN_CHANNEL(ch);
            g_object_set(ch, "max-clipboard", clipboardLimit + 1, nullptr);
            g_signal_connect(ch, "main-agent-update", G_CALLBACK(onAgent), c);
            g_signal_connect(ch, "main-mouse-update", G_CALLBACK(onMouseMode), c);
            g_signal_connect(ch, "main-clipboard-selection-grab", G_CALLBACK(onOffer), c);
            g_signal_connect(ch, "main-clipboard-selection-release", G_CALLBACK(onRelease), c);
            g_signal_connect(ch, "main-clipboard-selection-request", G_CALLBACK(onRequest), c);
            g_signal_connect(ch, "main-clipboard-selection", G_CALLBACK(onClipboard), c);
            return; // spice_session_connect() already connects this channel.
        case SPICE_CHANNEL_DISPLAY:
            c->display = ch;
            g_signal_connect(ch, "display-primary-create", G_CALLBACK(onPrimary), c);
            g_signal_connect(ch, "display-primary-destroy", G_CALLBACK(onDestroy), c);
            g_signal_connect(ch, "display-mark", G_CALLBACK(onMark), c);
            g_signal_connect(ch, "display-invalidate", G_CALLBACK(onDamage), c);
            break;
        case SPICE_CHANNEL_INPUTS:
            break;
        case SPICE_CHANNEL_CURSOR:
            g_signal_connect(ch, "cursor-set", G_CALLBACK(onCursor), c);
            g_signal_connect(ch, "cursor-hide", G_CALLBACK(onHide), c);
            g_signal_connect(ch, "cursor-reset", G_CALLBACK(onReset), c);
            g_signal_connect(ch, "cursor-move", G_CALLBACK(onMove), c);
            break;
        case SPICE_CHANNEL_PLAYBACK:
            c->audio.attach(SPICE_PLAYBACK_CHANNEL(ch));
            break;
        default:
            return; // No microphone, USB, file sharing, smart cards or forwarded ports.
    }
    spice_channel_connect(ch);
}

void onRemove(SpiceSession*, SpiceChannel* ch, Client* c) {
    if (ch == reinterpret_cast<SpiceChannel*>(c->main)) {
        c->main = nullptr;
        c->mainReady = c->agentConnected = c->fileTransfer = false;
        if (c->upload) c->upload->cancel("Канал SPICE отключён.");
    }
    if (ch == reinterpret_cast<SpiceChannel*>(c->inputs)) c->inputs = nullptr;
    if (ch == c->display) {
        c->display = nullptr;
        c->surface = {};
    }
    c->audio.detach(ch);
    g_signal_handlers_disconnect_by_data(ch, c);
}

void onDisconnect(SpiceSession*, Client* c) { c->end(); }

void configure(Client* c, const js::Options& options) {
    // spice_session_new() eagerly starts a USB discovery thread even if
    // redirection is disabled later. Construct just the session GObject.
    auto* session = c->session = SPICE_SESSION(g_object_new(
        SPICE_TYPE_SESSION, "enable-usbredir", FALSE, nullptr));
#ifdef SB512_SYSTEM_SPICE
    configureSystemAudio(session);
#endif
    c->disabled = options.strings("disableChannels");
    c->sync = options.flag("clipboard");
    c->audio.mute(options.flag("muted"));
    g_object_set(session,
        "host", options.text("host").c_str(),
        "enable-smartcard", FALSE,
        "enable-audio", !c->blocked("playback"),
#ifndef _WIN32
        "gl-scanout", FALSE,
#endif
        nullptr);
    const int port = options.number("port"), tls = options.number("tlsPort");
    if (port > 0) g_object_set(session, "port", std::to_string(port).c_str(), nullptr);
    if (tls > 0) g_object_set(session, "tls-port", std::to_string(tls).c_str(), nullptr);
    for (const auto* key : {"password", "username", "proxy"}) {
        const auto value = options.text(key);
        if (!value.empty()) g_object_set(session, key, value.c_str(), nullptr);
    }
    const auto subject = options.text("hostSubject");
    if (!subject.empty()) {
        g_object_set(session, "cert-subject", subject.c_str(), "verify", SPICE_SESSION_VERIFY_SUBJECT, nullptr);
    } else {
        g_object_set(session, "verify", SPICE_SESSION_VERIFY_HOSTNAME, nullptr);
    }
    const auto ca = options.text("ca");
    if (!ca.empty()) {
        auto* pem = g_byte_array_new();
        g_byte_array_append(pem, reinterpret_cast<const guint8*>(ca.data()), ca.size());
        g_object_set(session, "ca", pem, nullptr);
        g_byte_array_unref(pem);
    }
    auto secure = options.strings("secureChannels");
    if (tls > 0 && (port <= 0 || secure.empty())) secure = {"all"};
    if (!secure.empty()) {
        std::vector<char*> list;
        for (auto& channel : secure) list.push_back(channel.data());
        list.push_back(nullptr);
        g_object_set(session, "secure-channels", list.data(), nullptr);
    }
    int depth = options.number("colorDepth");
    if (depth == 16 || depth == 32) g_object_set(session, "color-depth", depth, nullptr);

    g_signal_connect(session, "channel-new", G_CALLBACK(onNew), c);
    g_signal_connect(session, "channel-destroy", G_CALLBACK(onRemove), c);
    g_signal_connect(session, "disconnected", G_CALLBACK(onDisconnect), c);
}

thread_local Client* client = nullptr;

napi_value connectSession(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2]{};
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    napi_valuetype a, b;
    if (argc != 2 || napi_typeof(env, args[0], &a) != napi_ok || a != napi_object ||
        napi_typeof(env, args[1], &b) != napi_ok || b != napi_function) {
        napi_throw_type_error(env, nullptr, "connect(options, callback)");
        return nullptr;
    }
    const js::Options options{env, args[0]};
    const int port = options.number("port"), tls = options.number("tlsPort");
    if (client || options.text("host").empty() ||
        (port <= 0 && tls <= 0) || port > 65535 || tls > 65535 ||
        (tls <= 0 && !options.strings("secureChannels").empty())) {
        napi_throw_error(env, nullptr, "Неверные параметры SPICE или сессия уже запущена.");
        return nullptr;
    }
    uv_loop_t* loop = nullptr;
    auto timer = std::make_unique<uv_timer_t>();
    if (napi_get_uv_event_loop(env, &loop) != napi_ok || uv_timer_init(loop, timer.get()) != 0) {
        napi_throw_error(env, nullptr, "Не удалось запустить цикл SPICE.");
        return nullptr;
    }
    auto* c = client = new Client;
    c->env = env;
    c->timer = timer.release();
    c->timer->data = c;
    napi_add_env_cleanup_hook(env, [](void* data) {
        auto* owner = static_cast<Client*>(data);
        owner->dispose();
        delete owner;
        client = nullptr;
    }, c);
    napi_value name;
    napi_create_string_utf8(env, "SPICE", NAPI_AUTO_LENGTH, &name);
    napi_async_init(env, nullptr, name, &c->context);
    napi_create_reference(env, args[1], 1, &c->callback);
    configure(c, options);
    uv_timer_start(c->timer, Client::poll, 0, 4);
    return nullptr;
}

napi_value command(napi_env env, napi_callback_info info) {
    auto* c = client;
    if (!c || c->stopping) return nullptr;

    size_t argc = 3;
    napi_value args[3]{};
    void* name;
    napi_get_cb_info(env, info, &argc, args, nullptr, &name);
    const std::string_view action(static_cast<const char*>(name));
    auto number = [env, &args](int i) { return js::integer(env, args[i]); };
    auto flag = [env, &args](int i) { return js::boolean(env, args[i]); };
    if (action == "disconnect") {
        c->end();
    } else if (action == "pauseFrames") {
        c->paused = flag(0);
    } else if (action == "refresh") {
        c->surface.invalidate(0, 0, c->surface.width, c->surface.height);
    } else if (action == "mute") {
        c->audio.mute(flag(0));
    } else if (action == "sendFile") {
        sendFile(c, js::string(env, args[0], 128), js::string(env, args[1], 16384));
    } else if (action == "cancelFile") {
        if (c->upload && c->upload->id == js::string(env, args[0], 128)) c->upload->cancel();
    } else if (action == "clipboardEnabled") {
        if (c->sync) c->release();
        c->sync = flag(0);
        c->direct = flag(1);
        c->clipboardEpoch = number(2);
        if (c->sync && c->direct && c->guestText && c->clipboardReady()) {
            c->requested = true;
            spice_main_channel_clipboard_selection_request(c->main, selection, plainText);
        }
    } else if (action == "sendClipboard" && c->sync) {
        c->localText = js::string(env, args[0], clipboardLimit);
        if (c->localText.empty()) c->release();
        else c->offer();
    } else if (action == "resize" && c->main) {
        int w = number(0), h = number(1);
        if (w >= 320 && h >= 200 && w <= 8192 && h <= 8192 && w * h <= 32 * 1024 * 1024) {
            spice_main_channel_update_display_enabled(c->main, -1, FALSE, FALSE);
            spice_main_channel_update_display_enabled(c->main, 0, TRUE, FALSE);
            spice_main_channel_update_display(c->main, 0, 0, 0, w, h, TRUE);
        }
    } else if (auto* inputs = c->inputs) {
        const auto x = number(0);
        const auto buttons = number(2) & SPICE_MOUSE_BUTTON_MASK_MASK;
        if (action == "key" && x > 0 && x <= 0x17f) {
            if (flag(1)) spice_inputs_channel_key_press(inputs, x);
            else spice_inputs_channel_key_release(inputs, x);
        } else if (action == "button" && x > 0 && x < SPICE_MOUSE_BUTTON_ENUM_END) {
            if (flag(1)) spice_inputs_channel_button_press(inputs, x, buttons);
            else spice_inputs_channel_button_release(inputs, x, buttons);
        } else if (action == "motion" && c->relative) {
            spice_inputs_channel_motion(inputs, x, number(1), buttons);
        } else if (action == "mouse") {
            int y = number(1);
            if (x < 0 || y < 0 || x >= c->surface.width || y >= c->surface.height) return nullptr;
            if (c->relative) {
                if (c->mouseX >= 0)
                    spice_inputs_channel_motion(inputs, x - c->mouseX, y - c->mouseY, buttons);
                c->mouseX = x;
                c->mouseY = y;
            } else {
                spice_inputs_channel_position(inputs, x, y, 0, buttons);
            }
        }
    }
    return nullptr;
}
} // namespace

NAPI_MODULE_INIT() {
    napi_value fn;
    napi_create_function(env, "connect", NAPI_AUTO_LENGTH, connectSession, nullptr, &fn);
    napi_set_named_property(env, exports, "connect", fn);
    for (auto* name : {"mouse", "motion", "key", "button", "sendClipboard", "clipboardEnabled",
                       "pauseFrames", "refresh", "mute", "resize", "sendFile", "cancelFile", "disconnect"}) {
        napi_create_function(env, name, NAPI_AUTO_LENGTH, command, const_cast<char*>(name), &fn);
        napi_set_named_property(env, exports, name, fn);
    }
    return exports;
}
