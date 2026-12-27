#pragma once

#include <AudioToolbox/AudioToolbox.h>
#include <atomic>
#include <cstring>

#include <spice-client.h>

// libspice delivers signed PCM. Keep the queue bounded, independent of the
// renderer, and never connect a recording channel or open a microphone.
class Playback {
    struct Slot {
        AudioQueueBufferRef buffer = nullptr;
        std::atomic<bool> inUse{false};
    } slots[12];
    AudioQueueRef queue = nullptr;
    bool started = false, guestMuted = false, muted = false;
    int bytesPerSec = 0;
    SpicePlaybackChannel* source = nullptr;

    static void complete(void*, AudioQueueRef, AudioQueueBufferRef buffer) {
        static_cast<Slot*>(buffer->mUserData)->inUse.store(false);
    }

    void updateVolume() {
        if (queue) AudioQueueSetParameter(queue, kAudioQueueParam_Volume,
                                          muted || guestMuted ? 0.f : 1.f);
    }

    void start(int fmt, int channels, int rate) {
        stop();
        if (fmt != SPICE_AUDIO_FMT_S16 || channels < 1 || channels > 2 ||
            rate < 8000 || rate > 192000) return;
        AudioStreamBasicDescription asbd{};
        asbd.mSampleRate = rate;
        asbd.mFormatID = kAudioFormatLinearPCM;
        asbd.mFormatFlags = kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked;
        asbd.mChannelsPerFrame = channels;
        asbd.mBitsPerChannel = 16;
        asbd.mFramesPerPacket = 1;
        asbd.mBytesPerFrame = asbd.mBytesPerPacket = channels * 2;
        bytesPerSec = channels * rate * 2;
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
