import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { updateCounter } from '../tools/build-counter.mjs'

function checked(value) {
  if (!/^[1-9]\d*$/.test(value) || Number(value) > 0xffffffff) {
    throw new Error(`无效的移动端 Build 号 ${value}`)
  }
  return Number(value)
}

// Each version has its own counter. Keep the last successful build even if
// older packages are pruned, and seed existing versions from their artifacts.
export function mobileBuild(root, platform, version, { preview = false, override } = {}) {
  if (!['ios', 'android'].includes(platform)) throw new Error('未知移动平台')
  if (!version || typeof version !== 'string') throw new Error('缺少应用版本')
  const file = join(root, 'state', `mobile-build-${platform}-${encodeURIComponent(version)}`)
  const out = join(root, 'release', 'mobile')
  const prefix = `KumaPlayer-${version}-`
  const suffix = platform === 'ios' ? /^(\d+)-Tauri-unsigned\.ipa$/ : /^(\d+)-Tauri-Android[^/]*\.(?:apk|aab)$/
  let last = existsSync(file) ? checked(readFileSync(file, 'utf8').trim()) : 0
  for (const item of existsSync(out) ? readdirSync(out, { withFileTypes: true }) : []) {
    if (!item.isFile() || !item.name.startsWith(prefix)) continue
    const match = suffix.exec(item.name.slice(prefix.length))
    if (match) last = Math.max(last, checked(match[1]))
  }
  const number = checked(override ?? (preview ? Math.max(last, 1) : last + 1))
  return { number, record() {
    if (preview || number < last) return
    updateCounter(file, current => current === null ? number : Math.max(checked(current), number))
  } }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const mode = process.argv[2]
  if (!['sim', 'unsigned', 'record'].includes(mode)) throw new Error('未知 iOS 构建步骤')
  const plan = mobileBuild(root, 'ios', version, { preview: mode === 'sim', override: process.env.KUMA_MOBILE_BUILD })
  if (mode === 'record') {
    if (!process.env.KUMA_MOBILE_BUILD) throw new Error('缺少已打包的 Build 号')
    plan.record()
  } else console.log(plan.number)
}
