// Run after npm run build:tauri-ui. Use a dedicated, booted iPhone simulator.
// Only the temporary copy gets the test script. No debug commands are added to
// the production bridge, and the regular simulator library stays untouched.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('../../', import.meta.url)))
const sim = process.argv[2]?.toUpperCase()
const ctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8', timeout: 30_000 }).trim()
const devices = JSON.parse(ctl('list', 'devices', 'booted', '-j')).devices
assert(Object.values(devices).flat().some(d => d.udid === sim && d.name.startsWith('iPhone')),
  'Specify the UDID of a booted iPhone simulator')
const id = 'org.kumaplayer.sessiontest.x' + randomUUID()
const playerRounds = Number(process.env.KUMA_IOS_PLAYER_ROUNDS ?? 0)
assert(Number.isSafeInteger(playerRounds) && playerRounds >= 0 && playerRounds <= 1000)

// This function runs inside the built Tauri UI. It drives the ordinary app
// buttons and observes the same Rust state as the mini player.
async function exercise(server, report, playerRounds) {
  const signal = msg => fetch(server + report, { method: 'POST', body: msg })
  const ensure = (ok, msg) => { if (!ok) throw Error(msg) }
  async function until(label, read) {
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const got = await read()
      if (got) return got
      await new Promise(done => setTimeout(done, 100))
    }
    throw Error('Timed out waiting for ' + label)
  }
  try {
    const api = await until('iOS bridge', () => window.dlsitePlayer?.platform === 'ios' && window.dlsitePlayer)
    async function tap(label) {
      const el = await until(label, () => [...document.querySelectorAll('button')].find(b =>
        !b.closest('[inert]') && (b.getAttribute('aria-label') === label || b.textContent.trim() === label)))
      el.click()
    }
    const snapshot = () => api.nativeAudio.command({ op: 'snapshot' })
    async function press(selector) {
      const button = await until(selector, () => document.querySelector(selector))
      button.click()
    }
    const command = async action => api.nativeAudio.command({ ...action, revision: (await snapshot()).revision })
    const playing = (index, ms = 0) => until('native track ' + index, async () => {
      const s = await snapshot()
      ensure(s.phase !== 'web', 'Unexpected WebView handoff')
      return s.phase === 'playing' && s.index === index && s.positionMs >= ms &&
        document.querySelector('.mobile-mini[data-engine="system"]') && !document.querySelector('audio') && s
    })
    if (!sessionStorage.stage) {
      // Exercise the simulator's Keychain with a disposable local connection.
      // This does not enable the comic library or contact any external host.
      const token = Array.from(crypto.getRandomValues(new Uint8Array(20)), n => n.toString(16).padStart(2, '0')).join('')
      const saved = await api.invoke('voiceComic:setup', { firstSetup: true, serviceUrl: server, token })
      ensure(saved.connection?.configured, saved.error || 'Simulator could not save the test connection')
      await api.invoke('kikoeru:connect', { serverUrl: server })
      sessionStorage.stage = 'connected'
      return location.reload()
    }
    if (sessionStorage.stage === 'connected') {
      const connection = await api.invoke('voiceComic:getConnection', { firstSetup: true })
      ensure(connection.configured, 'Simulator connection not available after reload')
      if ([...document.querySelectorAll('.mobile-tabs button')].some(el => el.textContent.trim() === '在线库')) await tap('在线库')
      await tap('Kikoeru')
      for (const selector of ['.fs-work-card-button', '.work-detail-track-row']) {
        const row = await until(selector, () => document.querySelector(selector))
        row.click()
      }
      await until('bounded retry', async () => (await snapshot()).code === 'network')
      const events = await api.diagnostics.list()
      ensure(events.some(e => e.kind === 'upstream' && e.code === 503), 'Missing Ogg upstream 503')
      ensure(!events.some(e => e.code === 502), 'Ogg status was rewritten')
      await command({ op: 'volume', volume: 0.01 })
      await signal('online')
      window.dispatchEvent(new Event('online'))
      await playing(0)
      const wav = await playing(1)
      ensure(wav.durationMs === 240_000 && wav.queueLength === 3, 'Unexpected WAV duration or queue')
      const { saved } = await api.queueHistory.read(wav.workId, true)
      ensure(saved?.track === '0:audio:' + wav.relativePath && saved.repeatMode === 'off',
        'Automatic advancement did not persist the native cursor')
      sessionStorage.work = wav.workId
      sessionStorage.cursor = saved.track
      // Add a work with no prior playback history. Reconstruct it across
      // WebView replacement without displaying a fabricated recent play.
      await press('.work-detail-back')
      await until('back to catalog', () => !document.querySelector('.work-detail'))
      await press('.fs-work-card-button[data-work-id$=":16"]')
      await press('.mobile-track-more')
      await press('[data-enqueue="end"]')
      await until('append', async () => (await snapshot()).queueLength === 4)
      const recent = await api.invoke('library:listWorks', { recentOnly: true })
      ensure(!recent.some(row => row.id.endsWith(':16')), 'Enqueue added an unplayed work to history')
      ensure((await snapshot()).id === wav.id, 'Append restarted the decoder')
      await command({ op: 'seek', positionMs: 175_000 })
      const before = await playing(1, 177_000)
      sessionStorage.stage = JSON.stringify([before.id, before.positionMs])
      return location.reload()
    }
    const [id, ms] = JSON.parse(sessionStorage.stage)
    const resumed = await playing(1, ms)
    ensure(resumed.id === id, 'A UI reload restarted the decoder')
    ensure(resumed.queueLength === 4, 'Lost queued work on reload')
    ensure(resumed.temporary, 'A mixed queue became persistent on reload')
    await tap('打开正在播放详情')
    await press('.mobile-queue li[data-index="3"] .mobile-queue-handle')
    await press('.mobile-queue-remove')
    await until('remove', async () => (await snapshot()).queueLength === 3)
    const resources = await api.diagnostics.resources()
    ensure(resources.fullQueues === 1 && resources.queueEdits === 2, 'Expected two incremental edits')
    ensure((await snapshot()).id === id, 'Remove restarted the decoder')
    await tap('收起播放队列')
    const scrub = await until('active timeline', () => document.querySelector('.mobile-scrub input[max="240"]'))
    for (const [index, duration] of [[2, 60], [1, 240]]) {
      await command({ op: 'select', index })
      await playing(index)
      const slider = await until('timeline duration', () =>
        document.querySelector('.mobile-scrub input[max="' + duration + '"]'))
      ensure(slider === scrub, 'A normal track change rebuilt the native range input')
    }
    const beforeSkips = (await snapshot()).id
    ensure(beforeSkips === id + 2, 'Unexpected decoder change while the player was expanded')
    await press('.mobile-player-head > button')
    await until('mini player', () => !document.querySelector('.mobile-player'))
    for (let i = 0; i < 12; i++) await command({ op: 'select', index: i % 2 ? 1 : 2 })
    ensure((await playing(1)).id === beforeSkips + 12, 'Lost skip or reopened a stale decoder')
    await command({ op: 'seek', positionMs: 235_000 })
    await playing(1, 235_500)
    let hidden = false
    document.addEventListener('visibilitychange', () => { hidden ||= document.hidden })
    await signal('background')
    await until('simulator return', () => hidden && !document.hidden)
    await playing(2, 1500)
    await command({ op: 'pause' })
    const paused = await until('pause', async () => {
      const state = await snapshot()
      return state.phase === 'paused' && state
    })
    // Reopening a paused player should not change the queue, restart the
    // decoder or leave the gallery and its backing canvases in the page.
    for (let i = 1; i <= playerRounds; i++) {
      await tap('打开正在播放详情')
      await until('cover', () => document.querySelector('.mobile-slide[data-current=true] img[data-ready]'))
      await new Promise(done => setTimeout(done, 380))
      await press('.mobile-player-head > button')
      await until('closed', () => !document.querySelector('.mobile-player, .mobile-halo, .mobile-reel'))
      const state = await snapshot()
      ensure(state.phase === 'paused' && state.id === paused.id && state.queueLength === paused.queueLength,
        'Opening the player replaced the paused session')
      if (i % 10 === 0) await signal('cycle ' + i)
    }
    for (const label of ['设置', '播放诊断']) await tap(label)
    await until('diagnostic pane', () =>
      document.querySelector('.playback-engine-info')?.textContent.includes('AVPlayer') &&
      document.querySelector('.playback-log-list')?.textContent.includes('HTTP 503'))
    await signal('diagnostics')
    await command({ op: 'stop' })
    await until('released queue', async () => (await snapshot()).queueLength === 0)
    const stopped = await api.diagnostics.resources()
    const remembered = await api.queueHistory.read(sessionStorage.work, false)
    ensure(remembered.saved?.track === sessionStorage.cursor && !remembered.saved.manual &&
      !remembered.saved.shuffled, 'Temporary playback overwrote the work queue')
    ensure(stopped.nativeRoutes === 0 && stopped.prefetchActive === 0, 'Stop left an active media route')
    await until('buffers released', async () => {
      const stats = await api.diagnostics.resources()
      return stats.activeTransfers === 0 && stats.activeDownloads === 0 && stats.activeDownloadBufferBytes === 0
    })
    ensure(stopped.backgroundTicks > 0, 'No hidden clock samples recorded')
    const log = await api.diagnostics.list()
    ensure(log.some(e => e.kind === 'recovered'), 'Missing recovery event')
    ensure(!log.some(e => e.code === 404), 'Retired handles were logged as failures')
    await signal('passed')
  } catch (error) {
    await signal('failed: ' + error.message)
  }
}

