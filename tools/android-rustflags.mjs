// Rust retains source locations in panic messages even with symbols stripped.
// Use Cargo's encoded form so checkouts and SDKs with spaces stay one argument.
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export function androidRustFlags(root, env, home = homedir()) {
  const separator = '\x1f'
  const flags = env.CARGO_ENCODED_RUSTFLAGS !== undefined
    ? env.CARGO_ENCODED_RUSTFLAGS.split(separator).filter(Boolean)
    : (env.RUSTFLAGS ?? env.CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS ?? '').split(/\s+/).filter(Boolean)
  // rustc uses the last matching rule. Put narrower directories last.
  const paths = [
    [home, 'user'], [root, 'src'], [env.CARGO_HOME || join(home, '.cargo'), 'cargo'],
    [env.RUSTUP_HOME || join(home, '.rustup'), 'toolchain'],
    [env.CARGO_TARGET_DIR || join(root, 'target'), 'target'],
    [env.NDK_HOME || env.ANDROID_NDK_HOME, 'ndk'],
  ].filter(([path]) => path).map(([path, name]) => [resolve(root, path), name])
  for (const [path, name] of paths.sort(([a], [b]) => a.length - b.length)) {
    flags.push('--remap-path-prefix=' + path + '=/kuma-build/' + name)
  }
  return flags.join(separator)
}
