import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { mobileBuild } from '../mobile/build-number.mjs'

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'kuma-mobile-build-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const out = join(root, 'release', 'mobile')
  mkdirSync(join(out, 'superseded'), { recursive: true })
  return { root, out }
}

for (const platform of ['ios', 'android']) {
  test(`${platform} 只在成功打包后推进当前版本，换版本从 1 开始`, t => {
    const { root } = project(t)
    const plan = (v, options) => mobileBuild(root, platform, v, options)
    for (const n of [1, 2, 3, 4]) {
      const build = plan('1.0.0')
      assert.equal(build.number, n)
      build.record()
    }
    assert.equal(plan('1.1.0').number, 1)
    const first = plan('1.1.0')
    assert.equal(first.number, 1)
    first.record()
    const preview = plan('1.1.0', { preview: true })
    assert.equal(preview.number, 1)
    preview.record()
    assert.equal(plan('1.1.0').number, 2)
    assert.equal(plan('1.0.0').number, 5)
  })
}

test('0.2.5 的 12 号包和已撤回的 13 号包不会抬高 0.2.6 的起点', t => {
  const { root, out } = project(t)
  const file = (version, n) => `KumaPlayer-${version}-${n}-Tauri-unsigned.ipa`
  writeFileSync(join(out, file('0.2.5', 12)), '')
  writeFileSync(join(out, 'superseded', file('0.2.6', 13)), '')
  writeFileSync(join(out, 'KumaPlayer-0.2.6-7-Tauri-Android-preview.apk'), '')
  assert.equal(mobileBuild(root, 'ios', '0.2.5').number, 13)
  assert.equal(mobileBuild(root, 'ios', '0.2.6').number, 1)
  assert.equal(mobileBuild(root, 'android', '0.2.6').number, 8)
  writeFileSync(join(out, file('0.2.6', 1)), '')
  assert.equal(mobileBuild(root, 'ios', '0.2.6', { preview: true }).number, 1)
  assert.equal(mobileBuild(root, 'ios', '0.2.6').number, 2)
})

test('指定编号不能倒退后续编号或污染其他版本', t => {
  const { root } = project(t)
  const plan = override => mobileBuild(root, 'ios', '0.2.6', { override })
  for (const value of ['', '0', '7x', '-1', '1.5', '4294967296']) {
    assert.throws(() => plan(value), /Build/)
  }
  plan('5').record()
  plan('2').record()
  assert.equal(plan().number, 6)
  assert.equal(mobileBuild(root, 'ios', '0.2.7').number, 1)
})

test('较早的导出后完成也不回退记录，遗留的临时文件不再阻塞写入', t => {
  const { root } = project(t)
  const file = join(root, 'state', 'mobile-build-ios-0.2.6')
  const first = mobileBuild(root, 'ios', '0.2.6')
  mkdirSync(join(root, 'state'))
  writeFileSync(file + '.tmp', '旧版本临时文件')
  writeFileSync(file + '.pending', '')
  mobileBuild(root, 'ios', '0.2.6', { override: 9 }).record()
  first.record()
  assert.equal(mobileBuild(root, 'ios', '0.2.6').number, 10)
  assert.equal(existsSync(file + '.pending'), false)
  assert.equal(readFileSync(file + '.tmp', 'utf8'), '旧版本临时文件')
})
