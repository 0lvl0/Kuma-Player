// Offline only. Sign the final installation files, then replace the channel manifest last.
import { execFileSync } from 'node:child_process'
import { createHash, verify } from 'node:crypto'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('..', import.meta.url))
const origin = 'https://kikoclaw.cloud/kuma/updates/v1/'
const platforms = {
  macos: ['dmg', 'macOS · Apple 芯片和 Intel', '应用使用临时签名，未经 Apple 公证。确认来源和校验值后退出播放器，把新版拖到“应用程序”替换旧版。'],
  windows: ['exe', 'Windows · x64', '安装程序未使用 Windows 代码签名。确认来源和校验值后退出播放器，为当前用户运行安装程序。'],
  ios: ['ipa', 'iPhone 和 iPad', '这是未签名的 IPA，需要在电脑上用自己的 Apple 账户签名。请沿用原来的账户、应用标识和签名工具覆盖安装。'],
  android: ['apk', 'Android · ARM64', '覆盖安装要求新旧 APK 的应用标识和签名一致。如果系统提示签名冲突，请保留旧版，核对下载来源。'],
}

// Tauri CLI outputs base64-encoded Minisign text. Verify both the prehashed
// payload and its version-bearing trusted comment against the embedded key.
export function verifySignature(bytes, signature, version, publicKey) {
  const lines = value => Buffer.from(value, 'base64').toString().trimEnd().split(/\r?\n/)
  const key = Buffer.from(lines(publicKey)[1], 'base64')
  const [, encoded, comment, global] = lines(signature)
  const packet = Buffer.from(encoded, 'base64')
  const raw = packet.subarray(10)
  const signed = comment.slice('trusted comment: '.length)
  const publicJwk = { format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: key.subarray(10).toString('base64url') } }
  if (key.length !== 42 || packet.length !== 74 || packet.toString('ascii', 0, 2) !== 'ED'
    || !packet.subarray(2, 10).equals(key.subarray(2, 10))
    || !comment.startsWith('trusted comment: ') || !signed.split('\t').includes('version:' + version)
    || !verify(null, createHash('blake2b512').update(bytes).digest(), publicJwk, raw)
    || !verify(null, Buffer.concat([raw, Buffer.from(signed)]), publicJwk, Buffer.from(global, 'base64'))) {
    throw new Error('签名与应用内置公钥、安装包或版本号不匹配。')
  }
  return true
}

function sign(file, version, publicKey) {
  const env = { ...process.env }
  delete env.TAURI_SIGNING_PRIVATE_KEY
  env.TAURI_SIGNING_PRIVATE_KEY_PATH ||= join(homedir(), '.tauri', 'kuma-player-updater.key')
  env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ??= ''
  execFileSync(process.execPath, [join(root, 'node_modules/@tauri-apps/cli/tauri.js'),
    'signer', 'sign', '--app-version', version, file], { stdio: ['ignore', 'ignore', 'pipe'], env })
  const signature = readFileSync(file + '.sig', 'utf8').trim()
  verifySignature(readFileSync(file), signature, version, publicKey)
  rmSync(file + '.sig')
  return signature
}

function checkPackage({ platform, version, build, app, package: file }, name) {
  const prefix = 'KumaPlayer-' + version + '-' + build + '-Tauri-'
  const fail = () => { throw new Error('安装包的平台、应用标识、版本、Build 或文件名不匹配。') }
  if (platform === 'windows') {
    const exe = readFileSync(file)
    if (name !== prefix + 'Windows-x64-setup.exe' || exe.length < 64 || exe.toString('ascii', 0, 2) !== 'MZ'
      || exe.subarray(exe.readUInt32LE(60), exe.readUInt32LE(60) + 4).toString() !== 'PE\0\0'
      || !exe.includes('NullsoftInst') || !exe.includes('Kuma Player\0', 0, 'utf16le')
      || !exe.includes(version + '\0', 0, 'utf16le')) fail()
    return
  }
  if (platform === 'android') {
    const manifest = execFileSync('unzip', ['-p', file, 'AndroidManifest.xml'])
    if (!name.startsWith(prefix + 'Android-') || !['org.kumaplayer.mobile', version].every(
      text => manifest.includes(text + '\0', 0, 'utf16le') || manifest.includes(text + '\0'))
      || !execFileSync('unzip', ['-Z1', file], { encoding: 'utf8' }).split(/\r?\n/).includes('lib/arm64-v8a/libkuma_player_lib.so')) fail()
    return
  }
  const mac = platform === 'macos'
  const plist = mac ? readFileSync(join(app, 'Contents/Info.plist'))
    : execFileSync('unzip', ['-p', file, 'Payload/KumaPlayer.app/Info.plist'])
  const meta = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', '-'], { input: plist }))
  if (meta.CFBundleIdentifier !== (mac ? 'org.kumaplayer.next' : 'org.kumaplayer.mobile')
    || meta.CFBundleExecutable !== (mac ? 'kuma-tauri' : 'KumaPlayer')
    || meta.CFBundleShortVersionString !== version || meta.CFBundleVersion !== build) fail()
  if (mac) {
    if (basename(app) !== 'Kuma Player.app' || !lstatSync(app).isDirectory()
      || name !== prefix + 'macOS-universal.dmg') fail()
    const archs = execFileSync('lipo', ['-archs', join(app, 'Contents/MacOS/kuma-tauri')], { encoding: 'utf8' }).trim().split(/\s+/)
    if (!archs.includes('arm64') || !archs.includes('x86_64')) fail()
    execFileSync('codesign', ['--verify', '--deep', '--strict', app])
    execFileSync('hdiutil', ['verify', file])
  } else {
    execFileSync('unzip', ['-tq', file, 'Payload/KumaPlayer.app/KumaPlayer'])
  }
}

