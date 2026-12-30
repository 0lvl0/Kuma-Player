(() => {
  'use strict'
  const $ = selector => document.querySelector(selector)
  const $$ = selector => Array.from(document.querySelectorAll(selector))
  const base = document.body.dataset.base
  const drawer = $('.drawer')
  const lookup = $('.lookup')
  const input = $('.lookup input')
  const results = $('.results')
  const viewer = $('.viewer')
  const theme = $('.theme')
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const dark = () => document.documentElement.dataset.theme === 'dark'
  const updateTheme = () => theme.setAttribute('aria-label', dark() ? '切换浅色模式' : '切换深色模式')
  updateTheme()
  theme.onclick = () => {
    const mode = dark() ? 'light' : 'dark'
    document.documentElement.dataset.theme = mode
    try { localStorage.setItem('kuma.guide.theme', mode) } catch {}
    updateTheme()
  }
  for (const dialog of $$('dialog')) {
    dialog.querySelector('.close').onclick = () => dialog.close()
    dialog.onclick = e => {
      if (e.target.closest('a')) dialog.close()
      if (e.target !== dialog) return
      const box = dialog.getBoundingClientRect()
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) dialog.close()
    }
  }
  $('.menu-toggle').onclick = () => {
    drawer.showModal()
    drawer.scrollTop = 0
  }
  window.addEventListener('pageshow', () => {
    for (const d of $$('dialog[open]')) d.close()
  })
  for (const button of $$('.zoom')) {
    button.onclick = () => {
      const img = button.querySelector('img')
      const preview = viewer.querySelector('img')
      preview.src = img.src
      preview.alt = img.alt
      viewer.showModal()
    }
  }
  viewer.querySelector('img').onclick = () => viewer.close()
  const features = $$('.feature h3 button')
  features.forEach(button => {
    button.onclick = () => {
      for (const b of features) {
        b.setAttribute('aria-expanded', String(b === button))
        document.getElementById(b.getAttribute('aria-controls')).hidden = b !== button
      }
      if (button.getBoundingClientRect().top < $('.mast').offsetHeight) {
        button.scrollIntoView({block:'start', behavior:reduced.matches ? 'instant' : 'smooth'})
      }
    }
  })

  // Index both titles and body copy. Every result points to the matching section.
  const index = window.guideIndex.flatMap(({id, name, title, description, sections}) => [
    {id, name, label:title, text:description},
    ...sections.map(s => ({id, name, label:s.heading, text:s.text, anchor:s.anchor})),
  ])
  const lower = s => s.normalize('NFKC').toLowerCase()
  let selected = -1
  function paintSelection(n) {
    const options = results.children
    if (!options.length) return
    options[selected]?.classList.remove('selected')
    selected = (n + options.length) % options.length
    const next = options[selected]
    next.classList.add('selected')
    next.scrollIntoView({block:'nearest'})
  }
  function find() {
    const q = lower(input.value.trim())
    const words = q.split(/\s+/).filter(Boolean)
    const popular = ['start', 'install', 'nas', 'deploy', 'faq']
    const hits = q ? index.map(item => {
      const label = lower(item.label), body = lower(item.text), name = lower(item.name)
      let score = 0
      for (const term of words) {
        if (label === term || name === term && !item.anchor) score += 20
        else if (label.includes(term)) score += 10
        else if (body.includes(term)) score += 4
        else if (name.includes(term)) score += 1
        else return null
      }
      return { ...item, score }
    }).filter(Boolean).sort((a,b) => b.score - a.score) :
      popular.map(id => index.find(x => x.id === id))
    $('.result-count').textContent = !q ? '常用文档' : hits.length ? `找到 ${hits.length} 条结果` : '没有找到相关内容，试试「本机」「等待入库」或「安装」。'
    results.replaceChildren()
    selected = -1
    for (const item of hits) {
      const a = document.createElement('a')
      a.href = `${base}wiki/${item.id}.html${item.anchor ? '#' + item.anchor : ''}`
      const title = document.createElement('strong')
      const desc = document.createElement('span')
      title.textContent = item.anchor ? item.name + '  /  ' + item.label : item.label
      const pos = words.length ? Math.max(0, ...words.map(term => lower(item.text).indexOf(term))) : 0
      const start = Math.max(0, pos - 22)
      desc.textContent = (start ? '…' : '') + item.text.slice(start, start + 94)
      a.append(title, desc)
      results.append(a)
    }
    results.scrollTop = 0
    if (hits.length) paintSelection(0)
  }
  function openSearch() {
    drawer.close()
    viewer.close()
    input.value = ''
    lookup.showModal()
    input.focus()
    find()
  }
  input.oninput = find
  input.onkeydown = event => {
    if (event.isComposing) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      paintSelection(selected + (event.key === 'ArrowDown' ? 1 : -1))
    } else if (event.key === 'Enter') {
      results.children[selected]?.click()
    }
  }
  if (!/Mac|iPad|iPhone/.test(navigator.platform)) $('kbd').textContent = 'Ctrl K'
  $('.search-toggle').onclick = openSearch
  document.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault()
      if (lookup.open) lookup.close()
      else openSearch()
    }
  })
  if (!document.body.classList.contains('wiki')) {
    const anchors = $$('.primary a')
    function updateNav() {
      const end = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 5
      const active = $('#features').getBoundingClientRect().top < innerHeight * 0.4 || end && window.scrollY > 0
      anchors[Number(!active)].removeAttribute('aria-current')
      anchors[Number(active)].setAttribute('aria-current', 'page')
    }
    updateNav()
    addEventListener('scroll', updateNav, {passive:true})
    return
  }

  function visit() {
    const node = document.getElementById(location.hash.slice(1))
    if (node?.classList.contains('answer')) {
      node.open = true
      node.scrollIntoView()
    }
  }
  results.addEventListener('click', e => {
    // A closed FAQ may already be the active fragment, so hashchange won't fire again.
    if (e.target.closest('a')?.href === location.href) visit()
  })
  addEventListener('hashchange', visit)
  visit()
  $('.local-toc').addEventListener('click', e => {
    if (e.target.closest('a')) $('.local-toc').open = false
  })
  const headings = $$('.content h2')
  const rightLinks = $$('.right .toc-links a')
  function updateToc() {
    const bottom = window.scrollY + innerHeight >= document.documentElement.scrollHeight - 5
    const n = bottom ? headings.length - 1 : Math.max(0,
      headings.findLastIndex(h => h.getBoundingClientRect().top < $('.mast').offsetHeight + 68))
    rightLinks.forEach((link, i) => {
      if (i === n) link.setAttribute('aria-current','location')
      else link.removeAttribute('aria-current')
    })
  }
  addEventListener('scroll', updateToc, {passive:true})
  addEventListener('resize', updateToc)
  addEventListener('load', updateToc)
  updateToc()
  for (const button of $$('.copy, .share')) {
    const label = button.querySelector('span')
    label.setAttribute('aria-live', 'polite')
    if (button.classList.contains('share') && location.protocol === 'file:') label.textContent = '复制本地路径'
    const initial = label.textContent
    let timer
    button.onclick = async () => {
      const command = button.classList.contains('copy')
      const value = command ? button.parentElement.querySelector('code').textContent.trimEnd() : location.href
      try {
        await navigator.clipboard.writeText(value)
        label.textContent = '已复制'
      } catch {
        const area = document.createElement('textarea')
        area.value = value
        area.style.cssText = 'position:fixed;left:0;top:0;opacity:0'
        document.body.appendChild(area)
        area.select()
        const ok = document.execCommand('copy')
        area.remove()
        button.focus({preventScroll:true})
        label.textContent = ok ? '已复制' : '请手动复制'
        if (!ok) window.prompt('请手动复制', value)
      }
      clearTimeout(timer)
      timer = setTimeout(() => label.textContent = initial, 1800)
    }
  }
})()
