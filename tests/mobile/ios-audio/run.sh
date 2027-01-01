#!/bin/sh
# Runs the exact production Swift files in an isolated app, with a small C
# stand-in for the Rust caller and synthetic loopback audio. No real accounts.
# Set KUMA_AUDIO_LONG=1 to include 75s of background playback and 25s with
# the progress sampler suspended through the return to the foreground.
set -eu
if [ "$#" != 1 ] || ! printf '%s' "$1" | grep -Eq '^[0-9A-Fa-f-]{36}$' ||
    ! xcrun simctl list devices booted | grep -Fiq "($1)"; then
    echo "请指定单独启动的 iOS 模拟器 UDID。验收时会切到系统设置。" >&2
    exit 2
fi
sim=$1
cd "$(dirname "$0")/../../.."
dir=$PWD/tests/mobile/ios-audio
src=$PWD/src-tauri/ios/KumaPlayer
work=$(mktemp -d)
id="org.kumaplayer.nativeprobe.x$(uuidgen)"
installed=no
cleanup() {
    if [ "$installed" = yes ]; then xcrun simctl uninstall "$sim" "$id"; fi
    if [ -n "$server" ]; then
        kill "$server" 2>/dev/null || true
        wait "$server" 2>/dev/null || true
    fi
    rm -rf "$work"
}
server=
trap cleanup EXIT
cd "$work"
mkdir Probe.app
cp "$src/Info.plist" Probe.app/
plist=Probe.app/Info.plist
plutil -replace CFBundleIdentifier -string "$id" "$plist"
plutil -replace CFBundleExecutable -string Probe "$plist"
plutil -replace CFBundleName -string Probe "$plist"
plutil -replace CFBundleDisplayName -string 'Kuma Native Probe' "$plist"
plutil -replace CFBundleVersion -string 1 "$plist"
plutil -replace CFBundleShortVersionString -string 1.0 "$plist"
plutil -insert UIApplicationSceneManifest -json '{"UIApplicationSupportsMultipleScenes":false,"UISceneConfigurations":{}}' "$plist"
if [ "${KUMA_AUDIO_LONG:-0}" = 1 ]; then plutil -insert LongBackground -bool YES "$plist"; fi
ffmpeg -v error -f lavfi -i "sine=frequency=330:duration=16" a.wav
ffmpeg -v error -f lavfi -i "sine=frequency=440:duration=30" -c:a aac -movflags +faststart b.m4a
ffmpeg -v error -f lavfi -i "sine=frequency=550:duration=3" -ac 2 -c:a vorbis -strict -2 c.ogg
ffmpeg -v error -f lavfi -i "sine=frequency=660:sample_rate=48000:duration=240" -ac 2 -fflags +bitexact d.wav
ffmpeg -v error -f lavfi -i "color=c=skyblue:s=640x480" -frames:v 1 cover.jpg
cat > entry.c <<'EOF'
#include <stdint.h>
extern void probe_start(void);
extern void probe_event(const char *);
static void (*audio_command)(const char *);
void kuma_register_native_audio(void (*callback)(const char *)) { audio_command = callback; }
// This audio-only probe has no WebView.
void kuma_register_appearance(void (*callback)(void *, int32_t)) { (void)callback; }
void kuma_register_video_status_bar(void (*callback)(void *, _Bool)) { (void)callback; }
void kuma_register_comic_picker(void (*callback)(void *, uint64_t, const char *)) { (void)callback; }
void kuma_ios_comic_folder(uint64_t request, const char *path, _Bool cancelled) {
    (void)request; (void)path; (void)cancelled;
}
void start_app(void) { probe_start(); }
void kuma_ios_event(int event) {}
void kuma_native_audio_event(const char *json) { probe_event(json); }
void probe_send(const char *json) { audio_command(json); }
EOF
target=arm64-apple-ios16.0-simulator
xcrun --sdk iphonesimulator clang -target "$target" -c entry.c -o entry.o
xcrun --sdk iphonesimulator swiftc -swift-version 5 -target "$target" \
    "$src"/*.swift "$dir/Probe.swift" entry.o -o Probe.app/Probe
python3 "$dir/fixture.py" &
server=$!
while [ ! -s Probe.app/base.txt ]; do kill -0 "$server"; sleep 0.1; done
# Give the media daemon a real bundle identity. The ad hoc signature uses
# no developer certificate and applies only to this throwaway simulator app.
codesign --force --sign - --identifier "$id" Probe.app
xcrun simctl install "$sim" Probe.app
installed=yes
xcrun simctl launch --console "$sim" "$id" >log 2>&1 &
pid=$!
await_marker() {
    count=0
    until grep -q "NATIVE $1" log; do
        if ! kill -0 "$pid" 2>/dev/null || [ "$count" -gt "$2" ]; then
            cat log >&2
            exit 1
        fi
        sleep 0.25
        count=$((count + 1))
    done
}
if [ "${KUMA_AUDIO_LONG:-0}" = 1 ]; then
    await_marker BACKGROUND 480
else
    await_marker BACKGROUND 180
fi
xcrun simctl launch "$sim" com.apple.Preferences
await_marker FOREGROUND 560
xcrun simctl launch "$sim" "$id"
await_marker PASS 400
wait "$pid"
grep NATIVE log
