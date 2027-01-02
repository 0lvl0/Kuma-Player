import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const notes = '改进播放进度保存\n<script>alert(1)</script> & "测试"'
const entry = 'tools/desktop-update-release.mjs'
const decode = text => Buffer.from(text, 'base64')
const lines = text => decode(text).toString('utf8').split(/\r?\n/)

// Independently check both the prehashed content and the signed version comment.
function checkSignature(pub, signature, bytes, version) {
  const raw = decode(lines(pub)[1])
  const key = createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: raw.subarray(10).toString('base64url') }, format: 'jwk',
  })
  const [, body, comment, global] = lines(signature)
  const data = decode(body)
  assert.equal(data.toString('ascii', 0, 2), 'ED')
  assert.deepEqual(data.subarray(2, 10), raw.subarray(2, 10))
  assert.ok(verify(null, createHash('blake2b512').update(bytes).digest(), key, data.subarray(10)))
  const trusted = comment.slice('trusted comment: '.length)
  assert.ok(trusted.split('\t').includes('version:' + version))
  assert.ok(verify(null, Buffer.concat([data.subarray(10), Buffer.from(trusted)]), key, decode(global)))
}

function project(t) {
  const root = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'kuma-update-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'tools'))
  mkdirSync(join(root, 'src-tauri'))
  copyFileSync(new URL('../' + entry, import.meta.url), join(root, entry))
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(root, 'node_modules'), 'junction')
  const env = { HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root }
  for (const name of ['PATH', 'SystemRoot', 'SystemDrive', 'ComSpec']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  function generate(name) {
    const path = join(root, name + '.key')
    execFileSync(process.execPath, ['node_modules/@tauri-apps/cli/tauri.js', 'signer', 'generate', '--ci', '-w', path],
      { cwd: root, env, stdio: 'pipe' })
    return path
  }
  const key = generate('test')
  const pub = readFileSync(key + '.pub', 'utf8').trim()
  writeFileSync(join(root, 'src-tauri/tauri.conf.json'), JSON.stringify({ plugins: { updater: { pubkey: pub } } }))
  writeFileSync(join(root, 'notes.txt'), notes)
  const out = join(root, 'out')

  function release(options = {}, signingKey = key) {
    const args = { platform: 'windows', version: '0.3.0', build: '9', channel: 'beta', notes: 'notes.txt', out, ...options }
    if (!args.package) {
      args.package = `KumaPlayer-${args.version}-${args.build}-Tauri-Windows-x64-setup.exe`
      const exe = Buffer.alloc(4096)
      exe.write('MZ')
      exe.writeUInt32LE(128, 60)
      exe.write('PE\0\0', 128)
      exe.write('Kuma Player\0' + args.version + '\0', 256, 'utf16le')
      exe.write('NullsoftInst', 1024)
      writeFileSync(join(root, args.package), exe)
    }
    const argv = Object.entries(args).flatMap(([name, value]) => ['--' + name, value])
    const run = spawnSync(process.execPath, [entry, ...argv], {
      cwd: root, encoding: 'utf8', env: { ...env, TAURI_SIGNING_PRIVATE_KEY_PATH: signingKey },
    })
    if (run.error) throw run.error
    return run
  }
  function manifest(channel = 'beta', platform = 'windows') {
    const { payload, signature } = JSON.parse(readFileSync(join(out, channel, platform + '.json'), 'utf8'))
    const release = JSON.parse(payload)
    checkSignature(pub, signature, Buffer.from(payload), release.version)
    assert.equal(release.channel, channel)
    assert.equal(release.platform, platform)
    const directory = join(out, channel, platform, release.version + '-' + release.build)
    assert.deepEqual(Object.keys(release.files).sort(), readdirSync(directory).sort())
    for (const [file, digest] of Object.entries(release.files)) {
      assert.equal(createHash('sha256').update(readFileSync(join(directory, file))).digest('hex'), digest)
    }
    return release
  }
  return { root, out, release, manifest, pub, generate }
}

function success(run) { assert.equal(run.status, 0, run.stderr) }
function rejected(run) { assert.ok(run.status > 0, '发布应被拒绝') }

