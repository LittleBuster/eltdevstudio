#pragma once

#ifdef SB512_SYSTEM_SPICE
#define SDL_MAIN_HANDLED
#include <SDL.h>
#include <gst/gst.h>
#else
#include <AudioToolbox/AudioToolbox.h>
#include <atomic>
#include <cstring>
#endif

#include <spice-client.h>

#ifdef SB512_SYSTEM_SPICE
// Distribution builds of spice-gtk instantiate a GStreamer audio manager on
// agent capability updates. It can probe autoaudiosrc even without a record
// channel. Keep physical inputs out of that probe, in this VM worker only.
inline void configureSystemAudio(SpiceSession* session) {
    if (!gst_init_check(nullptr, nullptr, nullptr)) return;
    auto* sources = gst_element_factory_list_get_elements(
        GST_ELEMENT_FACTORY_TYPE_SRC | GST_ELEMENT_FACTORY_TYPE_MEDIA_AUDIO,
        GST_RANK_MARGINAL);
    for (auto* it = sources; it; it = it->next)
        gst_plugin_feature_set_rank(GST_PLUGIN_FEATURE(it->data), GST_RANK_NONE);
    gst_plugin_feature_list_free(sources);
    // Let our own playback handler connect channels. No automatic record
    // channel or second playback stream from the default audio manager.
    if (auto* manager = spice_audio_get(session, nullptr))
        g_signal_handlers_disconnect_by_data(session, manager);
}
#endif

// libspice delivers signed PCM. Keep the queue bounded, independent of the
// renderer, and never connect a recording channel or open a microphone.
class Playback {
    bool guestMuted = false, muted = false;
    int bytesPerSec = 0;
    SpicePlaybackChannel* source = nullptr;

#ifdef SB512_SYSTEM_SPICE
    SDL_AudioDeviceID device = 0;

    void updateVolume() {
        if (device && (muted || guestMuted)) SDL_ClearQueuedAudio(device);
    }

    void open(int channels, int rate) {
        SDL_SetMainReady();
        if (SDL_InitSubSystem(SDL_INIT_AUDIO) != 0) return;
        SDL_AudioSpec format{};
        format.freq = rate;
        format.channels = static_cast<Uint8>(channels);
        format.format = AUDIO_S16SYS;
        format.samples = 1024;
        device = SDL_OpenAudioDevice(nullptr, 0, &format, nullptr, 0);
        if (device) SDL_PauseAudioDevice(device, 0);
        else SDL_QuitSubSystem(SDL_INIT_AUDIO);
    }

    void feed(const void* data, int size) {
        if (!device || !data || size <= 0 || size > 16384 || muted || guestMuted) return;
        if (SDL_GetQueuedAudioSize(device) < static_cast<unsigned>(bytesPerSec / 5))
            SDL_QueueAudio(device, data, size);
    }

    unsigned delay() const {
        return device ? SDL_GetQueuedAudioSize(device) * 1000 / bytesPerSec : 0;
    }

public:
    void stop() {
        if (!device) return;
        SDL_CloseAudioDevice(device);
        device = 0;
        SDL_QuitSubSystem(SDL_INIT_AUDIO);
    }
#else
    struct Slot {
        AudioQueueBufferRef buffer = nullptr;
        std::atomic<bool> inUse{false};
    } slots[12];
    AudioQueueRef queue = nullptr;
    bool started = false;

    static void complete(void*, AudioQueueRef, AudioQueueBufferRef buffer) {
        static_cast<Slot*>(buffer->mUserData)->inUse.store(false);
    }

    void updateVolume() {
        if (queue) AudioQueueSetParameter(queue, kAudioQueueParam_Volume,
                                          muted || guestMuted ? 0.f : 1.f);
    }

    void open(int channels, int rate) {
        AudioStreamBasicDescription asbd{};
        asbd.mSampleRate = rate;
        asbd.mFormatID = kAudioFormatLinearPCM;
        asbd.mFormatFlags = kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked;
        asbd.mChannelsPerFrame = channels;
        asbd.mBitsPerChannel = 16;
        asbd.mFramesPerPacket = 1;
        asbd.mBytesPerFrame = asbd.mBytesPerPacket = channels * 2;
        if (AudioQueueNewOutput(&asbd, complete, nullptr, nullptr, nullptr, 0, &queue) != noErr) {
            queue = nullptr;
            return;
        }
        for (auto& s : slots) {
            if (AudioQueueAllocateBuffer(queue, 16384, &s.buffer) != noErr) {
                stop();
                return;
            }
            s.buffer->mUserData = &s;
            s.inUse.store(false);
        }
        updateVolume();
    }

    void feed(const void* data, int size) {
        if (!queue || size <= 0 || size > 16384 || !data) return;
        for (auto& s : slots) {
            if (s.inUse.exchange(true)) continue;
            std::memcpy(s.buffer->mAudioData, data, size);
            s.buffer->mAudioDataByteSize = size;
            if (AudioQueueEnqueueBuffer(queue, s.buffer, 0, nullptr) != noErr)
                s.inUse.store(false);
            else if (!started)
                started = AudioQueueStart(queue, nullptr) == noErr;
            return;
        }
    }

    unsigned delay() const {
        if (!queue) return 0;
        unsigned bytes = 0;
        for (const auto& s : slots)
            if (s.inUse.load()) bytes += s.buffer->mAudioDataByteSize;
        return bytes * 1000 / bytesPerSec;
    }

public:
    void stop() {
        if (queue) AudioQueueDispose(queue, true);
        queue = nullptr;
        started = false;
    }
#endif

    void start(int fmt, int channels, int rate) {
        stop();
        if (fmt != SPICE_AUDIO_FMT_S16 || channels < 1 || channels > 2 ||
            rate < 8000 || rate > 192000) return;
        bytesPerSec = channels * rate * 2;
        open(channels, rate);
    }

    void mute(bool value) {
        muted = value;
        updateVolume();
    }

    void attach(SpicePlaybackChannel* channel) {
        source = channel;
        guestMuted = false;
        g_signal_connect(channel, "playback-start", G_CALLBACK(+[](
            SpicePlaybackChannel*, int fmt, int channels, int rate, Playback* self) {
            self->start(fmt, channels, rate);
        }), this);
        g_signal_connect(channel, "playback-data", G_CALLBACK(+[](
            SpicePlaybackChannel*, void* data, int size, Playback* self) {
            self->feed(data, size);
        }), this);
        g_signal_connect(channel, "playback-stop", G_CALLBACK(+[](
            SpicePlaybackChannel*, Playback* self) { self->stop(); }), this);
        g_signal_connect(channel, "playback-get-delay", G_CALLBACK(+[](
            SpicePlaybackChannel* c, Playback* self) {
            spice_playback_channel_set_delay(c, self->delay());
        }), this);
        g_signal_connect(channel, "notify::mute", G_CALLBACK(+[](
            SpicePlaybackChannel* c, GParamSpec*, Playback* self) {
            gboolean muted = FALSE;
            g_object_get(c, "mute", &muted, nullptr);
            self->guestMuted = muted;
            self->updateVolume();
        }), this);
    }

    void detach(SpiceChannel* channel) {
        if (channel != reinterpret_cast<SpiceChannel*>(source)) return;
        source = nullptr;
        g_signal_handlers_disconnect_by_data(channel, this);
        stop();
    }
};
