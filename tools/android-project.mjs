// src-tauri/gen is disposable. Keep application-owned Kotlin and resources
// outside it so "tauri android init" can regenerate the Gradle project.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { androidRustFlags } from './android-rustflags.mjs'
import { mobileBuild } from '../mobile/build-number.mjs'
import { updateCounter } from './build-counter.mjs'
import { finishPackage, watchPackage } from './verify-package.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const cli = join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js')
const native = join(root, 'src-tauri', 'android')
const main = join(root, 'src-tauri', 'gen', 'android', 'app', 'src', 'main')
const manifest = join(main, 'AndroidManifest.xml')
if (!existsSync(manifest)) {
  const result = spawnSync(process.execPath, [cli, 'android', 'init', '--ci', '--skip-targets-install'], {
    cwd: root, stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
const pkg = 'org/kumaplayer/mobile'
if (!existsSync(join(main, 'java', pkg, 'MainActivity.kt'))) {
  throw new Error('Android 工程包名与 org.kumaplayer.mobile 不匹配，请检查 tauri.android.conf.json。')
}
// Android Studio may open an existing Gradle project before the Tauri CLI
// regenerates its properties for the new version.
const properties = join(main, '..', '..', 'tauri.properties')
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const { bundle } = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.android.conf.json'), 'utf8'))
// The display number restarts for each release. Android upgrades require a
// single increasing versionCode across releases, with the config as its floor.
const plan = process.argv[2] === 'build'
  ? mobileBuild(root, 'android', version, { override: process.env.KUMA_MOBILE_BUILD })
  : null
const codeFile = join(root, 'state', 'android-version-code')
const lastCode = existsSync(codeFile) ? Number(readFileSync(codeFile, 'utf8').trim() || NaN) : 0
const versionCode = Math.max(bundle.android.versionCode, lastCode + (plan ? 1 : 0))
if (!Number.isInteger(versionCode) || versionCode < 1 || versionCode > 2100000000) {
  throw new Error('Android versionCode 无效，请检查版本配置与上次打包记录。')
}
const current = existsSync(properties) ? readFileSync(properties, 'utf8') : ''
const metadata = current.split(/\r?\n/).filter(line => !/^tauri\.android\.version(Name|Code)=/.test(line))
const next = [
  ...metadata.filter(Boolean),
  `tauri.android.versionName=${version}`,
  `tauri.android.versionCode=${versionCode}`,
].join('\n')
if (current !== next) writeFileSync(properties, next)

const copy = (file, folder, name = file) => {
  mkdirSync(join(main, folder), { recursive: true })
  copyFileSync(join(native, file), join(main, folder, name))
}
for (const file of ['MainActivity', 'KumaApplication', 'KumaAudio', 'KumaAudioService', 'KumaMediaSession']) {
  copy(file + '.kt', 'java/' + pkg)
}
copy('kuma_network.xml', 'res/xml')
copy('kuma_audio.xml', 'res/drawable')
copy('kuma_requirements.xml', 'res/layout')
copy('../icons/icon.png', 'res/drawable-nodpi', 'kuma_icon.png')

const gradle = join(main, '..', '..', 'build.gradle.kts')
const build = readFileSync(gradle, 'utf8')
const exoplayer = 'implementation("androidx.media3:media3-exoplayer:1.11.1")'
const nextBuild = build.includes('androidx.media3:media3-exoplayer:')
  ? build.replace(/implementation\("androidx\.media3:media3-exoplayer:[^"]+"\)/, exoplayer)
  : build.replace(/^dependencies\s*\{/m, match => match + '\n    ' + exoplayer)
if (!nextBuild.includes(exoplayer)) throw new Error('无法配置 Android Media3 音频解码器。')
if (build !== nextBuild) writeFileSync(gradle, nextBuild)

// Preserve permissions and providers added by other Tauri plugins.
const xml = readFileSync(manifest, 'utf8')
let withPermissions = xml
for (const permission of ['ACCESS_LOCAL_NETWORK', 'ACCESS_NETWORK_STATE', 'FOREGROUND_SERVICE',
  'FOREGROUND_SERVICE_MEDIA_PLAYBACK', 'WAKE_LOCK', 'REQUEST_INSTALL_PACKAGES']) {
  const name = 'android.permission.' + permission
  if (!withPermissions.includes('android:name="' + name + '"')) {
    withPermissions = withPermissions.replace('<application', `<uses-permission android:name="${name}" />\n\n    <application`)
  }
}
if (!withPermissions.includes('android:name=".KumaAudioService"')) {
  withPermissions = withPermissions.replace('</application>', `    <service
            android:name=".KumaAudioService"
            android:exported="false"
            android:foregroundServiceType="mediaPlayback" />
    </application>`)
}
const updated = withPermissions.replace(/<application\s[^>]+>/, tag => {
  if (/android:name="(?!\.KumaApplication")/.test(tag)) {
    throw new Error('Android 工程已使用其他 Application，请先检查系统密钥库和文件选择器的接入。')
  }
  const attributes = {
    name: '.KumaApplication',
    icon: '@drawable/kuma_icon',
    allowBackup: 'false',
    networkSecurityConfig: '@xml/kuma_network',
  }
  for (const [key, value] of Object.entries(attributes)) {
    const attr = `android:${key}="${value}"`
    const existing = new RegExp(`android:${key}="[^"]*"`)
    tag = existing.test(tag) ? tag.replace(existing, attr) : tag.replace('<application', '<application\n        ' + attr)
  }
  return tag
})
if (!updated.includes('android:name=".KumaApplication"')) throw new Error('无法配置 Android Application。')
if (xml !== updated) writeFileSync(manifest, updated)

if (plan) {
  const config = JSON.stringify({ bundle: { android: { versionCode } } })
  const args = process.argv.slice(3)
  const verify = watchPackage(root, 'android', args, version, plan.number)
  const result = spawnSync(process.execPath, [
    cli, 'android', 'build', '--target', 'aarch64', '--config', config, ...args,
  ], {
    cwd: root, stdio: 'inherit', env: {
      ...process.env, KUMA_MOBILE_BUILD: String(plan.number),
      CARGO_ENCODED_RUSTFLAGS: androidRustFlags(root, process.env),
    },
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
  if (args.some(arg => ['--help', '-h', '--version', '-V'].includes(arg))) process.exit(0)
  finishPackage(root, verify, () => {
    plan.record()
    updateCounter(codeFile, current => {
      if (current === null) return versionCode
      if (!/^[1-9]\d*$/.test(current) || Number(current) > 2100000000) throw new Error('上次 Android versionCode 记录无效。')
      return Math.max(Number(current), versionCode)
    })
  })
}
