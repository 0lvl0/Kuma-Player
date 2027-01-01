import assert from 'node:assert/strict'
import test from 'node:test'
import { resolve } from 'node:path'
import { androidRustFlags } from '../tools/android-rustflags.mjs'

test('Android 构建替换个人目录，含空格的路径保持为单个 rustc 参数', () => {
  const home = resolve('test home')
  const root = resolve(home, 'Kuma')
  const args = androidRustFlags(root, {
    CARGO_ENCODED_RUSTFLAGS: '-C\x1fopt-level=2',
    CARGO_HOME: resolve(home, 'cache dir'), RUSTUP_HOME: resolve(home, 'rust'),
    CARGO_TARGET_DIR: 'out', NDK_HOME: resolve(home, 'ndk'),
  }, home).split('\x1f')
  assert.deepEqual(args.slice(0, 2), ['-C', 'opt-level=2'])
  const names = args.slice(2).map(arg => arg.split('=/kuma-build/')[1])
  assert.equal(names.length, 6)
  assert.ok(names.indexOf('user') < names.indexOf('src'))
  assert.ok(names.indexOf('src') < names.indexOf('target'))
  assert.ok(args.includes('--remap-path-prefix=' + resolve(root, 'out') + '=/kuma-build/target'))
  assert.ok(args.includes('--remap-path-prefix=' + resolve(home, 'cache dir') + '=/kuma-build/cargo'))
})

test('保留已有目标参数，并按 Cargo 规则优先使用显式 RUSTFLAGS', () => {
  const target = { CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS: '-C link-arg=-Wl,-z,max-page-size=16384' }
  const flags = env => androidRustFlags(process.cwd(), env).split('\x1f').slice(0, 2)
  assert.deepEqual(flags(target), ['-C', 'link-arg=-Wl,-z,max-page-size=16384'])
  assert.deepEqual(flags({ ...target, RUSTFLAGS: '  -C   opt-level=1 ' }), ['-C', 'opt-level=1'])
})
