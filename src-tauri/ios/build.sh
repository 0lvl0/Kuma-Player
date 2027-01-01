#!/bin/sh
# Link the same Tauri library for an Apple silicon simulator or unsigned device preview.
set -eu
cd "$(dirname "$0")/../.."
export IPHONEOS_DEPLOYMENT_TARGET=16.0
export CARGO_TARGET_DIR="$PWD/target"
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}"
project="$PWD/src-tauri/ios/KumaPlayer.xcodeproj"
version="$(node -p "require('./package.json').version")"
out="$PWD/release/mobile"
mode=${1:-sim}
case "$mode" in
  sim)
    target=aarch64-apple-ios-sim
    sdk=iphonesimulator
    config=Debug
    destination='generic/platform=iOS Simulator'
    export CARGO_PROFILE_DEV_DEBUG=0
    set --
    ;;
  unsigned)
    target=aarch64-apple-ios
    sdk=iphoneos
    config=Release
    destination='generic/platform=iOS'
    set -- --release
    ;;
  *) echo "用法：sh src-tauri/ios/build.sh [sim|unsigned]" >&2; exit 2;;
esac
KUMA_MOBILE_BUILD="$(node mobile/build-number.mjs "$mode")"
export KUMA_MOBILE_BUILD
npm run build:tauri-ui
cargo build --locked -p kuma-tauri --lib --target "$target" "$@"
if [ "$mode" = sim ]; then
    work="$PWD/target/ios-simulator"
    # An unsigned simulator process cannot save a server connection in
    # Keychain. Use an ad hoc identity without selecting a developer team.
    set -- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= CODE_SIGN_IDENTITY=- \
      CODE_SIGNING_ALLOWED=YES CODE_SIGNING_REQUIRED=YES
else
    work=$(mktemp -d)
    trap 'echo "打包未完成，临时目录已保留 $work" >&2' EXIT
    set -- CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO
fi
xcodebuild -project "$project" -scheme KumaPlayer -configuration "$config" \
  -destination "$destination" -derivedDataPath "$work/xcode" ARCHS=arm64 \
  CURRENT_PROJECT_VERSION="$KUMA_MOBILE_BUILD" MARKETING_VERSION="$version" \
  "$@" build
bundle="$work/xcode/Build/Products/$config-$sdk/KumaPlayer.app"
test "$(plutil -extract CFBundleShortVersionString raw "$bundle/Info.plist")" = "$version"
test "$(plutil -extract CFBundleVersion raw "$bundle/Info.plist")" = "$KUMA_MOBILE_BUILD"
test "$(plutil -extract CFBundleIdentifier raw "$bundle/Info.plist")" = "org.kumaplayer.mobile"
xcrun lipo "$bundle/KumaPlayer" -verify_arch arm64
if [ "$mode" = sim ]; then
    codesign --verify "$bundle"
    echo "$bundle"
    exit 0
fi
test "$(plutil -extract CFBundleSupportedPlatforms.0 raw "$bundle/Info.plist")" = "iPhoneOS"
mkdir -p "$out" "$work/Payload"
ditto "$bundle" "$work/Payload/KumaPlayer.app"
name="KumaPlayer-$version-$KUMA_MOBILE_BUILD-Tauri-unsigned.ipa"
(cd "$work" && /usr/bin/zip -qr "$name" Payload)
unzip -tq "$work/$name"
unzip -p "$work/$name" Payload/KumaPlayer.app/Info.plist | cmp - "$bundle/Info.plist"
unzip -p "$work/$name" Payload/KumaPlayer.app/KumaPlayer | cmp - "$bundle/KumaPlayer"
test ! -e "$out/$name" && test ! -L "$out/$name" || { echo "安装包路径已存在，无法覆盖。" >&2; exit 1; }
mv -n "$work/$name" "$out/$name"
test ! -e "$work/$name"
test -f "$out/$name"
test -s "$out/$name"
node mobile/build-number.mjs record
node mobile/prune-builds.mjs
trap - EXIT
rm -rf "$work"
node --input-type=module -e "import { cleanBuildCache } from './tools/clean-build-cache.mjs'; cleanBuildCache(process.cwd())"
echo "$out/$name"