function silence(seconds) {
  const bytes = seconds * 48_000 * 4
  const data = Buffer.alloc(bytes + 44)
  data.write('RIFF')
  data.writeUInt32LE(bytes + 36, 4)
  data.write('WAVEfmt ', 8)
  data.writeUInt32LE(16, 16)
  data.writeUInt16LE(1, 20)
  data.writeUInt16LE(2, 22)
  data.writeUInt32LE(48_000, 24)
  data.writeUInt32LE(48_000 * 4, 28)
  data.writeUInt16LE(4, 32)
  data.writeUInt16LE(16, 34)
  data.write('data', 36)
  data.writeUInt32LE(bytes, 40)
  return data
}
const files = [readFileSync('crates/kuma-core/src/media/vorbis/tone.ogg'), silence(240), silence(60), silence(16)]
const work = { id: 15, title: '海边的黄昏', circle: { name: '聆听工作室' } }
const extra = { ...work, id: 16, title: '云朵来信' }
const tracks = files.map((_, i) => ({
  type: 'audio', title: ['01 晚风.ogg', '02 潮声.wav', '03 浅滩.wav', '04 云朵.wav'][i], hash: 'track' + i,
  mediaStreamUrl: '/api/media/' + i + (i ? '.wav' : '.ogg'),
}))
const cover = readFileSync('src/renderer/assets/kuma-dusk.jpg')
const routes = {
  '/api/version': '1.0',
  '/api/library/summary': { libraryKind: 'voice-comic', workCount: 0 },
  '/api/works': { works: [work, extra], pagination: { currentPage: 1, totalCount: 2, pageSize: 40 } },
  '/api/work/15': work,
  '/api/tracks/15': tracks.slice(0, 3),
  '/api/work/16': extra,
  '/api/tracks/16': tracks.slice(3),
}
const events = []
const report = '/test/' + randomUUID()
const capture = Promise.withResolvers()
let online = false
let failedReads = 0
let crossed = false
const fixture = createServer(async (req, res) => {
  const path = req.url.split('?')[0]
  if (req.method === 'POST' && path === report) {
    let text = ''
    for await (const buf of req) {
      if (text.length + buf.length > 1024) return res.writeHead(413).end()
      text += buf
    }
    if (text === 'online') online = true
    events.push(text)
    if (text === 'diagnostics') await capture.promise
    return res.writeHead(200, { 'Access-Control-Allow-Origin': '*' }).end()
  }
  if (path === '/api/health') return res.end('OK')
  if (path.startsWith('/api/cover/')) return res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(cover)
  const index = tracks.findIndex(t => t.mediaStreamUrl === path)
  if (index < 0) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(routes[path] ?? []))
  if (index === 0 && !online) {
    failedReads++
    return res.writeHead(503).end()
  }
  const data = files[index]
  const span = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range)
  const start = Number(span?.[1] ?? 0)
  const end = Math.min(Number(span?.[2] || data.length - 1), data.length - 1)
  if (start > end) return res.writeHead(416).end()
  if (index === 1 && start >= 32 * 1024 ** 2) crossed = true
  if (span) res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + data.length)
  res.writeHead(span ? 206 : 200, {
    'Content-Type': index ? 'audio/wav' : 'audio/ogg', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
  }).end(data.subarray(start, end + 1))
})

