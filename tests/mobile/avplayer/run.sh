#!/bin/sh
# Use a dedicated, booted iPhone simulator. This test switches to Settings.
# Requires the Xcode and iOS Rust toolchains, cached Cargo dependencies and ffmpeg.
set -eu
if [ "$#" != 1 ] || ! printf '%s' "$1" | grep -Eq '^[0-9A-Fa-f-]{36}$'; then
    echo "Usage: sh tests/mobile/avplayer/run.sh <simulator-UDID>" >&2
    exit 2
fi
sim=$1
if ! xcrun simctl list devices booted | grep -Fiq "($sim)"; then
    echo "请先启动指定的专用 iPhone 模拟器。" >&2
    exit 2
fi
cd "$(dirname "$0")/../../.."
dir=$PWD/tests/mobile/avplayer
work=$(mktemp -d)
id="org.kumaplayer.avprobe.x$(uuidgen)"
app="$work/Probe.app"
installed=no
cleanup() {
    if [ "$installed" = yes ]; then xcrun simctl uninstall "$sim" "$id"; fi
    rm -rf "$work"
}
trap cleanup EXIT

# Reuse the workspace's locked transitive versions without adding a test-only
# static library or a second lockfile to production builds.
cp Cargo.lock "$work/"
ln -s "$dir/bridge.rs" "$work/"
cat > "$work/Cargo.toml" <<EOF
[workspace]
[package]
name = "avplayer-probe"
version = "0.0.0"
edition = "2021"
[lib]
crate-type = ["staticlib"]
path = "bridge.rs"
[dependencies]
kuma-core = { path = "$PWD/crates/kuma-core" }
axum = "0.8"
tokio = { version = "1", features = ["rt-multi-thread"] }
serde_json = "1"
EOF
export CARGO_PROFILE_DEV_DEBUG=0 IPHONEOS_DEPLOYMENT_TARGET=16.0
target=${CARGO_TARGET_DIR:-"$PWD/target/avplayer-probe"}
cargo build --offline --manifest-path "$work/Cargo.toml" --target-dir "$target" --target aarch64-apple-ios-sim
mkdir -p "$app/album"
ffmpeg -v error -f lavfi -i "sine=frequency=330:duration=6" "$app/album/a.wav"
ffmpeg -v error -f lavfi -i "sine=frequency=440:duration=150" \
    -ac 2 -c:a aac -b:a 160k -movflags +faststart "$app/album/b.m4a"
plist="$app/Info.plist"
cp src-tauri/ios/KumaPlayer/Info.plist "$plist"
plutil -replace CFBundleIdentifier -string "$id" "$plist"
plutil -replace CFBundleExecutable -string Probe "$plist"
plutil -replace CFBundleName -string Probe "$plist"
plutil -replace CFBundleDisplayName -string 'Kuma AV Probe' "$plist"
plutil -replace CFBundleVersion -string 1 "$plist"
plutil -replace CFBundleShortVersionString -string 1.0 "$plist"
plutil -insert UIApplicationSceneManifest -json '{"UIApplicationSupportsMultipleScenes":false,"UISceneConfigurations":{}}' "$plist"
xcrun --sdk iphonesimulator swiftc -swift-version 5 -target arm64-apple-ios16.0-simulator \
    -parse-as-library "$dir/Probe.swift" "$target/aarch64-apple-ios-sim/debug/libavplayer_probe.a" \
    -framework Security -framework SystemConfiguration -o "$app/Probe"
xcrun simctl install "$sim" "$app"
installed=yes
xcrun simctl launch --console "$sim" "$id" >"$work/log" 2>&1 &
pid=$!
await_marker() {
    count=0
    until grep -q "AVPROBE $1" "$work/log"; do
        if ! kill -0 "$pid" 2>/dev/null || [ "$count" -gt "$2" ]; then
            cat "$work/log" >&2
            exit 1
        fi
        sleep 0.25
        count=$((count + 1))
    done
}
await_marker BACKGROUND_READY 100
echo "正在切到系统设置，等待 150 秒的音轨在后台播完。"
xcrun simctl launch "$sim" com.apple.Preferences
await_marker FOREGROUND_READY 720
xcrun simctl launch "$sim" "$id"
await_marker PASS 100
wait "$pid"
grep AVPROBE "$work/log"