test('更新清单和 Windows 安装包均正确签名，下载页转义说明并给出校验值', t => {
  const { root, out, release, manifest, pub } = project(t)
  success(release())
  const info = manifest()
  assert.equal(info.version, '0.3.0')
  assert.equal(info.build, 9)
  assert.equal(info.notes, notes)
  assert.ok(Number.isFinite(Date.parse(info.pub_date)))
  const name = 'KumaPlayer-0.3.0-9-windows.exe'
  const dir = join(out, 'beta/windows/0.3.0-9')
  assert.equal(info.url, 'https://kikoclaw.cloud/kuma/updates/v1/beta/windows/0.3.0-9/' + name)
  const bytes = readFileSync(join(dir, name))
  assert.deepEqual(bytes, readFileSync(join(root, 'KumaPlayer-0.3.0-9-Tauri-Windows-x64-setup.exe')))
  checkSignature(pub, info.signature, bytes, info.version)
  const html = readFileSync(join(dir, 'index.html'), 'utf8')
  const digest = createHash('sha256').update(bytes).digest('hex')
  assert.equal(info.files[name], digest)
  assert.ok(html.includes(name) && html.includes(digest))
  assert.ok(html.includes('&lt;script&gt;'))
  assert.doesNotMatch(html, /<script/i)
})

test('各渠道独立，Build 和版本按数字递增，拒绝重复或降级并保留原清单', t => {
  const { out, release, manifest } = project(t)
  success(release())
  success(release({ build: '10' }))
  const before = readFileSync(join(out, 'beta/windows.json'))
  rejected(release({ build: '10' }))
  rejected(release({ build: '8' }))
  rejected(release({ version: '0.2.99', build: '11' }))
  success(release({ channel: 'stable', build: '8' }))
  assert.deepEqual(readFileSync(join(out, 'beta/windows.json')), before)
  assert.equal(manifest('stable').build, 8)
  assert.equal(manifest().build, 10)
  success(release({ version: '0.4.0', build: '1' }))
  assert.equal(manifest().build, 1)
  const file = join(out, 'beta/windows.json')
  const tampered = readFileSync(file, 'utf8').replace('改进播放进度保存', '修改了更新内容')
  writeFileSync(file, tampered)
  rejected(release({ version: '0.4.0', build: '2' }))
  assert.equal(readFileSync(file, 'utf8'), tampered)
})

test('私钥不匹配、渠道越界、编号非法或安装程序损坏时不发布', t => {
  const { root, out, release, generate } = project(t)
  rejected(release({}, generate('wrong')))
  rejected(release({ channel: '../stable' }))
  rejected(release({ build: '01' }))
  rejected(release({ platform: 'android' }))
  const file = 'KumaPlayer-0.3.0-9-Tauri-Windows-x64-setup.exe'
  writeFileSync(join(root, file), 'invalid')
  rejected(release({ package: file }))
  assert.ok(!existsSync(join(out, 'beta/windows.json')))
  assert.ok(!existsSync(join(out, 'beta/windows/0.3.0-9')))
  assert.ok(!existsSync(join(root, 'stable/windows.json')))
})

test('iOS 只生成签名提示与下载页面，拒绝错误的包内 Build', { skip: process.platform !== 'darwin' }, t => {
  const { root, out, release, manifest } = project(t)
  const dir = join(root, 'Payload/KumaPlayer.app')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'KumaPlayer'), 'test')
  const plist = { CFBundleIdentifier: 'org.kumaplayer.mobile', CFBundleExecutable: 'KumaPlayer',
    CFBundleShortVersionString: '0.3.0', CFBundleVersion: '9' }
  writeFileSync(join(dir, 'Info.plist'), JSON.stringify(plist))
  execFileSync('plutil', ['-convert', 'binary1', join(dir, 'Info.plist')])
  const ipa = 'KumaPlayer-0.3.0-9-Tauri-unsigned.ipa'
  execFileSync('zip', ['-qr', ipa, 'Payload'], { cwd: root })
  const wrong = ipa.replace('-9-', '-8-')
  copyFileSync(join(root, ipa), join(root, wrong))
  rejected(release({ platform: 'ios', build: '8', package: wrong }))
  success(release({ platform: 'ios', package: ipa }))
  const info = manifest('beta', 'ios')
  assert.equal(info.build, 9)
  assert.ok(!('url' in info) && !('signature' in info))
  assert.equal(info.files['KumaPlayer-0.3.0-9-ios.ipa'], createHash('sha256').update(readFileSync(join(root, ipa))).digest('hex'))
  const html = readFileSync(join(out, 'beta/ios/0.3.0-9/index.html'), 'utf8')
  assert.match(html, /签名/)
  assert.match(html, /KumaPlayer-0\.3\.0-9-ios\.ipa/)
})

