import { readFileSync } from 'node:fs'

export const groups = [
  ['开始使用', 'rocket-launch', { start: '快速开始', install: '安装与更新' }],
  ['播放与管理', 'headphones', {
    local: '本地文件', asmr: 'ASMR.ONE', kikoeru: 'Kikoeru', comics: '音声漫画', playback: '播放与字幕',
    lists: '播放列表与收藏', cache: '缓存与离线播放',
  }],
  ['自建服务', 'database', { nas: '自建库下载', deploy: '部署下载服务' }],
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
  ['index.html', '使用文档'], ['wiki/faq.html', '常见问题'],
]
function outline(current, prefix = '') {
  return groups.map(([heading, symbol, entries]) => `
    <div class="group"><h2>${icon(symbol)}${heading}</h2>
    ${Object.entries(entries).map(([id, label]) =>
      `<a href="${prefix}${id}.html"${current === id ? ' aria-current="page"' : ''}>${label}</a>`).join('')}
    </div>`).join('')
}

function shell({ id, title, description, body, base, version }) {
  const current = id === 'faq' ? 'wiki/faq.html' : 'index.html'
  const brand = `<a class="brand" href="${base}index.html"><img width="46" height="46" alt="" src="${base}assets/kuma.png">Kuma Player</a>`
  const nav = links.map(([path, label]) => `<a href="${base}${path}"${current === path ? ' aria-current="page"' : ''}>${label}</a>`).join('')
  const theme = `<button class="square theme" aria-label="切换深色模式">${icon('moon')}${icon('sun')}</button>`
  const close = `<button class="square close" aria-label="关闭">${icon('x')}</button>`
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="description" content="${escape(description)}">
<meta name="referrer" content="no-referrer">
<title>${id === 'index' ? '' : escape(title) + ' · '}Kuma Player ${version} 使用文档</title>
<link rel="icon" href="${base}assets/kuma.png">
<script>try { if (localStorage.getItem('kuma.guide.theme') === 'dark') document.documentElement.dataset.theme = 'dark' } catch {}</script>
<link rel="stylesheet" href="${base}site.css">
<script defer src="${base}search-index.js"></script>
<script defer src="${base}site.js"></script>
</head>
<body id="top" class="wiki" data-base="${base}">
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
  <nav aria-label="文档导航" class="drawer-nav">${nav}</nav>
  <nav aria-label="全部文章">${outline(id, base + 'wiki/')}</nav>
</dialog>
<dialog class="lookup" aria-label="搜索文档">
  <div class="find-field">${icon('magnifying-glass')}<input type="search" aria-label="搜索关键词" placeholder="搜索文档，如自建库、字幕、侧载" autocomplete="off" autofocus>${close}</div>
  <p class="result-count" role="status"></p><div class="results"></div>
</dialog>
<dialog class="viewer" aria-label="查看大图">${close}<img alt=""></dialog>
</body></html>`
}

export function article({id, title, description, toc, html, base, version}) {
  const group = groups.find(g => id in g[2])?.[0]
  const idx = ids.indexOf(id)
  const prev = ids[idx - 1]
  const next = ids[idx + 1]
  const right = `<nav class="toc-links" aria-label="本页目录">${toc.map(([anchor, text]) =>
    `<a href="#${anchor}">${text}</a>`).join('')}</nav>`
  const share = `<button class="share">${icon('link')}<span>复制本页链接</span></button>`
  return shell({id, title, description, base, version, body: `
  <main id="main" class="wrap reading">
    <aside class="left"><nav aria-label="文档目录">${outline(id, base + 'wiki/')}</nav></aside>
    <article>
      ${group ? `<div class="crumb"><a href="${base}index.html">使用文档</a><span>/</span>${group}</div>` : ''}
      <h1>${escape(title)}</h1>
      <p class="intro">${escape(description)}</p>
      <details class="local-toc"><summary>本页目录 ${icon('caret-down')}</summary>${right}${share}</details>
      <div class="content">${html}</div>
      <nav class="pager" aria-label="相邻文章">
        ${prev ? `<a href="${base}wiki/${prev}.html">${icon('arrow-left')}<span><small>上一篇</small>${titles[prev]}</span></a>` : ''}
        ${next ? `<a href="${base}wiki/${next}.html"><span><small>下一篇</small>${titles[next]}</span>${icon('arrow-right')}</a>` : ''}
      </nav>
    </article>
    <aside class="right"><strong>本页目录</strong>${right}<div class="share-line">${share}</div></aside>
  </main>`})
}
