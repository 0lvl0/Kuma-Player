// Run with Node 22+, adb and aapt2 on PATH, using a fresh Android 15 AVD.
// node src-tauri/android/tests/playback.mjs emulator-5554 path/to/app-universal-debug.apk
// Append --idle to also exercise Android's background service reclamation.
// Append --demoted to resume from a media key after the foreground grant expires.
// On a fresh Android 17 AOSP AVD, --lan also checks local network revocation.
// Append --stall to pause the first successful audio block after 8 KiB.
// Exercise the packaged UI, Rust transport, gateway, decoder and MediaSession.
// This script never installs over a previous copy or targets a physical device.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'

const [, , serial, apk] = process.argv
const pkg = 'org.kumaplayer.mobile'
assert(/^emulator-\d+$/.test(serial) && apk, 'Specify a disposable emulator serial and debug APK')
const adb = (...args) => execFileSync('adb', ['-s', serial, ...args], { encoding: 'utf8', timeout: 30_000 }).trim()
const shell = (...args) => adb('shell', ...args)
assert.equal(shell('getprop', 'ro.kernel.qemu'), '1')
assert(!shell('pm', 'list', 'packages', pkg).split(/\s+/).includes('package:' + pkg), 'Use a fresh emulator')
const details = execFileSync('aapt2', ['dump', 'badging', apk], { encoding: 'utf8' })
assert(details.includes("package: name='" + pkg + "'") && details.includes('application-debuggable'))

// The first silent track spans the 32 MiB boundary of the WebView media route.
function wav(seconds) {
  const size = 48_000 * 4 * seconds
  const data = Buffer.alloc(size + 44)
  data.write('RIFF')
  data.writeUInt32LE(size + 36, 4)
  data.write('WAVEfmt ', 8)
  data.writeUInt32LE(16, 16)
  data.writeUInt16LE(1, 20)
  data.writeUInt16LE(2, 22)
  data.writeUInt32LE(48_000, 24)
  data.writeUInt32LE(48_000 * 4, 28)
  data.writeUInt16LE(4, 32)
  data.writeUInt16LE(16, 34)
  data.write('data', 36)
  data.writeUInt32LE(size, 40)
  return data
}
const files = [wav(240), wav(30)]
const cover = readFileSync(new URL('../../../src/renderer/assets/kuma-cloud-library.webp', import.meta.url))
const work = { id: 1, title: 'Audio test', circle: { name: 'Kuma' } }
const tracks = files.map((_, i) => ({
  type: 'audio', title: 'Track' + (i + 1) + '.wav', hash: 'test' + i,
  duration: i ? 30 : 240, mediaStreamUrl: '/api/media/' + i + '.wav',
}))
const routes = {
  '/api/version': '1.0',
  '/api/works': { works: [work], pagination: { currentPage: 1, totalCount: 1, pageSize: 40 } },
  '/api/work/1': work,
  '/api/tracks/1': tracks,
}
const ranges = []
let resumeBlock
const source = createServer((req, res) => {
  const path = req.url.split('?')[0]
  if (path === '/api/health') return res.end('OK')
  if (path.startsWith('/api/cover/')) {
    // Exercise the gateway's unknown-length path for notification artwork.
    res.writeHead(200, { 'Content-Type': 'image/webp' })
    res.write(cover.subarray(0, 1024))
    return res.end(cover.subarray(1024))
  }
  const index = tracks.findIndex(track => track.mediaStreamUrl === path)
  if (index < 0) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(routes[path] ?? []))
  const data = files[index]
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range)
  const start = Number(range?.[1] ?? 0)
  const end = Math.min(Number(range?.[2] || data.length - 1), data.length - 1)
  ranges.push({ index, start, end })
  if (ranges.length === 1) return res.writeHead(503).end()
  if (end < start) return res.writeHead(416).end()
  if (range) res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + data.length)
  res.writeHead(range ? 206 : 200, {
    'Content-Type': 'audio/wav', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
  })
  const body = data.subarray(start, end + 1)
  if (ranges.length === 2 && process.argv.includes('--stall')) {
    res.write(body.subarray(0, 8192))
    resumeBlock = () => res.end(body.subarray(8192))
  } else res.end(body)
})

async function until(label, probe, timeout = 15_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await probe()
    if (value) return value
    await wait(150)
  }
  throw new Error('Timed out waiting for ' + label)
}

