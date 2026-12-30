import { lstatSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const keep = 5
const release = fileURLToPath(new URL('../release', import.meta.url))
const mobile = join(release, 'mobile')
const packageName = /^(?:KumaPlayer-unsigned\.ipa|KumaPlayer-\d[\w.-]*\.(?:ipa|apk|aab)|app-(?:debug|release)\.(?:apk|aab))$/

// Only clean direct outputs. Never follow a redirected release directory.
for (const dir of [release, mobile]) {
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!stat) process.exit(0)
  if (!stat.isDirectory()) throw new Error(`不是本地构建目录：${dir}`)
}

const builds = readdirSync(mobile, { withFileTypes: true })
  .filter(entry => entry.isFile() && packageName.test(entry.name))
  .map(({ name }) => ({ name, time: lstatSync(join(mobile, name)).mtimeMs }))
  .sort((a, b) => b.time - a.time || b.name.localeCompare(a.name, 'en', { numeric: true }))

const dryRun = process.argv.includes('--dry-run')
for (const { name } of builds.slice(keep)) {
  if (!dryRun) unlinkSync(join(mobile, name))
  console.log(`${dryRun ? '待删除' : '已删除'} ${name}`)
}
