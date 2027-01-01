// KUMA_IOS_TEAM=<team> node tests/mobile/ios-device/run.mjs
// Set KUMA_IOS_PROVISION=1 only when Xcode should update signing profiles.
// Select the LAN source in Kuma first. This checks the catalog UI, not the network route.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const team = process.env.KUMA_IOS_TEAM
if (!/^[A-Z0-9]{10}$/.test(team ?? '')) throw Error('请先设置 KUMA_IOS_TEAM 为 Xcode 开发团队 ID。')
const here = fileURLToPath(new URL('.', import.meta.url))
const work = mkdtempSync('/private/tmp/kuma-device-')
const json = join(work, 'device.json')
function deviceInfo(...args) {
  try {
    execFileSync('xcrun', ['devicectl', ...args, '--timeout', '20', '--json-output', json],
      { stdio: ['ignore', 'ignore', 'inherit'] })
    return JSON.parse(readFileSync(json, 'utf8')).result
  } finally {
    rmSync(json, { force: true })
  }
}

try {
  const phones = deviceInfo('list', 'devices').devices.filter(d =>
    d.hardwareProperties.deviceType === 'iPhone' &&
    d.connectionProperties.transportType === 'wired' &&
    d.connectionProperties.pairingState === 'paired' &&
    (!process.env.KUMA_IOS_UDID || d.hardwareProperties.udid === process.env.KUMA_IOS_UDID))
  if (phones.length !== 1) throw Error('请通过 USB 连接一台已配对的 iPhone，多台时指定 KUMA_IOS_UDID。')
  const phone = phones[0]
  if (phone.deviceProperties.developerModeStatus !== 'enabled') throw Error('请先在 iPhone 上开启开发者模式。')
  const id = phone.hardwareProperties.udid
  const apps = deviceInfo('device', 'info', 'apps', '--device', id,
    '--filter', 'bundleIdentifier BEGINSWITH "org.kumaplayer.mobile"').apps.filter(a =>
      a.name === 'Kuma Player' && /^org\.kumaplayer\.mobile(?:\.[A-Za-z0-9-]+)*$/.test(a.bundleIdentifier))
  if (apps.length !== 1) throw Error('无法唯一确定手机上的 Kuma Player，已停止。')
  console.log('目标版本', apps[0].version, 'Build', apps[0].bundleVersion)
  // Keep Xcode user state, test logs and screenshots out of the working tree.
  const project = 'KumaDevice.xcodeproj'
  for (const file of [project, 'KumaDevice.swift']) {
    cpSync(join(here, file), join(work, file), { recursive: true })
  }
  execFileSync('xcodebuild', [
    '-project', project, '-scheme', 'KumaDevice',
    '-destination', 'platform=iOS,id=' + id,
    '-derivedDataPath', join(work, 'DerivedData'),
    '-parallel-testing-enabled', 'NO', '-quiet',
    ...(process.env.KUMA_IOS_PROVISION === '1' ? ['-allowProvisioningUpdates'] : []),
    'DEVELOPMENT_TEAM=' + team, 'KUMA_INSTALLED_ID=' + apps[0].bundleIdentifier, 'test'
  ], { cwd: work, stdio: 'inherit' })
} finally {
  rmSync(work, { recursive: true, force: true })
}
