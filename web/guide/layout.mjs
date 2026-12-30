import { readFileSync } from 'node:fs'

export const groups = [
  ['开始使用', 'rocket-launch', { start: '快速开始', install: '安装指南' }],
  ['播放与管理', 'headphones', {
    local: '本地文件', asmr: 'ASMR.ONE', kikoeru: 'Kikoeru', playback: '播放与字幕',
    lists: '收藏与列表', cache: '媒体缓存',
  }],
  ['自建服务', 'database', { nas: 'NAS 下载', deploy: '部署下载服务', comics: '音声漫画' }],
  ['帮助', 'question', { faq: '常见问题', diagnostics: '播放诊断' }],
]
export const titles = Object.assign({}, ...groups.map(g => g[2]))
const ids = Object.keys(titles)
const icons = new Map()
export function icon(name) {
  if (!icons.has(name)) {
    const file = `node_modules/@phosphor-icons/core/assets/regular/${name}.svg`
    icons.set(name, readFileSync(file, 'utf8').trim().replace('<svg ', `<svg class="icon i-${name}" aria-hidden="true" `))
  }
  return icons.get(name)
}
export const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;')

const links = [
  ['index.html', '首页'], ['index.html#features', '功能介绍'],
  ['wiki/index.html', '使用文档'], ['wiki/faq.html', '常见问题'],
]
function outline(current, prefix = '') {
  return groups.map(([heading, symbol, entries]) => `
    <div class="group"><h2>${icon(symbol)}${heading}</h2>
    ${Object.entries(entries).map(([id, label]) =>
      `<a href="${prefix}${id}.html"${current === id ? ' aria-current="page"' : ''}>${label}</a>`).join('')}
    </div>`).join('')
}

