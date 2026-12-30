import { spawnSync } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// This is deliberately narrower than cargo clean. The same target tree also
// contains the packaged apps and libraries used directly by Xcode and Gradle.
const cargoTag = 'Signature: 8a477f597d28d172789f06886806bc55'
const triples = /^(aarch64|x86_64|i686|armv7|universal)-(apple-(darwin|ios(-sim)?)|pc-windows-(msvc|gnu)|linux-android(eabi)?)$/
const gradle = 'src-tauri/gen/android'

// Never follow redirected parents, even if the final component looks normal.
export function localPath(root, name, file = false) {
  let path = root
  for (const part of name.split('/')) {
    if (!part || part === '.' || part === '..' || /[\\:]/.test(part)) return
    path = join(path, part)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink()) return
  }
  const stat = lstatSync(path)
  if (file ? stat.isFile() : stat.isDirectory()) return path
}

function isCargo(root, base) {
  const tag = localPath(root, base + '/CACHEDIR.TAG', true)
  return tag && readFileSync(tag, 'utf8').startsWith(cargoTag)
}

// Refuse a whole candidate if it contains a mount, private material or an
// exported installer. rmSync unlinks internal symlinks without walking them.
function disposable(dir, device, simulator) {
  if (lstatSync(dir).dev !== device) return false
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const name = entry.name
    if (/^(?:\.env(?:\..*)?|secrets|private|state)$|\.(?:ipa|apk|aab|dmg|pkg|p12|pfx|key|pem|jks|keystore|mobileprovision|sqlite(?:3)?|xcarchive)$/i.test(name)) return false
    if (/\.db$/i.test(name) && name !== 'build.db') return false
    if (!simulator && /\.app$/i.test(name)) return false
    if (name === '.git' && !dir.endsWith(join('checkouts', 'swift-rs'))) return false
    if (entry.isDirectory() && !disposable(join(dir, name), device, simulator)) return false
  }
  return true
}

export function cachePaths(project) {
  const root = realpathSync(project)
  const device = lstatSync(root).dev
  const candidates = []
  function add(dir, ...names) {
    for (const name of names) {
      const path = localPath(root, dir + '/' + name)
      if (path && disposable(path, device, name === 'Build/Products/Debug-iphonesimulator')) candidates.push(path)
    }
  }
  for (const base of ['target', 'target/ios-session', 'target/avplayer-probe']) {
    if (!isCargo(root, base)) continue
    const targets = readdirSync(join(root, base)).filter(name => triples.test(name))
    for (const target of ['', ...targets]) {
      for (const profile of ['debug', 'release']) {
        const dir = [base, target, profile].filter(Boolean).join('/')
        if (!localPath(root, dir + '/.cargo-lock', true) && !localPath(root, dir + '/.cargo-build-lock', true)) continue
        add(dir, 'build', 'deps', 'incremental', '.fingerprint', 'examples')
        // Keep the device library used by the Xcode project and the Android
        // shared libraries referenced by jniLibs, including after a Mac build.
        for (const name of readdirSync(join(root, dir))) {
          if (!/^lib(kuma_player_lib|kuma_core|avplayer_probe)\.(a|d|dylib|rlib)$/.test(name)) continue
          if (dir === 'target/aarch64-apple-ios/release' && name === 'libkuma_player_lib.a') continue
          const path = localPath(root, dir + '/' + name, true)
          if (path) candidates.push(path)
        }
      }
    }
  }
  const sim = 'target/ios-simulator/xcode'
  if (localPath(root, sim + '/Build/Intermediates.noindex/XCBuildData/build.db', true)) {
    add(sim, 'Build/Intermediates.noindex', 'Build/Products/Debug-iphonesimulator', 'Index.noindex',
      'ModuleCache.noindex', 'CompilationCache.noindex', 'SDKStatCaches.noindex', 'SDKExplicitPrecompiledModules')
  }
  if (localPath(root, gradle + '/app/build.gradle.kts', true)) {
    for (const dir of [gradle, gradle + '/buildSrc']) {
      add(dir, '.gradle/configuration-cache', '.gradle/buildOutputCleanup', '.kotlin/sessions')
      const cache = localPath(root, dir + '/.gradle')
      if (cache) add(dir + '/.gradle', ...readdirSync(cache).filter(name => /^\d+(\.\d+)+$/.test(name)))
    }
    add(gradle, 'build/reports', 'buildSrc/build')
    add(gradle + '/app/build', 'intermediates', 'kotlin', 'tmp')
  }
  add('node_modules', '.vite', '.vite-temp')
  return candidates
}

function busy(root) {
  // Also respect builds started outside the package scripts.
  if (process.platform === 'darwin') {
    const check = spawnSync('/usr/sbin/lsof', ['-nP', '-a', '-u', String(process.getuid()), '-Fn'], {
      encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    })
    if (check.status !== 0) return true
    return ['target/', gradle + '/', 'node_modules/.vite'].some(name => check.stdout.includes('\nn' + root + '/' + name))
  }
  const check = process.platform === 'win32'
    ? spawnSync('tasklist', ['/fo', 'csv', '/nh'], { encoding: 'utf8' })
    : spawnSync('ps', ['-A', '-o', 'comm='], { encoding: 'utf8' })
  return check.status !== 0 || /^"?(cargo|rustc|clippy-driver|xcodebuild|gradle)(\.exe")?(,|$)/im.test(check.stdout)
}

// Only the package entry points call this, after checking their final artifacts.
export function cleanBuildCache(project) {
  try {
    const root = realpathSync(project)
    const paths = cachePaths(root)
    if (!paths.length) return
    if (busy(root)) {
      console.warn('构建目录可能仍在使用，本次保留缓存。')
      return
    }
    for (const path of paths) {
      const name = relative(root, path).split(sep).join('/')
      const file = !lstatSync(path).isDirectory()
      if (localPath(root, name, file) !== path) throw new Error('缓存路径已改变 ' + name)
      rmSync(path, { recursive: !file, maxRetries: 2 })
    }
    console.log('安装包已校验，已清理 ' + paths.length + ' 处编译缓存和测试临时文件。')
  } catch (error) {
    console.warn('安装包已校验，部分缓存未清理。', error.message)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url))
  if (process.argv[2] !== '--dry-run') throw new Error('仅支持 --dry-run。实际清理由打包流程在校验后执行。')
  for (const path of cachePaths(root)) console.log(relative(root, path))
}
