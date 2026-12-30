import { execFileSync } from 'node:child_process'
import { closeSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cleanBuildCache, localPath } from './clean-build-cache.mjs'

function verifyMac(app, version, build) {
  const plist = localPath(app, 'Contents/Info.plist', true)
  const exe = localPath(app, 'Contents/MacOS/kuma-tauri', true)
  if (!plist || !exe || !lstatSync(exe).size) throw new Error('Mac 应用缺少可执行文件或版本信息。')
  const meta = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', plist]))
  if (meta.CFBundleIdentifier !== 'org.kumaplayer.next' || meta.CFBundleExecutable !== 'kuma-tauri'
    || meta.CFBundleShortVersionString !== version || meta.CFBundleVersion !== String(build)) {
    throw new Error('Mac 应用的标识、版本或 Build 号不匹配。')
  }
  execFileSync('codesign', ['--verify', '--deep', '--strict', app])
}

function verifyInstaller(file, version) {
  const fd = openSync(file, 'r')
  try {
    const header = Buffer.alloc(64)
    const magic = Buffer.alloc(4)
    if (!file.endsWith('-setup.exe') || !file.includes('_' + version + '_')
      || readSync(fd, header, 0, 64, 0) !== 64 || header.toString('ascii', 0, 2) !== 'MZ'
      || readSync(fd, magic, 0, 4, header.readUInt32LE(60)) !== 4 || magic.readUInt32LE() !== 0x4550) {
      throw new Error('Windows 安装程序的版本或可执行文件头不匹配。')
    }
  } finally { closeSync(fd) }
}

function verifyAndroid(file) {
  const aab = file.endsWith('.aab')
  const jar = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'jar.exe' : 'jar') : 'jar'
  const options = { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
  const list = process.platform === 'darwin'
    ? execFileSync('/usr/bin/unzip', ['-Z1', file], options)
    : execFileSync(jar, ['tf', file], options)
  if (process.platform === 'darwin') execFileSync('/usr/bin/unzip', ['-tq', file])
  const entries = new Set(list.split(/\r?\n/))
  if (!entries.has(aab ? 'base/manifest/AndroidManifest.xml' : 'AndroidManifest.xml')
    || !entries.has(aab ? 'base/dex/classes.dex' : 'classes.dex')
    || !entries.has((aab ? 'base/' : '') + 'lib/arm64-v8a/libkuma_player_lib.so')) {
    throw new Error('Android 安装包缺少清单、应用代码或 ARM64 播放库。')
  }
}

function outputs(root, platform, args) {
  const files = new Map()
  const add = (path, product = path) => {
    if (!path) return
    const s = lstatSync(product, { bigint: true })
    files.set(path, [s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/'))
  }
  function scan(dir, pattern) {
    const path = localPath(root, dir)
    if (!path) return
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const name = dir + '/' + entry.name
      if (entry.isDirectory()) scan(name, pattern)
      else if (entry.isFile() && pattern.test(entry.name)) add(localPath(root, name, true))
    }
  }
  if (platform === 'android') {
    const dir = 'src-tauri/gen/android/app/build/outputs'
    scan(dir + '/apk', /\.apk$/)
    scan(dir + '/bundle', /\.aab$/)
  } else {
    const index = args.findIndex(arg => arg === '--target' || arg === '-t')
    const target = index >= 0 ? args[index + 1] : args.find(arg => arg.startsWith('--target='))?.slice(9)
    if (target && !/^[\w-]+$/.test(target)) return files
    const profile = args.includes('--debug') || args.includes('-d') ? 'debug' : 'release'
    const bundle = ['target', target, profile, 'bundle'].filter(Boolean).join('/')
    if (platform === 'darwin') {
      const app = localPath(root, bundle + '/macos/Kuma Player.app')
      if (app) add(app, localPath(app, 'Contents/MacOS/kuma-tauri', true))
      scan(bundle + '/dmg', /\.dmg$/)
    }
    if (platform === 'win32') scan(bundle + '/nsis', /-setup\.exe$/i)
  }
  return files
}

// A successful CLI exit can also mean --help or a build without an installer.
// Never use a previous package left on disk as evidence for a new build.
export function watchPackage(project, platform, args, version, build) {
  const root = realpathSync(project)
  if (args.some(arg => ['--help', '-h', '--version', '-V', '--no-bundle'].includes(arg))
    || (platform !== 'android' && process.env.CARGO_TARGET_DIR && resolve(root, process.env.CARGO_TARGET_DIR) !== join(root, 'target'))) {
    return () => false
  }
  const before = outputs(root, platform, args)
  return () => {
    const fresh = [...outputs(root, platform, args)].filter(([path, stamp]) => before.get(path) !== stamp)
    if (!fresh.length) {
      console.warn('未检测到本次生成的安装包，保留构建缓存。')
      return false
    }
    for (const [path] of fresh) {
      if (platform === 'android') verifyAndroid(path)
      else if (platform === 'win32') verifyInstaller(path, version)
      else if (path.endsWith('.dmg')) execFileSync('hdiutil', ['verify', path])
      else verifyMac(path, version, build)
    }
    return true
  }
}

export function finishPackage(root, verify, record) {
  if (!verify()) return
  record?.()
  cleanBuildCache(root)
}