function downloadPage(info, filename, sha256) {
  const [, label, instructions] = platforms[info.platform]
  const notes = info.notes.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return [
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex"><title>Kuma Player · ' + label + '</title>',
    '<style>:root{color-scheme:light dark}body{font:16px/1.7 system-ui;margin:7vh auto;max-width:38rem;padding:0 1.2rem;overflow-wrap:anywhere}',
    'h1{font-size:1.6rem}h2{font-size:1.1rem;margin-top:2rem}a{background:#096d65;color:white;text-decoration:none;padding:.65rem 1rem;border-radius:.65rem;display:inline-block}code{font-size:.9rem}</style>',
    '<main><h1>Kuma Player ' + info.version + '</h1>',
    '<p>' + label + ' · ' + (info.channel === 'beta' ? '测试版' : '正式版') + ' · Build ' + info.build + '</p>',
    '<a download href="./' + filename + '">下载 ' + platforms[info.platform][0].toUpperCase() + ' 安装包</a>',
    '<h2>更新内容</h2><p style="white-space:pre-wrap">' + notes + '</p>',
    '<h2>安装说明</h2><p>' + instructions + '</p>',
    '<p>为保留本机数据，请先备份，再原位更新。不要卸载旧版或清除应用数据。系统拦截或校验不符时请停止安装。</p>',
    '<h2>SHA-256</h2><code>' + sha256 + '</code></main></html>',
  ].join('\n')
}

const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex')

function generate() {
  const fields = ['platform', 'channel', 'version', 'build', 'package', 'app', 'notes', 'out']
  const { values } = parseArgs({ options: Object.fromEntries(fields.map(field => [field, { type: 'string' }])) })
  const { platform, channel, version, build } = values
  if (!Object.hasOwn(platforms, platform) || !['stable', 'beta'].includes(channel)
    || !/^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(version)
    || !/^[1-9]\d*$/.test(build) || Number(build) > 0xffffffff || !values.notes || !values.out
    || !values.package?.endsWith('.' + platforms[platform][0]) || (platform === 'macos') !== !!values.app) {
    throw new Error('请提供 --platform、--channel、--version、--build、--package、--notes 和 --out，仅 macOS 还需 --app。')
  }
  const notes = readFileSync(values.notes, 'utf8').trim()
  if (!notes || Buffer.byteLength(notes) > 8192) throw new Error('请提供 1 至 8192 字节的更新说明。')
  const publicKey = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8')).plugins.updater.pubkey
  const dir = resolve(values.out, channel)
  const folder = platform + '/' + version + '-' + build
  const dest = join(dir, folder)
  const manifest = join(dir, platform + '.json')
  const data = { version, build: Number(build), platform, channel, notes, pub_date: new Date().toISOString() }
  const stem = 'KumaPlayer-' + version + '-' + build + '-' + platform
  const filename = stem + '.' + platforms[platform][0]
  const file = resolve(values.package)
  if (!lstatSync(file).isFile()) throw new Error('安装包必须是普通文件。')
  mkdirSync(join(dir, platform), { recursive: true })
  const lock = join(dir, '.' + platform + '.lock')
  mkdirSync(lock, { mode: 0o700 })
  try {
    if (existsSync(dest)) throw new Error('此版本和 Build 已存在，请勿覆盖。')
    if (existsSync(manifest)) {
      const previous = JSON.parse(readFileSync(manifest, 'utf8'))
      const last = JSON.parse(previous.payload)
      verifySignature(previous.payload, previous.signature, last.version, publicKey)
      const order = (v, b) => [...v.split('.').map(Number), b]
      const old = order(last.version, last.build)
      const diff = order(version, data.build).map((n, i) => n - old[i]).find(n => n !== 0)
      if (last.platform !== platform || last.channel !== channel || !(diff > 0)) throw new Error('禁止版本回退或替换其他平台、渠道。')
    }
    const stage = join(lock, 'staging')
    mkdirSync(stage)
    const staged = join(stage, filename)
    copyFileSync(file, staged)
    const app = values.app && resolve(values.app)
    checkPackage({ ...values, app, package: staged }, basename(file))
    if (platform === 'macos' || platform === 'windows') {
      const archive = app ? stem + '.app.tar.gz' : filename
      if (app) execFileSync('tar', ['-czf', join(stage, archive), '-C', dirname(app), basename(app)],
        { env: { ...process.env, COPYFILE_DISABLE: '1' } })
      data.url = origin + channel + '/' + folder + '/' + archive
      data.signature = sign(join(stage, archive), version, publicKey)
    }
    writeFileSync(join(stage, 'index.html'), downloadPage(data, filename, sha256(staged)))
    data.files = Object.fromEntries(readdirSync(stage).map(name => [name, sha256(join(stage, name))]))
    const payload = JSON.stringify(data)
    const pending = join(lock, 'manifest.json')
    writeFileSync(pending, payload)
    const signature = sign(pending, version, publicKey)
    writeFileSync(pending, JSON.stringify({ payload, signature }) + '\n')
    renameSync(stage, dest)
    renameSync(pending, manifest)
    console.log('本地已生成 ' + manifest)
  } finally {
    rmSync(lock, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) generate()