export function shell({ id, title, description, body }) {
  const base = id ? '../' : ''
  const current = id ? id === 'faq' ? 3 : 2 : 0
  const brand = `<a class="brand" href="${base}index.html"><img width="46" height="46" alt="" src="${base}assets/kuma.png">Kuma Player</a>`
  const nav = links.map(([path, label], i) => `<a href="${base}${path}"${current === i ? ' aria-current="page"' : ''}>${label}</a>`).join('')
  const theme = `<button class="square theme" aria-label="切换深色模式">${icon('moon')}${icon('sun')}</button>`
  const close = `<button class="square close" aria-label="关闭">${icon('x')}</button>`
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="description" content="${escape(description)}">
<meta name="referrer" content="no-referrer">
<title>${escape(title)}${id ? ' · Kuma Player 使用文档' : ''}</title>
<link rel="icon" href="${base}assets/kuma.png">
<script>try { if (localStorage.getItem('kuma.guide.theme') === 'dark') document.documentElement.dataset.theme = 'dark' } catch {}</script>
<link rel="stylesheet" href="${base}site.css">
<script defer src="${base}search-index.js"></script>
<script defer src="${base}site.js"></script>
</head>
<body id="top" class="${id ? 'wiki' : 'home'}" data-base="${base}">
<a class="skip" href="#main">跳到正文</a>
<header class="mast"><div class="wrap bar">
  ${brand}
  <nav class="primary" aria-label="主导航">${nav}</nav>
  <div class="actions"><button class="search-toggle" aria-label="搜索文档" aria-keyshortcuts="Meta+K Control+K">
    ${icon('magnifying-glass')}<span>搜索文档</span><kbd>⌘ K</kbd></button>
    ${theme}<button class="square menu-toggle" aria-label="打开菜单">${icon('list')}</button>
  </div>
</div></header>
${body}
<footer><div class="wrap footer-inner">${brand}
  <nav aria-label="页脚">${['start', 'install', 'nas', 'faq'].map(key =>
    `<a href="${base}wiki/${key}.html">${titles[key]}</a>`).join('')}</nav>
  <a class="square up" href="#top" aria-label="回到顶部">${icon('arrow-up')}</a>
</div></footer>
<dialog class="drawer" aria-label="主菜单"><div class="drawer-heading">${brand}${close}</div>
  <nav aria-label="网站栏目" class="drawer-nav">${nav}</nav>
  <nav aria-label="全部文章">${outline(id, base + 'wiki/')}</nav>
</dialog>
<dialog class="lookup" aria-label="搜索文档">
  <div class="find-field">${icon('magnifying-glass')}<input type="search" aria-label="搜索关键词" placeholder="搜索文档，如 NAS、字幕、侧载" autocomplete="off" autofocus>${close}</div>
  <p class="result-count" role="status"></p><div class="results"></div>
</dialog>
<dialog class="viewer" aria-label="查看大图">${close}<img alt=""></dialog>
</body></html>`
}

const features = [
  ['clock-counter-clockwise', '从上次停下的地方继续', '打开「最近播放」，点一部作品就能接着听。电脑可以添加整个文件夹，手机和平板可以一次导入多条音轨。', '了解本地文件', 'local', 'start', '最近播放中的首次使用入口'],
  ['subtitles', '听音轨，跟着字幕读', '在播放页选择对应的字幕文件，边听边读。电脑上还可以打开字幕浮窗，切到其他窗口时也能看到台词。', '设置播放与字幕', 'playback', 'player', '音频播放页和同步字幕'],
  ['hard-drives', '把作品存到 NAS', '从 ASMR.ONE 作品详情勾选所需文件。NAS 会接手下载，完成后交给 Kikoeru 扫描，关掉播放器也能继续。', '配置 NAS 下载', 'nas', 'nas', '连接检测和 NAS 下载任务'],
]
export function homepage() {
  const description = '在电脑、手机和平板上播放本地音声，浏览 ASMR.ONE，或连接自己的 Kikoeru 资料库。'
  const entries = { local: '添加文件夹或导入音轨', asmr: '在线浏览与播放', kikoeru: '连接自建音声库', nas: '保存作品并自动入库' }
  return shell({ title: 'Kuma Player · 跨平台音声播放器', description, body: `
  <main id="main">
    <section class="hero"><div class="wrap hero-copy">
      <h1>Kuma Player</h1><p>${description.replace('浏览', '<br>浏览')}</p>
      <div class="cta"><a class="button solid" href="wiki/start.html">快速开始 ${icon('arrow-right')}</a>
        <a class="button" href="wiki/install.html">${icon('download-simple')} 安装指南</a></div>
    </div></section>
    <section class="wrap sources"><div class="section-title"><h2>从哪里开始听？</h2>
      <a class="more" href="wiki/index.html">全部文档 ${icon('arrow-right')}</a></div>
      <div class="sources-row">${Object.entries(entries).map(([key, hint]) => `
        <a href="wiki/${key}.html"><span aria-hidden="true" class="source-icon ${key}"></span>
        <span><b>${titles[key]}</b><small>${hint}</small></span></a>`).join('')}</div>
    </section>
    <section id="features"><div class="wrap">
      <h2>功能介绍</h2><div class="showcase">
      ${features.map(([symbol, heading, text, label, key, picture, alt], i) => `
        <div class="feature">
          <h3><button aria-expanded="${!i}" aria-controls="feature-${i}">${icon(symbol)}${heading}${icon('caret-down')}</button></h3>
          <div class="feature-body" id="feature-${i}"${i ? ' hidden' : ''}>
            <p>${text}</p><a class="more" href="wiki/${key}.html">${label} ${icon('arrow-right')}</a>
            <button class="zoom product" aria-label="放大查看${alt}"><img loading="lazy" width="1746" height="1167" src="assets/${picture}.webp" alt="${alt}"></button>
          </div>
        </div>`).join('')}
      </div>
    </div></section>
  </main>` })
}

export function article({id, title, description, toc, html}) {
  const group = groups.find(g => id in g[2])?.[0]
  const idx = ids.indexOf(id)
  const prev = ids[idx - 1]
  const next = ids[idx + 1]
  const right = `<nav class="toc-links" aria-label="本页目录">${toc.map(([anchor, text]) =>
    `<a href="#${anchor}">${text}</a>`).join('')}</nav>`
  const share = `<button class="share">${icon('link')}<span>复制本页链接</span></button>`
  return shell({id, title, description, body: `
  <main id="main" class="wrap reading">
    <aside class="left"><nav aria-label="文档目录">${outline(id)}</nav></aside>
    <article>
      <div class="crumb"><a href="index.html">使用文档</a><span>/</span>${group || '全部文档'}</div>
      <h1>${title}</h1>
      <p class="intro">${description}</p>
      <details class="local-toc"><summary>本页目录 ${icon('caret-down')}</summary>${right}${share}</details>
      <div class="content">${html}</div>
      <nav class="pager" aria-label="相邻文章">
        ${prev ? `<a href="${prev}.html">${icon('arrow-left')}<span><small>上一篇</small>${titles[prev]}</span></a>` : ''}
        ${next ? `<a href="${next}.html"><span><small>下一篇</small>${titles[next]}</span>${icon('arrow-right')}</a>` : ''}
      </nav>
    </article>
    <aside class="right"><strong>本页目录</strong>${right}<div class="share-line">${share}</div></aside>
  </main>`})
}