let socket
let forward
let reverse
let installed = false
let sleeping = false

async function openBridge() {
  shell('am', 'start', '-W', '-n', pkg + '/.MainActivity')
  const pid = shell('pidof', pkg)
  assert(/^\d+$/.test(pid))
  const local = adb('forward', 'tcp:0', 'localabstract:webview_devtools_remote_' + pid)
  forward = 'tcp:' + local
  const web = await until('local WebView', async () => {
    const pages = await fetch('http://127.0.0.1:' + local + '/json/list', { signal: AbortSignal.timeout(1000) })
      .then(response => response.json()).catch(() => [])
    return pages.find(page => page.type === 'page' && URL.canParse(page.url)
      && new URL(page.url).hostname === 'tauri.localhost')
  })
  const channel = new URL(web.webSocketDebuggerUrl)
  socket = new WebSocket('ws://127.0.0.1:' + local + channel.pathname)
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) })
  let id = 0
  async function evaluate(expression) {
    const reply = once(socket, 'message', { signal: AbortSignal.timeout(10_000) })
    socket.send(JSON.stringify({ id: ++id, method: 'Runtime.evaluate',
      params: { expression, returnByValue: true, awaitPromise: true, userGesture: true } }))
    const { result, error } = JSON.parse((await reply)[0].data)
    assert(!error && !result.exceptionDetails, 'WebView evaluation failed')
    return result.result.value
  }
  await until('mobile bridge', () => evaluate("window.dlsitePlayer?.platform === 'android'"))
  return { pid, evaluate }
}

async function exercisePermission(bridge, port) {
  assert.equal(shell('getprop', 'ro.build.version.sdk'), '37')
  const prompt = () => shell('dumpsys', 'window', 'windows').includes('GrantPermissionsActivity')
  const address = JSON.stringify('http://10.0.2.2:' + port) // Emulator alias for the host's loopback.
  async function setup(button, count = 1) {
    await bridge.evaluate("window.results=null; Promise.all(Array.from({length:" + count +
      "},()=>window.dlsitePlayer.invoke('kikoeru:connect',{serverUrl:" + address +
      "}).then(v=>({id:v.root.id})).catch(e=>({err:String(e)})))).then(v=>window.results=v);true")
    await until('local network permission prompt', prompt)
    const tree = adb('exec-out', 'uiautomator', 'dump', '/dev/tty')
    const node = tree.split('<node').find(item => item.includes('permission_' + button + '_button'))
    const box = node?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
    assert(box, 'missing system permission button: ' + button)
    const middle = (a, b) => String(Math.floor((Number(a) + Number(b)) / 2))
    shell('input', 'tap', middle(box[1], box[3]), middle(box[2], box[4]))
    await until('permission sheet closed', () => !prompt())
    return until('permission reply', () => bridge.evaluate('window.results'))
  }
  assert(!prompt())
  const denied = await setup('deny', 2)
  assert.equal(denied.length, 2)
  assert(denied.every(result => /局域网/.test(result.err)))
  const [accepted] = await setup('allow')
  assert(accepted.id > 0)
  socket.close()
  adb('forward', '--remove', forward)
  forward = null
  shell('pm', 'revoke', pkg, 'android.permission.ACCESS_LOCAL_NETWORK')
  await until('process restart after revocation', () => shell('pidof', pkg + ' || true') !== bridge.pid)
  bridge = await openBridge()
  assert(!prompt())
  const status = await bridge.evaluate("window.dlsitePlayer.invoke('kikoeru:listWorks',{rootId:" +
    accepted.id + "}).then(()=> 'unexpected').catch(e=>String(e))")
  assert.match(status, /局域网/)
  assert(!prompt(), 'saved sources must not prompt on boot')
  assert.equal((await setup('allow'))[0].id, accepted.id)
  console.log('PASS Android LAN concurrent denial, grant, saved root revocation and explicit recovery')
  return bridge
}