test('Android 签名清单包含应用内下载所用的 APK 文件名和摘要，下载页提示覆盖安装要求', { skip: process.platform !== 'darwin' }, t => {
  const { root, out, manifest, release } = project(t)
  const lib = join(root, 'lib/arm64-v8a')
  mkdirSync(lib, { recursive: true })
  writeFileSync(join(lib, 'libkuma_player_lib.so'), 'test')
  writeFileSync(join(root, 'AndroidManifest.xml'), Buffer.from('org.kumaplayer.mobile\x000.3.0\0', 'utf16le'))
  const apk = 'KumaPlayer-0.3.0-9-Tauri-Android-arm64-debug.apk'
  execFileSync('zip', ['-qr', apk, 'lib', 'AndroidManifest.xml'], { cwd: root })
  success(release({ platform: 'android', package: apk }))
  const info = manifest('beta', 'android')
  assert.ok(!('url' in info) && !('signature' in info))
  assert.equal(info.files['KumaPlayer-0.3.0-9-android.apk'],
    createHash('sha256').update(readFileSync(join(root, apk))).digest('hex'))
  const html = readFileSync(join(out, 'beta/android/0.3.0-9/index.html'), 'utf8')
  assert.match(html, /签名/)
  assert.match(html, /KumaPlayer-0\.3\.0-9-android\.apk/)
})

test('macOS 更新包保留通用应用的根目录、可执行权限和签名', { skip: process.platform !== 'darwin' }, t => {
  const { root, out, manifest, release, pub } = project(t)
  const app = 'bundle/Kuma Player.app'
  const plist = app + '/Contents/Info.plist'
  const run = (cmd, args) => execFileSync(cmd, args, {
    cwd: root, encoding: 'utf8', env: { ...process.env, TMPDIR: root, CLANG_MODULE_CACHE_PATH: join(root, 'modules') },
  })
  mkdirSync(join(root, app, 'Contents/MacOS'), { recursive: true })
  writeFileSync(join(root, plist), JSON.stringify({
    CFBundleIdentifier: 'org.kumaplayer.next', CFBundleExecutable: 'kuma-tauri', CFBundlePackageType: 'APPL',
    CFBundleName: 'Kuma Player', CFBundleVersion: '9', CFBundleShortVersionString: '0.3.0',
  }))
  run('plutil', ['-convert', 'xml1', plist])
  writeFileSync(join(root, 'main.c'), 'int main(void) { return 0; }')
  run('xcrun', ['clang', '-arch', 'arm64', '-arch', 'x86_64', '-o', app + '/Contents/MacOS/kuma-tauri', 'main.c'])
  run('codesign', ['--sign', '-', app])
  const dmg = 'KumaPlayer-0.3.0-9-Tauri-macOS-universal.dmg'
  run('hdiutil', ['create', '-quiet', '-srcfolder', 'bundle', '-format', 'UDZO', dmg])
  success(release({ platform: 'macos', app, package: dmg }))
  const info = manifest('beta', 'macos')
  const archive = join(out, 'beta/macos/0.3.0-9/KumaPlayer-0.3.0-9-macos.app.tar.gz')
  checkSignature(pub, info.signature, readFileSync(archive), info.version)
  assert.equal(Object.keys(info.files).length, 3)
  assert.ok(run('tar', ['-tzf', archive]).trim().split('\n').every(path => path.startsWith('Kuma Player.app/')))
  run('tar', ['-xzf', archive])
  run('codesign', ['--verify', '--strict', 'Kuma Player.app'])
})
