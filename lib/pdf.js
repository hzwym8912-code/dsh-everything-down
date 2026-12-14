/**
 * Everything Down — 本地 PDF 排版引擎 + 可选 AI 知识提炼
 *
 * 零第三方依赖：
 *   - PDF：复用本机 Chrome 的 CDP Page.printToPDF（headless）
 *   - AI：直接用 Node 原生 fetch 调 OpenAI 兼容接口
 *
 * 红线：
 *   1. 渲染用独立的临时 Chrome profile，绝不碰登录档案 ~/.everything-down/chrome
 *   2. 临时 HTML / profile / Chrome 进程用完即清
 *   3. 不写死颜色，三套主题都走变量，深浅色都好看（PDF 本体是打印稿，固定浅底）
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { findChrome } from './engine.js'

const FONT_STACK = "'Noto Sans SC','Microsoft YaHei','PingFang SC','Segoe UI',sans-serif"
const MONO_STACK = "'Consolas','SFMono-Regular','Cascadia Mono',monospace"

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function ensureDir(p) { try { mkdirSync(p, { recursive: true }) } catch (e) {} }

function inlineFmt(s) {
  let t = String(s || '')
  // 行内代码先处理，避免里面的 ** 被当成加粗
  const codes = []
  t = t.replace(/`([^`]+)`/g, function (m, c) {
    codes.push(c)
    return '\u0000C' + (codes.length - 1) + '\u0000'
  })
  t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  t = t.replace(/__([^_]+)__/g, '<strong>$1</strong>')
  t = t.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
  t = t.replace(/\u0000C(\d+)\u0000/g, function (m, i) {
    return '<code>' + esc(codes[Number(i)] || '') + '</code>'
  })
  return t
}

/**
 * 轻量 Markdown → HTML。
 * 返回 { html, toc: [{level, text, id}] }，调用方自行包壳。
 */
export function markdownToHtml(md) {
  const src = String(md || '').replace(/\r\n?/g, '\n')
  const lines = src.split('\n')
  const out = []
  const toc = []
  let i = 0
  let secIdx = 0
  let listType = ''
  let inCode = false
  let codeBuf = []

  const closeList = function () {
    if (listType) { out.push('</' + listType + '>'); listType = '' }
  }

  while (i < lines.length) {
    const raw = lines[i]
    const line = raw

    // 代码块
    if (/^\s*```/.test(line)) {
      if (!inCode) { inCode = true; codeBuf = []; i++; continue }
      inCode = false
      out.push('<pre class="md-code"><code>' + esc(codeBuf.join('\n')) + '</code></pre>')
      i++
      continue
    }
    if (inCode) { codeBuf.push(raw); i++; continue }

    // 空行
    if (!line.trim()) { closeList(); i++; continue }

    // 分隔线
    if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) { closeList(); out.push('<hr class="md-hr">'); i++; continue }

    // 标题
    const h = line.match(/^(#{1,6})\s+(.*)$/)
    if (h) {
      closeList()
      const level = Math.min(6, h[1].length)
      secIdx++
      const id = 'sec-' + secIdx
      const text = h[2].trim()
      if (level === 2 || level === 3) toc.push({ level: level, text: text, id: id })
      out.push('<h' + level + ' id="' + id + '" class="md-h md-h' + level + '">' + inlineFmt(esc(text)) + '</h' + level + '>')
      i++
      continue
    }

    // 引用块（连续 > 行合并）
    if (/^\s*>\s?/.test(line)) {
      closeList()
      const buf = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ''))
        i++
      }
      out.push('<blockquote class="md-quote">' + inlineFmt(esc(buf.join(' '))) + '</blockquote>')
      continue
    }

    // 表格（当前行含 | 且下一行是分隔行）
    if (line.indexOf('|') >= 0 && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
      closeList()
      const splitRow = function (s) {
        return s.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(function (x) { return x.trim() })
      }
      const head = splitRow(line)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].indexOf('|') >= 0 && lines[i].trim()) {
        rows.push(splitRow(lines[i]))
        i++
      }
      let t = '<table class="md-table"><thead><tr>'
      for (const c of head) t += '<th>' + inlineFmt(esc(c)) + '</th>'
      t += '</tr></thead><tbody>'
      for (const r of rows) {
        t += '<tr>'
        for (let k = 0; k < head.length; k++) t += '<td>' + inlineFmt(esc(r[k] || '')) + '</td>'
        t += '</tr>'
      }
      t += '</tbody></table>'
      out.push(t)
      continue
    }

    // 列表
    const ul = line.match(/^\s*[-*+]\s+(.*)$/)
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/)
    if (ul || ol) {
      const want = ul ? 'ul' : 'ol'
      if (listType !== want) { closeList(); out.push('<' + want + ' class="md-list">'); listType = want }
      out.push('<li>' + inlineFmt(esc((ul || ol)[1])) + '</li>')
      i++
      continue
    }

    // 段落（连续非空行合并）
    closeList()
    const para = [line]
    i++
    while (i < lines.length && lines[i].trim() &&
      !/^(#{1,6})\s/.test(lines[i]) && !/^\s*[-*+]\s/.test(lines[i]) &&
      !/^\s*\d+[.)]\s/.test(lines[i]) && !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*```/.test(lines[i]) && !/^\s*(---+|\*\*\*+|___+)\s*$/.test(lines[i])) {
      para.push(lines[i])
      i++
    }
    out.push('<p class="md-p">' + inlineFmt(esc(para.join(' '))) + '</p>')
  }
  if (inCode && codeBuf.length) out.push('<pre class="md-code"><code>' + esc(codeBuf.join('\n')) + '</code></pre>')
  closeList()
  return { html: out.join('\n'), toc: toc }
}