try {
  source.listen(0, '127.0.0.1')
  await once(source, 'listening')
  const port = source.address().port
  adb('reverse', '--no-rebind', 'tcp:' + port, 'tcp:' + port)
  reverse = 'tcp:' + port
  assert.match(adb('install', apk), /Success/)
  installed = true
  shell('input', 'keyevent', 'KEYCODE_WAKEUP')
  shell('wm', 'dismiss-keyguard')
  let bridge = await openBridge()
  if (process.argv.includes('--lan')) bridge = await exercisePermission(bridge, port)
  else {
    const server = JSON.stringify('http://127.0.0.1:' + port)
    assert(await bridge.evaluate("window.dlsitePlayer.invoke('kikoeru:connect',{serverUrl:" + server + '}).then(r => !!r.root)'))
  }
  const { pid, evaluate } = bridge
  const read = () => evaluate("window.dlsitePlayer.nativeAudio.command({op:'snapshot'})")
  const resources = async () => {
    const stats = await evaluate('window.dlsitePlayer.diagnostics.resources()')
    assert(stats.activeTransfers <= stats.transferLimit)
    assert(stats.activeDownloadBufferBytes <= stats.activeDownloadBufferByteLimit)
    return stats
  }
  const command = async action => {
    const { revision } = await read()
    return evaluate('window.dlsitePlayer.nativeAudio.command(' + JSON.stringify({ ...action, revision }) + ')')
  }
  const dispatch = key => shell('cmd', 'media_session', 'dispatch', key)
  const session = () => shell('dumpsys', 'media_session').split('Kuma Player ' + pkg + '/')[1] ?? ''
  // Android 15 reports the number of keys: title, artist, album, duration,
  // plus ALBUM_ART only when the notification bitmap has been published.
  const artwork = (track, visible) => session().includes(
    'metadata: size=' + (visible ? 5 : 4) + ', description=Track' + track + ',')
  const foreground = () => shell('dumpsys', 'activity', 'services', pkg).includes('isForeground=true')
  const wakeLock = () => /PARTIAL_WAKE_LOCK.*ExoPlayer/.test(shell('dumpsys', 'power'))
  await evaluate('setTimeout(() => location.reload(), 10)')
  await wait(350)
  await until('library tab', () => evaluate(`(() => {
    const button = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Kikoeru')
    button?.click()
    return !!button
  })()`))
  for (const selector of ['.fs-work-card-button', '.work-detail-track-row']) {
    await until(selector, () => evaluate(`(() => {
      const button = document.querySelector('${selector}')
      button?.click()
      return !!button
    })()`))
  }
  if (process.argv.includes('--stall')) {
    await until('partial audio response', () => resumeBlock)
    const held = await until('Rust audio block allocation', async () => {
      const stats = await resources()
      return stats.activeDownloadBufferBytes > 0 && stats
    })
    assert(held.activeDownloadBufferBytes <= 64 * 1024, 'a small response must not reserve a complete block')
    console.log('PASS stalled 8 KiB audio block, reserved bytes:', held.activeDownloadBufferBytes)
    resumeBlock()
  }
  const playing = await until('first track', async () => {
    const s = await read()
    return s.phase === 'playing' && s
  })
  assert.equal(playing.durationMs, 240_000)
  assert.equal(playing.queueLength, 2)
  assert.deepEqual(ranges[0], ranges[1], '503 should retry the same range')
  assert.equal(await evaluate("document.querySelectorAll('audio[src]').length"), 0)
  assert(foreground())
  await until('chunked notification artwork', () => artwork(1, true))
  assert.equal((await resources()).nativeRoutes, 2, 'one audio route and one cover route')
  dispatch('play-pause')
  dispatch('play-pause')
  await until('both toggle events', async () => {
    const s = await read()
    return s.phase === 'playing' && s.serial === playing.serial + 2
  })
  await command({ op: 'seek', positionMs: 173_000 })
  await until('audio beyond 32 MiB', async () => (await read()).positionMs > 176_000)
  assert(ranges.some(r => r.index === 0 && r.start >= 32 * 1024 ** 2))
  await command({ op: 'seek', positionMs: 235_000 })
  await until('last 5 seconds', async () => (await read()).positionMs >= 235_000)
  shell('input', 'keyevent', 'KEYCODE_SLEEP')
  sleeping = true
  await until('screen off', () => /mWakefulness=(Asleep|Dozing)/.test(shell('dumpsys', 'power')))
  // Android rejects a repeated trim level in the same process. Escalate
  // from RUNNING_LOW here to RUNNING_CRITICAL after the track change.
  shell('cmd', 'activity', 'send-trim-memory', pkg, 'RUNNING_LOW')
  await until('screen-off advance', () => {
    const current = session()
    return current.includes('description=Track2') && current.includes('state=PLAYING')
  })
  assert.equal(shell('pidof', pkg), pid)
  assert(foreground())
  assert(wakeLock())
  dispatch('pause')
  await until('media pause', () => session().includes('state=PAUSED') && !wakeLock())
  shell('input', 'keyevent', 'KEYCODE_WAKEUP')
  shell('wm', 'dismiss-keyguard')
  sleeping = false
  await until('second track paused', async () => {
    const s = await read()
    return s.phase === 'paused' && s.index === 1 && s.durationMs === 30_000
  })
  await until('new artwork after memory pressure', () => artwork(2, true))
  assert.equal((await resources()).nativeRoutes, 2, 'previous track routes must be gone')
  shell('cmd', 'activity', 'send-trim-memory', pkg, 'RUNNING_CRITICAL')
  await until('paused artwork released', () => artwork(2, false))
  console.log('PASS Android chunked notification artwork, reload and release under memory pressure')
  if (process.argv.includes('--demoted')) {
    const paused = await read()
    shell('input', 'keyevent', 'KEYCODE_HOME')
    await wait(61_000)
    await until('service demoted with a live session', () => !foreground() && session().includes('state=PAUSED'))
    dispatch('play')
    await until('background media key handled', () => session().includes('state=PLAYING') || !session())
    assert.equal(shell('pidof', pkg), pid, 'foreground denial must not crash the app')
    shell('am', 'start', '-W', '-n', pkg + '/.MainActivity')
    const resumed = await read()
    if (resumed.phase === 'playing') {
      assert.equal(resumed.id, paused.id)
      assert(foreground())
      dispatch('pause')
      await until('pause after demotion', () => session().includes('state=PAUSED') && !wakeLock())
      console.log('PASS Android media key re-promoted a demoted service')
    } else {
      assert.equal(resumed.phase, 'error')
      assert(!foreground() && !wakeLock())
      await command({ op: 'play' })
      await until('foreground restart after denial', () => foreground() && session().includes('state=PLAYING'))
      dispatch('pause')
      await until('pause after restart', () => session().includes('state=PAUSED') && !wakeLock())
      console.log('PASS Android foreground denial and manual restart')
    }
  }
  if (process.argv.includes('--idle')) {
    const paused = await read()
    shell('input', 'keyevent', 'KEYCODE_HOME')
    await wait(61_000)
    await until('paused service demotion', () => !foreground())
    shell('cmd', 'activity', 'make-uid-idle', pkg)
    await until('Android service reclamation', () => !session())
    shell('am', 'start', '-W', '-n', pkg + '/.MainActivity')
    const idle = await read()
    assert.equal(idle.phase, 'paused')
    assert.equal(idle.id, paused.id)
    assert(Math.abs(idle.positionMs - paused.positionMs) < 1000)
    await command({ op: 'seek', positionMs: 10_000 })
    await until('seek without service', async () => (await read()).positionMs === 10_000)
    assert(!session())
    await command({ op: 'play' })
    await until('resume after idle', async () => {
      const s = await read()
      return s.id === paused.id && s.phase === 'playing' && s.positionMs > 10_000 && s.positionMs < 15_000
    })
    assert(foreground())
    await until('artwork after idle resume', () => artwork(2, true))
    console.log('PASS Android paused service reclamation and resume')
  }
  await command({ op: 'stop' })
  await until('session and service teardown', () => !session() && !foreground())
  await until('Rust playback resources released', async () => {
    const stats = await resources()
    return stats.nativeRoutes === 0 && stats.activeTransfers === 0 && stats.activeDownloads === 0 &&
      stats.activeDownloadBufferBytes === 0 && stats.prefetchActive === 0
  })
  assert(!wakeLock())
  console.log('PASS Android playback, 503 recovery, toggles, seek, memory pressure, screen-off advance, pause, stop')
} finally {
  socket?.close()
  source.close()
  source.closeAllConnections()
  if (sleeping) shell('input', 'keyevent', 'KEYCODE_WAKEUP')
  if (forward) adb('forward', '--remove', forward)
  if (reverse) adb('reverse', '--remove', reverse)
  if (installed) adb('uninstall', pkg)
}
