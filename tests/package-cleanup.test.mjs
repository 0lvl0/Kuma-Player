import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { cachePaths, cleanBuildCache } from '../tools/clean-build-cache.mjs'
import { finishPackage, watchPackage } from '../tools/verify-package.mjs'

test.beforeEach(t => {
  const previous = process.env.CARGO_TARGET_DIR
  delete process.env.CARGO_TARGET_DIR
  t.after(() => {
    if (previous !== undefined) process.env.CARGO_TARGET_DIR = previous
    else delete process.env.CARGO_TARGET_DIR
  })
})

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kuma-test-cleanup-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = name => join(root, name)
  const put = (name, data = 'keep') => {
    const path = file(name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
    return path
  }
  const tag = 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n'
  put('target/CACHEDIR.TAG', tag)
  put('target/release/.cargo-lock')
  const cache = put('target/release/build/crate/out/lib.rlib')
  const keep = [
    'target/release/bundle/macos/Kuma Player.app/Contents/MacOS/kuma-tauri',
    'target/release/kuma-tauri', 'target/aarch64-apple-ios/release/libkuma_player_lib.a',
    'target/aarch64-linux-android/release/libkuma_player_lib.so', 'target/next-mount/data',
    'state/mobile-build-ios-0.2.7', 'release/mobile/preview-tauri-1/home.png',
    'release/mobile/retained.ipa', 'release/mac/archive/old.zip', 'node_modules/dependency/index.js',
    'src-tauri/gen/android/app/build/outputs/apk/release/keep.apk',
    'src-tauri/gen/android/key.jks', 'src/renderer/main.tsx', 'tests/e2e/fixtures/test.mp4',
  ].map(name => put(name))
  return { root, tag, file, put, cache, checkKept() {
    for (const path of keep) assert.equal(readFileSync(path, 'utf8'), 'keep', path)
  } }
}

test('只列出当前工程可再生成的文件，清理后保留安装包、运行库、源文件和依赖', t => {
  const { root, tag, file, put, cache, checkKept } = fixture(t)
  put('target/debug/.cargo-lock')
  put('target/aarch64-apple-ios/release/.cargo-build-lock')
  put('target/aarch64-linux-android/release/.cargo-lock')
  put('target/ios-session/CACHEDIR.TAG', tag)
  put('target/ios-session/aarch64-apple-ios-sim/debug/.cargo-lock')
  put('target/avplayer-probe/CACHEDIR.TAG', tag)
  put('target/avplayer-probe/debug/.cargo-lock')
  put('src-tauri/gen/android/app/build.gradle.kts')
  const remove = [
    'target/debug/deps/executable', 'target/debug/incremental/old/object',
    'target/aarch64-apple-ios/release/build/lib/out/object',
    'target/aarch64-linux-android/release/.fingerprint/plugin/hash',
    'target/ios-session/aarch64-apple-ios-sim/debug/libkuma_player_lib.a',
    'target/avplayer-probe/debug/build/audio/lib.a',
    'target/ios-simulator/xcode/Build/Intermediates.noindex/XCBuildData/build.db',
    'src-tauri/gen/android/app/build/intermediates/shader.o',
    'src-tauri/gen/android/.gradle/9.9.2/transforms/data',
    'node_modules/.vite/deps/compiled.js',
  ].map(name => put(name))
  const listed = cachePaths(root)
  assert(listed.includes(file('target/release/build')))
  assert(existsSync(cache))
  cleanBuildCache(root)
  assert(!existsSync(cache))
  for (const path of remove) assert(!existsSync(path), path)
  checkKept()
  assert.deepEqual(cachePaths(root), [])
})

test('跳过重定向路径、未标记目录、误放的安装包和私有数据', t => {
  const { root, file, put, checkKept } = fixture(t)
  const outside = put('other/keep')
  symlinkSync(file('other'), file('target/release/incremental'), 'junction')
  symlinkSync(file('other'), file('target/ios-session'), 'junction')
  const privateFiles = [
    put('target/release/build/keys/signing.p12'),
    put('target/release/deps/store.sqlite'),
    put('target/release/examples/export.ipa'),
    put('target/debug/build/no-cargo-lock'),
    put('target/avplayer-probe/debug/.cargo-lock'),
    put('target/avplayer-probe/debug/build/no-cargo-tag'),
  ]
  assert.deepEqual(cachePaths(root), [])
  cleanBuildCache(root)
  for (const p of [outside, ...privateFiles]) assert.equal(readFileSync(p, 'utf8'), 'keep')
  checkKept()
})