const THEMES = {
  orange: {
    name: '暖橙商务风',
    accent: '#f2560d',
    accentSoft: '#fff2eb',
    accentBd: '#fdd5c0',
    ink: '#0f172a',
    ink2: '#475569',
    ink3: '#94a3b8',
    line: '#e2e8f0',
    cover: 'linear-gradient(135deg,#f2560d 0%,#fb923c 55%,#fbbf24 100%)',
    serif: false
  },
  academic: {
    name: '极简学术白',
    accent: '#0f172a',
    accentSoft: '#f8fafc',
    accentBd: '#cbd5e1',
    ink: '#0f172a',
    ink2: '#334155',
    ink3: '#94a3b8',
    line: '#e2e8f0',
    cover: 'linear-gradient(135deg,#0f172a 0%,#1e293b 100%)',
    serif: true
  },
  forest: {
    name: '墨绿笔记风',
    accent: '#059669',
    accentSoft: '#ecfdf5',
    accentBd: '#a7f3d0',
    ink: '#0f172a',
    ink2: '#3f4a45',
    ink3: '#94a3b8',
    line: '#dbe7e1',
    cover: 'linear-gradient(135deg,#047857 0%,#059669 55%,#34d399 100%)',
    serif: false
  }
}

export function themeInfo(theme) {
  const t = THEMES[String(theme || '').toLowerCase()] || THEMES.orange
  return { key: THEMES[String(theme || '').toLowerCase()] ? String(theme).toLowerCase() : 'orange', name: t.name, accent: t.accent }
}

