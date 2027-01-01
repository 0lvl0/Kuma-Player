import { readFileSync, writeFileSync, mkdirSync, copyFileSync, rmSync, existsSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path/posix'
import { Marked } from 'marked'
import { article, escape, groups, icon, titles } from './layout.mjs'

process.chdir(import.meta.dirname)
const read = name => readFileSync(name, 'utf8')
const assets = ['kuma.png', ...'start player folder phone phone-comic save native config status select kikoeru offline'.split(' ').map(name => name + '.webp')]
const search = []
const files = new Map()
const plain = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()

function render(id, source, path = `wiki/${id}.html`) {
  const base = path === 'index.html' ? '' : '../'
  const [header, description, ...rest] = source.trim().split(/\n\s*\n/)
  if (!header.startsWith('# ') || !description || description.includes('\n')) throw Error('缺少标题或摘要 ' + id)
  const title = escape(header.slice(2))
  const toc = []
  const sections = []
  const md = new Marked({
    renderer: {
      heading({depth, text}) {
        const m = text.match(/^(.+?) \{#([a-z][a-z0-9-]*)\}$/)
        if (!m || ![2, 3].includes(depth)) throw Error('请检查小节标题 ' + text)
        const [, label, anchor] = m
        if (depth === 2) toc.push([anchor, label])
        const heading = `<h${depth} id="${anchor}">${label}<a href="#${anchor}" aria-label="链接到${label}">${icon('link')}</a></h${depth}>`
        if (id === 'faq' && depth === 3) {
          return `<details class="answer" id="${anchor}"><summary>${label}${icon('caret-down')}</summary>`
        }
        return heading
      },
      html() { throw Error('请使用 Markdown ' + id) },
    },
  })
  const body = rest.join('\n\n').replace(/\]\(([-a-z]+)\.md(?=[#)])/g, `](${base}wiki/$1.html`)
  const html = body.split(/\n+(?=#{2,3} )/).map(chunk => {
    const heading = chunk.match(/^#{2,3} (.+?) \{#([a-z][a-z0-9-]*)\}/)
    const fragment = md.parse(chunk)
    if (heading) sections.push({ heading: heading[1], anchor: heading[2], text: plain(fragment).slice(heading[1].length).trim() })
    if (id === 'faq' && chunk.startsWith('### ')) return fragment + '</details>'
    return fragment
  }).join('\n')
    .replaceAll('<blockquote>', `<blockquote>${icon('lightbulb')}<div>`).replaceAll('</blockquote>', '</div></blockquote>')
    .replaceAll('<table>', '<div class="table-frame"><table>').replaceAll('</table>', '</table></div>')
    .replace(/<p><img src="(\.\.\/assets\/[\w-]+\.webp)" alt="([^"]+)"><\/p>/g, (_, src, alt) =>
      `<figure><button class="zoom" aria-label="放大查看${alt}"><img src="${src}" alt="${alt}"></button><figcaption>${alt}</figcaption></figure>`)
    .replace(/<pre>(<code class="language-(sh|plaintext)">[\s\S]+?<\/code>)<\/pre>/g, (_, content, type) =>
      `<div class="command"><button class="copy" aria-label="复制${type === 'sh' ? '命令' : '模板'}">${icon('copy')}<span>复制</span></button><pre>${content}</pre></div>`)
    .replace(/<td>(可访问|已连接|可写入)<\/td>/g, (_, label) => `<td>${icon('check-circle')}${label}</td>`)
    .replace(/<a href="https:\/\//g, '<a target="_blank" rel="noopener noreferrer" href="https://')
  if (!toc.length) throw Error('缺少目录 ' + id)
  if (id !== 'index') search.push({id, name: titles[id], title, description, sections})
  files.set(path, article({id, title, description: escape(description), toc, html, base}))
}

for (const id of Object.keys(titles)) render(id, read(`articles/${id}.md`))
const directory = groups.map(([heading, , entries], i) =>
  `## ${heading} {#group-${i}}\n\n` + Object.keys(entries).map(key => {
    const {title, description} = search.find(entry => entry.id === key)
    return `**[${title}](${key}.md)**　${description}`
  }).join('\n\n')).join('\n\n')
const contents = `# 使用文档\n\n从「快速开始」选择播放方式，或搜索按钮名称、设备和提示信息。\n\n${directory}`
render('index', contents, 'index.html')
render('index', contents)

// Check the final output, including anchors in generated navigation, before replacing a preview.
const ids = new Map()
for (const [path, page] of files) {
  const all = [...page.matchAll(/\bid="([^"]+)"/g)].map(m => m[1])
  if (new Set(all).size !== all.length) throw Error('重复锚点 ' + path)
  ids.set(path, new Set(all))
}
for (const [path, page] of files) {
  for (const [, url] of page.matchAll(/(?:href|src)="([^"]+)"/g)) {
    if (url.startsWith('https://')) continue
    const [file, anchor] = url.split('#')
    const target = file ? normalize(join(dirname(path), file)) : path
    if (!files.has(target) && !['site.css', 'site.js', 'search-index.js', ...assets.map(a=>'assets/'+a)].includes(target)
      || (anchor && !ids.get(target)?.has(anchor))) throw Error(`失效链接 ${path} → ${url}`)
  }
}
for (const name of assets) if (!existsSync('assets/' + name)) throw Error('缺少图片 ' + name)
rmSync('dist', {recursive:true, force:true})
mkdirSync('dist/wiki', {recursive:true})
mkdirSync('dist/assets')
for (const [path, page] of files) writeFileSync('dist/' + path, page)
for (const file of ['site.css', 'site.js', ...assets.map(a => 'assets/' + a)]) copyFileSync(file, 'dist/' + file)
const fonts = 'node_modules/@fontsource-variable/nunito'
copyFileSync(fonts + '/files/nunito-latin-wght-normal.woff2', 'dist/assets/nunito.woff2')
copyFileSync(fonts + '/LICENSE', 'dist/assets/nunito-license.txt')
copyFileSync('node_modules/@phosphor-icons/core/LICENSE', 'dist/assets/phosphor-license.txt')
writeFileSync('dist/search-index.js', `window.guideIndex = ${JSON.stringify(search)};\n`)
console.log(`已构建 ${files.size} 个页面，${search.length} 篇文章，${search.reduce((sum, row) => sum + row.sections.length, 0)} 个小节。站内链接与锚点检查通过。`)