const dir = mkdtempSync(join(tmpdir(), 'kuma-ios-session-'))
let installed = false
try {
  fixture.listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  const url = 'http://127.0.0.1:' + fixture.address().port
  const ui = join(dir, 'ui')
  // A symlinked staging directory must still produce a private test copy.
  cpSync(realpathSync('dist-tauri'), ui, { recursive: true })
  const html = readFileSync(join(ui, 'index.html'), 'utf8')
  assert(html.includes('</head>'), 'Run npm run build:tauri-ui')
  writeFileSync(join(ui, 'index.html'), html.replace('</head>', '<script defer src="./exercise.js"></script></head>'))
  writeFileSync(join(ui, 'exercise.js'), '(' + exercise + ')(' + JSON.stringify(url) + ',' + JSON.stringify(report) + ',' + playerRounds + ')')
  const target = resolve('target/ios-session')
  mkdirSync(target, { recursive: true })
  symlinkSync(target, join(dir, 'target'))
  cpSync('src-tauri/ios', join(dir, 'src-tauri/ios'), { recursive: true })
  execFileSync('cargo', ['build', '--locked', '--offline', '--target-dir', target,
    '-p', 'kuma-tauri', '--lib', '--target', 'aarch64-apple-ios-sim'], {
    stdio: 'inherit',
    env: { ...process.env, IPHONEOS_DEPLOYMENT_TARGET: '16.0', CARGO_PROFILE_DEV_DEBUG: '0',
      TAURI_CONFIG: JSON.stringify({ identifier: id, build: { frontendDist: ui } }) },
  })
  execFileSync('xcodebuild', ['-quiet', '-project', join(dir, 'src-tauri/ios/KumaPlayer.xcodeproj'),
    '-scheme', 'KumaPlayer', '-configuration', 'Debug', '-derivedDataPath', join(dir, 'xcode'),
    '-destination', 'platform=iOS Simulator,id=' + sim, 'PRODUCT_BUNDLE_IDENTIFIER=' + id,
    'ARCHS=arm64', 'CODE_SIGN_STYLE=Manual', 'DEVELOPMENT_TEAM=', 'CODE_SIGN_IDENTITY=-',
    'CODE_SIGNING_ALLOWED=YES', 'CODE_SIGNING_REQUIRED=YES', 'build'], { stdio: 'inherit' })
  const app = join(dir, 'xcode/Build/Products/Debug-iphonesimulator/KumaPlayer.app')
  execFileSync('codesign', ['--verify', app])
  assert.equal(execFileSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', join(app, 'Info.plist')],
    { encoding: 'utf8' }).trim(), id)
  ctl('install', sim, app)
  installed = true
  const pid = ctl('launch', sim, id)
  async function expect(stage) {
    const deadline = Date.now() + 60_000
    while (!events.length && Date.now() < deadline) await wait(100)
    assert.equal(events.shift(), stage)
  }
  await expect('online')
  console.log('PASS iOS simulator connection saved and restored after WebView reload')
  assert(failedReads >= 2 && failedReads <= 4, 'Unexpected number of requests during outage')
  await expect('background')
  assert(crossed, 'No upstream read beyond 32 MiB')
  ctl('launch', sim, 'com.apple.Preferences')
  await wait(9_000)
  assert.equal(ctl('launch', sim, id), pid, 'Player process changed in background')
  for (let n = 10; n <= playerRounds; n += 10) await expect('cycle ' + n)
  await expect('diagnostics')
  if (process.env.KUMA_IOS_SCREENSHOT) {
    await wait(500)
    const path = join(dir, 'diagnostics.png')
    ctl('io', sim, 'screenshot', path)
    writeFileSync(process.env.KUMA_IOS_SCREENSHOT, readFileSync(path), { flag: 'wx' })
  }
  capture.resolve()
  await expect('passed')
  if (playerRounds) console.log('PASS iOS system player open and close cycles', playerRounds)
  console.log('PASS iOS Tauri: Ogg 503 recovery, durable cursor, temporary queue isolation, cross-work append, WAV seek, UI reload, remove, slider reuse, 12 skips, background advance and stop')
} finally {
  capture.resolve()
  fixture.close()
  fixture.closeAllConnections()
  try {
    if (installed) ctl('uninstall', sim, id)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