function fmtDate(ts) {
  const d = new Date(ts || Date.now())
  const p = function (n) { return ('0' + n).slice(-2) }
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

/**
 * 组装出版级 A4 打印 HTML（封面 + 目录 + 正文 + 可选原视频索引）。
 */
export function buildBookHtml(opts) {
  const o = opts || {}
  const themeKey = THEMES[String(o.theme || '')] ? String(o.theme) : 'orange'
  const t = THEMES[themeKey]
  const anonymize = o.anonymize === true
  const author = anonymize ? '' : String(o.author || '')
  let title = String(o.title || '').trim() || '知识手册'
  // 脱敏模式：没自定义标题时不要带出原博主昵称
  if (anonymize && (!String(o.title || '').trim() || String(o.title).trim() === String(o.author || ''))) title = '专题知识手册'
  const subtitle = anonymize ? '' : String(o.subtitle || '')
  const count = Number(o.count) || 0
  const totalChars = Number(o.totalChars) || 0
  const render = markdownToHtml(o.markdown || '')
  const toc = render.toc || []
  const includeToc = o.includeToc !== false
  // 脱敏模式强制不渲染「附录 · 原视频索引」（含原链接）
  const sourceIndex = anonymize ? [] : (Array.isArray(o.sourceIndex) ? o.sourceIndex : [])
  const today = fmtDate(Date.now())

  const bodyFont = t.serif
    ? "'Noto Serif SC','Songti SC','SimSun',Georgia,serif"
    : FONT_STACK

  const tocHtml = (includeToc && toc.length)
    ? '<section class="toc-page"><div class="toc-h">目录</div>' + toc.map(function (x) {
      return '<div class="toc-item lvl' + x.level + '"><span class="toc-t">' + esc(x.text) + '</span></div>'
    }).join('') + '</section>'
    : ''

  const indexHtml = (sourceIndex.length)
    ? '<section class="idx-page"><div class="idx-h">附录 · 原视频索引</div>'
      + '<table class="idx-table"><thead><tr><th>#</th><th>标题</th><th>时长</th><th>字数</th><th>链接</th></tr></thead><tbody>'
      + sourceIndex.map(function (x, i) {
        return '<tr><td class="c">' + (i + 1) + '</td>'
          + '<td>' + esc(String(x.title || '').slice(0, 60)) + '</td>'
          + '<td class="c">' + esc(x.duration ? fmtDuration(x.duration) : '—') + '</td>'
          + '<td class="c">' + (Number(x.chars) || 0) + '</td>'
          + '<td class="url">' + esc(String(x.url || '').slice(0, 80)) + '</td></tr>'
      }).join('')
      + '</tbody></table></section>'
    : ''

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>${esc(title)}</title>
<style>
@page { size: A4; margin: 16mm 14mm 18mm 14mm; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body { font-family: ${bodyFont}; color: ${t.ink}; font-size: 10.5pt; line-height: 1.72; background: #fff; }
.cover { position: relative; padding: 26mm 16mm 0; page-break-after: always; min-height: 240mm; }
.cover-bar { height: 10mm; border-radius: 3mm; background: ${t.cover}; margin-bottom: 12mm; }
.cover-kicker { font-size: 8.5pt; letter-spacing: .18em; color: ${t.accent}; font-weight: 800; text-transform: uppercase; margin-bottom: 6mm; }
.cover-title { font-size: 30pt; font-weight: 900; line-height: 1.22; letter-spacing: -.02em; margin-bottom: 5mm; color: ${t.ink}; }
.cover-sub { font-size: 13pt; color: ${t.ink2}; font-weight: 600; margin-bottom: 14mm; }
.cover-meta { display: flex; gap: 8mm; flex-wrap: wrap; padding-top: 6mm; border-top: 1px solid ${t.line}; }
.meta-cell { font-size: 9.5pt; color: ${t.ink2}; }
.meta-cell b { display: block; font-size: 15pt; color: ${t.ink}; font-weight: 800; margin-bottom: 1mm; }
.cover-note { position: absolute; bottom: 18mm; left: 16mm; right: 16mm; font-size: 9pt; color: ${t.ink3}; display: flex; justify-content: space-between; }

.toc-page { page-break-after: always; padding-top: 2mm; }
.toc-h { font-size: 18pt; font-weight: 900; color: ${t.ink}; margin-bottom: 7mm; padding-left: 3mm; border-left: 1.2mm solid ${t.accent}; }
.toc-item { padding: 1.6mm 0 1.6mm 3mm; border-bottom: 1px dotted ${t.line}; font-size: 10.5pt; color: ${t.ink2}; display: flex; }
.toc-item.lvl3 { padding-left: 8mm; font-size: 10pt; color: ${t.ink3}; }
.toc-t { flex: 1; }

.body-wrap { padding-top: 1mm; }
h1.md-h { font-size: 19pt; font-weight: 900; margin: 10mm 0 4mm; padding-bottom: 2mm; border-bottom: 1px solid ${t.line}; break-after: avoid; }
h2.md-h { font-size: 15pt; font-weight: 800; margin: 9mm 0 3mm; padding-left: 3mm; border-left: 1.2mm solid ${t.accent}; break-after: avoid; }
h3.md-h { font-size: 12.5pt; font-weight: 800; margin: 6mm 0 2mm; color: ${t.ink}; break-after: avoid; }
h4.md-h, h5.md-h, h6.md-h { font-size: 11pt; font-weight: 800; margin: 5mm 0 2mm; break-after: avoid; }
p.md-p { margin: 0 0 3.2mm; }
.md-quote { margin: 4mm 0; padding: 3.5mm 5mm; background: ${t.accentSoft}; border-left: 1.4mm solid ${t.accent}; border-radius: 0 2mm 2mm 0; color: ${t.ink}; font-size: 10pt; break-inside: avoid; }
.md-list { margin: 0 0 3.5mm; padding-left: 6mm; }
.md-list li { margin-bottom: 1.4mm; }
.md-code { background: #f6f8fa; border: 1px solid ${t.line}; border-radius: 2mm; padding: 3mm 4mm; font-family: ${MONO_STACK}; font-size: 9pt; white-space: pre-wrap; word-break: break-word; break-inside: avoid; }
code { font-family: ${MONO_STACK}; font-size: .92em; background: #f1f5f9; padding: .3mm 1.2mm; border-radius: 1mm; }
.md-table { width: 100%; border-collapse: collapse; margin: 4mm 0; font-size: 9.5pt; break-inside: avoid; }
.md-table th { background: ${t.accentSoft}; color: ${t.ink}; font-weight: 800; text-align: left; padding: 2mm 2.5mm; border: 1px solid ${t.line}; }
.md-table td { padding: 2mm 2.5mm; border: 1px solid ${t.line}; vertical-align: top; }
.md-hr { border: 0; border-top: 1px solid ${t.line}; margin: 7mm 0; }

.idx-page { page-break-before: always; }
.idx-h { font-size: 16pt; font-weight: 900; margin-bottom: 5mm; padding-left: 3mm; border-left: 1.2mm solid ${t.accent}; }
.idx-table { width: 100%; border-collapse: collapse; font-size: 8.5pt; }
.idx-table th { background: ${t.accentSoft}; text-align: left; padding: 2mm; border: 1px solid ${t.line}; font-weight: 800; }
.idx-table td { padding: 1.8mm 2mm; border: 1px solid ${t.line}; vertical-align: top; }
.idx-table td.c { text-align: center; white-space: nowrap; }
.idx-table td.url { font-family: ${MONO_STACK}; font-size: 7.5pt; color: ${t.ink3}; word-break: break-all; }
</style></head>
<body>
<section class="cover">
  <div class="cover-bar"></div>
  <div class="cover-kicker">Everything Down · Knowledge Handbook</div>
  <div class="cover-title">${esc(title)}</div>
  ${subtitle ? '<div class="cover-sub">' + esc(subtitle) + '</div>' : ''}
  <div class="cover-meta">
    ${author ? '<div class="meta-cell"><b>' + esc(author) + '</b>作者 / 博主</div>' : ''}
    <div class="meta-cell"><b>${count}</b>篇文稿</div>
    <div class="meta-cell"><b>${totalChars.toLocaleString('en-US')}</b>字语料</div>
    <div class="meta-cell"><b>${today}</b>生成日期</div>
  </div>
  <div class="cover-note"><span>本手册由 Everything Down 在本机离线生成</span><span>${t.name}</span></div>
</section>
${tocHtml}
<main class="body-wrap">
${render.html}
</main>
${indexHtml}
</body></html>`
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  return ('0' + Math.floor(s / 60)).slice(-2) + ':' + ('0' + (s % 60)).slice(-2)
}

function countPdfPages(buf) {
  const txt = buf.toString('latin1')
  const m = txt.match(/\/Type\s*\/Page[^s]/g)
  return Math.max(1, m ? m.length : 1)
}

function waitForWs(stderrRef, ms) {
  return new Promise(function (resolvePromise, rejectPromise) {
    const deadline = Date.now() + (ms || 15000)
    const timer = setInterval(function () {
      const m = String(stderrRef.text || '').match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (m) { clearInterval(timer); resolvePromise(m[1]) }
      else if (Date.now() > deadline) { clearInterval(timer); rejectPromise(new Error('Chrome 没给出 CDP 地址')) }
    }, 120)
  })
}

/**
 * 用本机 Chrome 把 HTML 渲染成 PDF。
 * 独立临时 profile + 临时 HTML，用完全清，绝不碰登录档案。
 */
export async function renderHtmlToPdf(html, outPdfPath, opts) {
  const o = opts || {}
  const chrome = findChrome()
  if (!chrome) throw new Error('没有找到 Chrome 或 Edge，无法生成 PDF')
  ensureDir(dirname(outPdfPath))
  const work = mkdtempSync(join(tmpdir(), 'ed-pdf-'))
  const htmlFile = join(work, 'book.html')
  writeFileSync(htmlFile, String(html || ''), 'utf8')
  const profile = join(work, 'profile')
  ensureDir(profile)

  const flags = [
    '--headless=new', '--disable-gpu', '--mute-audio',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking',
    '--font-render-hinting=none',
    'about:blank'
  ]

  const stderrRef = { text: '' }
  let child = null
  let wsUrl = ''
  try {
    child = spawn(chrome, flags, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    child.stderr.on('data', function (d) { stderrRef.text += d.toString('utf8') })
    child.on('error', function () {})
    wsUrl = await waitForWs(stderrRef, o.timeoutMs || 15000)
  } catch (e) {
    try { if (child) child.kill() } catch (err) {}
    try { rmSync(work, { recursive: true, force: true }) } catch (err) {}
    throw new Error('启动 PDF 渲染器失败：' + String((e && e.message) || e))
  }

  const ws = new WebSocket(wsUrl)
  let seq = 0
  const pend = new Map()
  const events = []
  let targetId = ''
  try {
    await new Promise(function (resolvePromise, rejectPromise) {
      const timer = setTimeout(function () { rejectPromise(new Error('连接渲染器超时')) }, 10000)
      ws.addEventListener('open', function () { clearTimeout(timer); resolvePromise() })
      ws.addEventListener('error', function () { clearTimeout(timer); rejectPromise(new Error('连接渲染器失败')) })
    })
    ws.addEventListener('message', function (ev) {
      let m = null
      try { m = JSON.parse(ev.data) } catch (e) { return }
      if (m.id && pend.has(m.id)) {
        const p = pend.get(m.id); pend.delete(m.id)
        if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result)
      } else if (m.method) {
        events.push(m)
      }
    })
    const send = function (method, params, sessionId) {
      return new Promise(function (res, rej) {
        const id = ++seq
        const timer = setTimeout(function () { pend.delete(id); rej(new Error('CDP 超时：' + method)) }, 30000)
        pend.set(id, {
          res: function (v) { clearTimeout(timer); res(v) },
          rej: function (e) { clearTimeout(timer); rej(e) }
        })
        ws.send(JSON.stringify({ id: id, method: method, params: params || {}, sessionId: sessionId }))
      })
    }

    const t = await send('Target.createTarget', { url: 'about:blank' })
    targetId = t.targetId
    const att = await send('Target.attachToTarget', { targetId: targetId, flatten: true })
    const sid = att.sessionId
    await send('Page.enable', {}, sid)
    await send('Page.navigate', { url: pathToFileURL(htmlFile).href }, sid)

    // 等页面加载完 + 字体就绪（中文字体没加载完直接打印会缺字）
    const deadline = Date.now() + 25000
    let ready = false
    while (Date.now() < deadline) {
      await new Promise(function (r) { setTimeout(r, 250) })
      try {
        const r = await send('Runtime.evaluate', {
          expression: '(function(){var d=document;var ok=d.readyState==="complete";var f=(d.fonts&&d.fonts.status)||"loaded";return ok&&f==="loaded"})()',
          returnByValue: true
        }, sid)
        if (r.result && r.result.value === true) { ready = true; break }
      } catch (e) {}
    }
    if (!ready) throw new Error('页面加载超时')

    const pdf = await send('Page.printToPDF', {
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      // 脱敏模式：页脚只留页码，不带工具水印；普通模式用统一品牌名（不再写死 v1.0）
      footerTemplate: o.anonymize === true
        ? '<div style="width:100%;font-size:9px;color:#94a3b8;padding:0 14mm;display:flex;justify-content:flex-end;"><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>'
        : '<div style="width:100%;font-size:9px;color:#94a3b8;padding:0 14mm;display:flex;justify-content:space-between;"><span>Everything Down · Knowledge Handbook</span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>'
    }, sid)

    const buf = Buffer.from(String(pdf.data || ''), 'base64')
    if (!buf.length) throw new Error('PDF 内容为空')
    writeFileSync(outPdfPath, buf)
    return {
      ok: true,
      pdfPath: outPdfPath,
      bytes: statSync(outPdfPath).size,
      pages: countPdfPages(buf),
      theme: (opts && opts.theme) || ''
    }
  } finally {
    try { if (targetId) ws.send(JSON.stringify({ id: ++seq, method: 'Target.closeTarget', params: { targetId: targetId } })) } catch (e) {}
    try { ws.close() } catch (e) {}
    try { if (child) child.kill() } catch (e) {}
    // 给 Chrome 一点时间退出再删 profile（Windows 上句柄没放会删不掉）
    await new Promise(function (r) { setTimeout(r, 400) })
    try { rmSync(work, { recursive: true, force: true }) } catch (e) {}
  }
}

// ------------------------------------------------------------------ AI 提炼

const TEMPLATES = {
  handbook: {
    name: '深度知识手册',
    build: function (corpus, title, extra) {
      return '你是一位资深知识编辑。下面是一位博主多期视频的语音转写文稿，请把它们提炼成一本可出版的中文知识手册《' + title + '》。\n\n'
        + '要求：\n'
        + '1. 用 Markdown 输出，二级标题用 ##，三级用 ###。\n'
        + '2. 结构：核心框架总览 → 分主题深度拆解（每个主题：观点、论据、可操作方法）→ 关键案例与博主原话金句（用 > 引用）→ 常见误区与避坑 → 7 日可执行行动清单。\n'
        + '3. 去掉寒暄、引流、口头语和重复内容，只保留有信息量的部分。\n'
        + '4. 不要编造原文没有的数据；不确定的地方用「（原文未明确）」标注。\n'
        + '5. 全文 4000-8000 字。\n'
        + (extra ? ('\n额外要求：' + extra + '\n') : '')
        + '\n=== 文稿开始 ===\n' + corpus + '\n=== 文稿结束 ==='
    }
  },
  brief: {
    name: '一页速览',
    build: function (corpus, title, extra) {
      return '你是一位擅长信息密度的编辑。请把下面的博主文稿提炼成一页速览《' + title + '》。\n\n'
        + '要求：\n'
        + '1. Markdown 输出，二级标题用 ##。\n'
        + '2. 结构：## 3 分钟看懂核心结论（5-7 条要点）→ ## 10 条高密度金句（用 > 引用，保留博主原话风格）→ ## 一句话总结。\n'
        + '3. 极简，不展开论证，每条一句话讲透。\n'
        + '4. 不编造原文没有的内容。\n'
        + (extra ? ('\n额外要求：' + extra + '\n') : '')
        + '\n=== 文稿开始 ===\n' + corpus + '\n=== 文稿结束 ==='
    }
  },
  business: {
    name: '商业拆解',
    build: function (corpus, title, extra) {
      return '你是一位商业分析师。请基于下面的博主文稿，输出一份商业/方法论拆解报告《' + title + '》。\n\n'
        + '要求：\n'
        + '1. Markdown 输出，二级标题用 ##，三级用 ###。\n'
        + '2. 结构：底层逻辑（这套做法为什么成立）→ 盈利/增长模型（钱从哪来、怎么放大）→ 可复用公式（用清单或表格给出可套用的步骤）→ 风险与边界（什么条件下会失效）。\n'
        + '3. 尽量把博主的经验抽象成可迁移的框架，而不是复述案例。\n'
        + '4. 不编造数据。\n'
        + (extra ? ('\n额外要求：' + extra + '\n') : '')
        + '\n=== 文稿开始 ===\n' + corpus + '\n=== 文稿结束 ==='
    }
  }
}

export function listTemplates() {
  return Object.keys(TEMPLATES).map(function (k) { return { key: k, name: TEMPLATES[k].name } })
}

function normalizeBase(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '')
}

async function callLlm(opts) {
  const base = normalizeBase(opts.baseUrl)
  if (!base) throw new Error('没有配置 AI 模型的 Base URL')
  if (!opts.apiKey) throw new Error('没有配置 AI 模型的 API Key')
  const url = base + '/chat/completions'
  const body = {
    model: String(opts.model || 'deepseek-chat'),
    messages: opts.messages,
    temperature: Number(opts.temperature == null ? 0.3 : opts.temperature),
    max_tokens: Number(opts.maxTokens || 4096)
  }
  let r
  try {
    r = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + opts.apiKey
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Number(opts.timeoutMs || 120000))
    })
  } catch (e) {
    const msg = String((e && e.message) || e)
    throw new Error(/abort|timeout/i.test(msg) ? 'AI 接口超时（120 秒），可能是文稿太长或网络不稳，可以换「一页速览」模板再试' : ('连不上 AI 接口：' + msg))
  }
  const text = await r.text()
  if (!r.ok) {
    let hint = ''
    try {
      const j = JSON.parse(text)
      hint = (j.error && (j.error.message || j.error.code)) || ''
    } catch (e) {}
    throw new Error('AI 接口返回 ' + r.status + (hint ? ('：' + String(hint).slice(0, 160)) : ('：' + text.slice(0, 160))))
  }
  let j = null
  try { j = JSON.parse(text) } catch (e) { throw new Error('AI 返回的不是 JSON') }
  const content = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content
  if (!content) throw new Error('AI 返回内容为空')
  return String(content).trim()
}

function chunkText(text, size) {
  const t = String(text || '')
  const n = Math.max(2000, Number(size) || 18000)
  if (t.length <= n) return [t]
  const chunks = []
  let i = 0
  while (i < t.length) {
    let end = Math.min(t.length, i + n)
    // 尽量在段落边界切，避免句子被砍断
    if (end < t.length) {
      const para = t.lastIndexOf('\n\n', end)
      if (para > i + n * 0.5) end = para
    }
    chunks.push(t.slice(i, end))
    i = end
  }
  return chunks
}

/**
 * AI 提炼：短文一次出，长文自动分块 Map-Reduce。
 * llm: { baseUrl, apiKey, model }
 */
export async function synthesizeKnowledgeMarkdown(opts) {
  const o = opts || {}
  const corpus = String(o.corpusText || '').trim()
  if (!corpus) throw new Error('没有可提炼的文稿内容')
  const tplKey = TEMPLATES[o.template] ? o.template : 'handbook'
  const tpl = TEMPLATES[tplKey]
  const title = String(o.title || '知识手册')
  const llm = o.llm || {}
  // 脱敏模式：把硬规则追加进提示词，让 AI 改写时主动剔除博主身份与引流信息
  const anonRule = o.anonymize === true
    ? '\n\n【脱敏要求】严禁出现原博主昵称、账号名、微信号/联系方式、引流话术及原视频链接，请以中立专业的第三人称知识干货口吻改写，可直接用于二次创作参考。'
    : ''
  const extraPrompt = String(o.extraPrompt || '') + anonRule
  if (!normalizeBase(llm.baseUrl) || !llm.apiKey) {
    throw new Error('请先在设置中配置 AI 提炼模型，或切换为离线原文 PDF / Agent MCP 模式')
  }

  const CHUNK = 18000
  const THRESHOLD = 28000

  if (corpus.length <= THRESHOLD) {
    const md = await callLlm({
      baseUrl: llm.baseUrl, apiKey: llm.apiKey, model: llm.model,
      messages: [{ role: 'user', content: tpl.build(corpus, title, extraPrompt) }],
      maxTokens: 8000
    })
    return { markdown: md, chunks: 1, mode: 'single', template: tplKey }
  }

  const chunks = chunkText(corpus, CHUNK)
  const partials = []
  for (let i = 0; i < chunks.length; i++) {
    const part = await callLlm({
      baseUrl: llm.baseUrl, apiKey: llm.apiKey, model: llm.model,
      messages: [{
        role: 'user',
        content: '下面是一位博主多期视频转写文稿的第 ' + (i + 1) + '/' + chunks.length + ' 部分。请提炼出结构化要点（Markdown，二级标题用 ##），保留关键案例、数据、金句原话，去掉寒暄和重复。不要编造内容。\n\n=== 文稿 ===\n' + chunks[i]
      }],
      maxTokens: 3000
    })
    partials.push('### 分段 ' + (i + 1) + ' 要点\n\n' + part)
  }

  const merged = await callLlm({
    baseUrl: llm.baseUrl, apiKey: llm.apiKey, model: llm.model,
    messages: [{
      role: 'user',
      content: '下面是一本中文知识手册《' + title + '》的分段提炼结果。请把它们合并、去重、重新组织成一本完整的手册。\n\n'
        + '要求：\n1. Markdown 输出，二级标题 ##，三级 ###。\n'
        + '2. 结构：核心框架总览 → 分主题深度拆解 → 关键案例与金句（> 引用）→ 常见误区 → 7 日行动清单。\n'
        + '3. 合并重复观点，不要出现「分段 1」「分段 2」这类痕迹。\n'
        + '4. 全文 4000-9000 字。\n'
        + (extraPrompt ? ('5. 额外要求：' + extraPrompt + '\n') : '')
        + '\n=== 分段要点 ===\n' + partials.join('\n\n')
    }],
    maxTokens: 8000
  })

  return { markdown: merged, chunks: chunks.length, mode: 'map-reduce', template: tplKey, partials: partials }
}

/** 轻量连接测试：max_tokens=8，几乎不花钱 */
export async function testLlmConnection(opts) {
  const o = opts || {}
  const t0 = Date.now()
  try {
    const base = normalizeBase(o.baseUrl)
    if (!base) return { ok: false, latencyMs: 0, model: '', message: '没填 Base URL' }
    if (!o.apiKey) return { ok: false, latencyMs: 0, model: '', message: '没填 API Key' }
    const r = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + o.apiKey },
      body: JSON.stringify({
        model: String(o.model || 'deepseek-chat'),
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 8,
        temperature: 0
      }),
      signal: AbortSignal.timeout(20000)
    })
    const text = await r.text()
    const ms = Date.now() - t0
    if (!r.ok) {
      let hint = ''
      try { const j = JSON.parse(text); hint = (j.error && (j.error.message || j.error.code)) || '' } catch (e) {}
      return { ok: false, latencyMs: ms, model: String(o.model || ''), message: 'HTTP ' + r.status + (hint ? ('：' + String(hint).slice(0, 120)) : '') }
    }
    let j = null
    try { j = JSON.parse(text) } catch (e) {}
    if (!j) return { ok: false, latencyMs: ms, model: String(o.model || ''), message: '返回不是 JSON' }
    return { ok: true, latencyMs: ms, model: String(j.model || o.model || ''), message: '连接正常' }
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - t0, model: String(o.model || ''), message: String((e && e.message) || e).slice(0, 160) }
  }
}