test('自定义 Cargo 路径不可触发对默认目录或外部目录的删除', t => {
  const { root, put, cache } = fixture(t)
  const other = put('custom/debug/build/dependency')
  process.env.CARGO_TARGET_DIR = join(root, 'custom')
  const verify = watchPackage(root, 'win32', ['--bundles', 'nsis'], '0.2.7', 1)
  put('target/release/bundle/nsis/Kuma Player_0.2.7_x64-setup.exe', 'not produced here')
  finishPackage(root, verify)
  assert(existsSync(cache) && existsSync(other))
})

test('没有新包、帮助选项、无安装包构建和校验失败均保留缓存', t => {
  const { root, put, cache, checkKept } = fixture(t)
  const installer = 'target/release/bundle/nsis/Kuma Player_0.2.7_x64-setup.exe'
  put(installer, 'previous')
  const start = args => watchPackage(root, 'win32', args, '0.2.7', 1)
  const unexpected = () => assert.fail('没有新安装包时不能记录成功')
  finishPackage(root, start([]), unexpected)
  for (const arg of ['--help', '--no-bundle', '--version']) {
    const verify = start([arg])
    put(installer, arg)
    finishPackage(root, verify, unexpected)
  }
  const verify = start([])
  put(installer, 'truncated installer')
  assert.throws(() => finishPackage(root, verify), /安装程序/)
  assert.throws(() => finishPackage(root, () => true, () => { throw new Error('record') }), /record/)
  assert(existsSync(cache))
  checkKept()
})

test('只有本次新生成且检查通过的安装包才能触发清理', t => {
  const { root, put, cache, checkKept } = fixture(t)
  const verify = watchPackage(root, 'win32', ['--bundles', 'nsis'], '0.2.7', 1)
  const bytes = Buffer.alloc(512)
  bytes.write('MZ')
  bytes.writeUInt32LE(128, 60)
  bytes.write('PE\0\0', 128)
  const output = put('target/release/bundle/nsis/Kuma Player_0.2.7_x64-setup.exe', bytes)
  finishPackage(root, verify, () => assert(existsSync(cache)))
  assert(!existsSync(cache))
  assert.deepEqual(readFileSync(output), bytes)
  checkKept()
})

test('构建目录仍在使用时不删除，释放后可重试', { skip: process.platform !== 'darwin' }, t => {
  const { root, cache } = fixture(t)
  const fd = openSync(cache, 'r')
  try {
    cleanBuildCache(root)
    assert(existsSync(cache))
  } finally { closeSync(fd) }
  cleanBuildCache(root)
  assert(!existsSync(cache))
})

test('APK 和 AAB 需要各自完整的清单、代码及原生库，缺少任何一项不清理', { skip: process.platform !== 'darwin' }, t => {
  const { root, file, put, cache, checkKept } = fixture(t)
  const begin = () => watchPackage(root, 'android', [], '0.2.7', 1)
  const archive = (name, entries) => {
    const target = file('src-tauri/gen/android/app/build/outputs/' + name)
    mkdirSync(dirname(target), { recursive: true })
    for (const path of entries) put('staging/' + path)
    execFileSync('/usr/bin/zip', ['-q', target, ...entries], { cwd: file('staging') })
    return target
  }
  const apkEntries = ['AndroidManifest.xml', 'classes.dex', 'lib/arm64-v8a/libkuma_player_lib.so']
  const first = begin()
  const apk = archive('apk/arm64/debug/app-arm64-debug.apk', apkEntries)
  const aab = archive('bundle/arm64Release/app-arm64-release.aab', ['base/manifest/AndroidManifest.xml', 'base/dex/classes.dex'])
  assert.throws(() => finishPackage(root, first), /Android 安装包/)
  assert(existsSync(cache))
  const retry = begin()
  archive('bundle/arm64Release/app-arm64-release.aab', ['base/lib/arm64-v8a/libkuma_player_lib.so'])
  finishPackage(root, retry)
  assert(!existsSync(cache))
  assert(existsSync(apk) && existsSync(aab))
  checkKept()
})
