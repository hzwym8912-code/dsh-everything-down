#!/usr/bin/env node
/**
 * Everything down — MCP 2.0 Server（stdio）
 *
 * 给 Claude Code / Cursor / Codex / Antigravity / OpenClaw 这类支持 MCP 的客户端用。
 * 这一层只做"翻译"：所有活交给本机面板（默认 127.0.0.1:7788，可被 ED_PORT 覆盖）干，
 * 队列、去重、下载、转写都在面板里，不另起一套，避免两边抢同一个任务文件。
 *
 * 协议：JSON-RPC 2.0，逐行分隔（MCP stdio transport）。
 * stdout 只能输出协议消息，日志一律走 stderr。
 *
 * 15 个工具：
 *   既有 9 个：ed_panel / ed_parse / ed_download / ed_batch / ed_tasks / ed_author / ed_gallery / ed_gallery_download / ed_settings
 *   新增 6 个：ed_collect / ed_shop / ed_transcribe / ed_transcript / ed_library / ed_health
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8'))
const VERSION = String(PKG.version || '0.0.0')
const PANEL_SCRIPT = join(HERE, 'panel.js')

// 面板端口：显式指定（ED_PORT / ED_MCP_PORT_BASE）就只在那一带找，避免误连到 DSH 宿主的面板；
// 都没设才从 7788 起找（和插件默认一致）。
const EXPLICIT_PORT = Number(process.env.ED_MCP_PORT_BASE || process.env.ED_PORT || 0)
const PORT_BASE = EXPLICIT_PORT || 7788
const PORTS = []
for (let p = PORT_BASE; p <= PORT_BASE + 12; p++) PORTS.push(p)

let panelUrl = ''
let starting = null
let panelChild = null

// 自己拉起来的面板 pid 记在临时目录，便于测试/CI 精确回收（不按端口杀进程）
const PANEL_PID_FILE = join(tmpdir(), 'everything-down-mcp-panel.pid')

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms) }) }
function log(msg) { try { process.stderr.write('[everything-down-mcp] ' + msg + '\n') } catch (e) {} }

async function pingPort(port) {
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(function () { ctrl.abort() }, 700)
    const r = await fetch('http://127.0.0.1:' + port + '/api/ping', { signal: ctrl.signal })
    clearTimeout(timer)
    if (!r.ok) return false
    const j = await r.json()
    return !!j && j.app === 'everything-down'
  } catch (e) {
    return false
  }
}

async function findPanel() {
  for (const p of PORTS) {
    if (await pingPort(p)) return 'http://127.0.0.1:' + p
  }
  return ''
}

/** 有面板就复用；没有就自己拉一个（独立任务文件，免得和 DSH 面板互相覆盖） */
async function ensurePanel() {
  if (panelUrl) return panelUrl
  if (starting) return starting
  starting = (async function () {
    const found = await findPanel()
    if (found) {
      panelUrl = found
      log('reuse panel ' + found)
      return found
    }
    log('starting panel on ' + PORTS[0] + ' …')
    const child = spawn(process.execPath, [PANEL_SCRIPT, String(PORTS[0])], {
      detached: true,
      stdio: 'ignore',
      env: Object.assign({}, process.env, {
        // 父进程指定了测试后缀就用它的，否则用 -mcp 与真实数据隔离
        ED_TASKS_SUFFIX: process.env.ED_TASKS_SUFFIX || '-mcp'
      })
    })
    panelChild = child
    try { writeFileSync(PANEL_PID_FILE, String(child.pid || ''), 'utf8') } catch (e) {}
    child.unref()
    for (let i = 0; i < 60; i++) {
      await sleep(500)
      const hit = await findPanel()
      if (hit) {
        panelUrl = hit
        log('panel ready ' + hit)
        return hit
      }
    }
    throw new Error('面板没起来，可能端口都被占用了')
  })().finally(function () { starting = null })
  return starting
}

// 测试/CI 场景：ED_MCP_KILL_PANEL_ON_EXIT=1 时，退出前把自己拉起来的面板关掉，不留孤儿
function killOwnPanel() {
  if (process.env.ED_MCP_KILL_PANEL_ON_EXIT !== '1') return
  if (!panelChild || panelChild.killed) return
  try { panelChild.kill() } catch (e) {}
  panelChild = null
  try { unlinkSync(PANEL_PID_FILE) } catch (e) {}
}
process.on('exit', killOwnPanel)
process.on('SIGTERM', function () { killOwnPanel(); process.exit(0) })
process.on('SIGINT', function () { killOwnPanel(); process.exit(0) })

async function api(path, opts) {
  const base = await ensurePanel()
  const init = Object.assign({ cache: 'no-store' }, opts || {})
  if (init.body && typeof init.body !== 'string') {
    init.body = JSON.stringify(init.body)
    init.headers = Object.assign({ 'content-type': 'application/json' }, init.headers || {})
  }
  const r = await fetch(base + path, init)
  const text = await r.text()
  try { return JSON.parse(text) } catch (e) { return { ok: false, message: text.slice(0, 300) } }
}

/** 拿纯文本响应（分镜表 / SRT / TXT / Markdown 导出都是 text 不是 JSON） */
async function apiRaw(path) {
  const base = await ensurePanel()
  const r = await fetch(base + path, { cache: 'no-store' })
  const text = await r.text()
  return { ok: r.ok, status: r.status, text: text }
}

// ------------------------------------------------------------------ 小工具

function fmtBytes(n) {
  const v = Number(n) || 0
  if (v < 1024) return v + ' B'
  if (v < 1048576) return (v / 1024).toFixed(1) + ' KB'
  if (v < 1073741824) return (v / 1048576).toFixed(1) + ' MB'
  return (v / 1073741824).toFixed(2) + ' GB'
}

/** 摘要 + 紧凑 JSON 数据块，便于 Agent 既看人话又拿结构化数据 */
function withJson(summary, data) {
  if (!data) return summary
  let json = ''
  try { json = JSON.stringify(data) } catch (e) { json = '' }
  if (!json) return summary
  return summary + '\n\n```json\n' + json + '\n```'
}

/** 轮询任务直到 done / error / cancelled */
async function waitTask(id, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 180000)
  let last = null
  while (Date.now() < deadline) {
    const st = await api('/api/state')
    const t = (st.tasks || []).find(function (x) { return x.id === id })
    if (t) {
      last = t
      if (t.status === 'done' || t.status === 'error' || t.status === 'cancelled') return t
    }
    await sleep(1500)
  }
  return last
}

/** 轮询文稿直到有内容 */
async function waitTranscript(id, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 180000)
  let lastErr = ''
  while (Date.now() < deadline) {
    const r = await api('/api/transcript?id=' + encodeURIComponent(id))
    if (r && r.ok && r.transcript) return r.transcript
    lastErr = (r && r.message) || ''
    await sleep(2000)
  }
  return { error: lastErr || '等待超时' }
}

// ------------------------------------------------------------------ 既有 9 个工具

async function toolPanel() {
  const url = await ensurePanel()
  return { text: '面板地址：' + url + '\n完整工作台用浏览器打开这个地址即可；MCP 只是遥控器，队列和下载都在面板里。' }
}

async function toolParse(args) {
  const url = String(args.url || '').trim()
  if (!url) throw new Error('要传 url')
  const r = await api('/api/parse', { method: 'POST', body: { url: url } })
  if (!r.ok) {
    const hint = /没有找到视频流|no-media/.test(String(r.note || '')) ? '\n如果是图文（图集）作品，改用 ed_gallery 试试。' : ''
    return { text: '解析失败：' + (r.note || '未知原因') + hint, error: true }
  }
  const line = '《' + (r.title || '未命名') + '》' + (r.platform ? ' · ' + r.platform : '') +
    (r.duration ? ' · ' + r.duration + ' 秒' : '') + (r.note ? '\n' + r.note : '')
  return {
    text: withJson(line + '\n要下载就调 ed_download。', {
      platform: r.platform, title: r.title, duration: r.duration, thumbnail: r.thumbnail || ''
    }),
    data: r
  }
}

async function toolDownload(args) {
  const url = String(args.url || '').trim()
  if (!url) throw new Error('要传 url')
  const body = { url: url }
  if (args.filename) body.filename = String(args.filename).replace(/\.mp4$/i, '')
  const r = await api('/api/download', { method: 'POST', body: body })
  if (!r.ok) return { text: '入队失败：' + (r.message || ''), error: true }
  return {
    text: withJson('已入队：' + (r.task.title || r.task.url) + '\n任务 id：' + r.task.id + '\n用 ed_tasks 查进度。', { taskId: r.task.id }),
    data: r.task
  }
}

async function toolBatch(args) {
  const text = String(args.text || args.url || '').trim()
  if (!text) throw new Error('要传 text（可多行链接）')
  const r = await api('/api/batch', { method: 'POST', body: { text: text } })
  if (!r.ok) return { text: '入队失败：' + (r.message || ''), error: true }
  const dup = Number(r.dup) || 0
  return {
    text: withJson(
      '已入队 ' + r.count + ' 条' + (dup ? '，跳过重复 ' + dup + ' 条' : '') + '，用 ed_tasks 查进度。',
      { count: r.count, dup: dup, ids: Array.isArray(r.ids) ? r.ids : [] }
    ),
    data: r
  }
}

async function toolTasks(args) {
  const action = String(args.action || 'list')

  if (action === 'list') {
    const st = await api('/api/state')
    const all = st.tasks || []
    const list = all.slice(0, 30)
    const lines = list.map(function (t) {
      const pct = t.total ? Math.round(t.got / t.total * 100) : (t.status === 'done' ? 100 : 0)
      return '[' + t.status + '] ' + String(t.title || t.url).slice(0, 40) + ' · ' + pct + '%' +
        (t.error ? ' — ' + t.error : '')
    })
    const run = all.filter(function (t) { return t.status === 'running' || t.status === 'pending' || t.status === 'parsing' }).length
    return {
      text: '共 ' + all.length + ' 条（进行中 ' + run + '，显示最近 ' + list.length + '）\n' + lines.join('\n'),
      data: { total: all.length, running: run, tasks: list.map(function (t) {
        return { id: t.id, status: t.status, title: t.title, pct: t.total ? Math.round(t.got / t.total * 100) : (t.status === 'done' ? 100 : 0) }
      }) }
    }
  }

  if (action === 'retry_all') {
    const r = await api('/api/tasks/retry-all', { method: 'POST', body: { scope: args.scope || 'all' } })
    if (!r.ok) return { text: '重试失败：' + (r.message || ''), error: true }
    return { text: '已重新排队 ' + r.count + ' 条失败任务。', data: { count: r.count } }
  }

  if (action === 'clear') {
    const r = await api('/api/tasks/clear', { method: 'POST', body: { scope: args.scope || 'all' } })
    if (!r.ok) return { text: '清空失败：' + (r.message || ''), error: true }
    return { text: '已清空已结束的任务。', data: { remaining: (r.tasks || []).length } }
  }

  const id = String(args.id || '').trim()
  if (!id) throw new Error('这个操作要传 id')
  if (['retry', 'cancel', 'remove', 'open'].indexOf(action) < 0) {
    throw new Error('不支持的操作：' + action + '（可用 list / retry / cancel / remove / open / retry_all / clear）')
  }
  const r = await api('/api/task', { method: 'POST', body: { id: id, action: action } })
  return {
    text: r.ok ? ('已' + action + '：' + (r.message || (r.task && r.task.title) || id)) : ('操作失败：' + (r.message || '')),
    error: !r.ok,
    data: r.ok ? { id: id, action: action } : undefined
  }
}

async function authorResolve(url) {
  const start = await api('/api/author', { method: 'POST', body: { url: url } })
  if (!start.ok) throw new Error(start.message || '提交解析失败')
  let job = null
  for (let i = 0; i < 200; i++) {
    await sleep(1500)
    const r = await api('/api/author?id=' + encodeURIComponent(start.id) + '&meta=1')
    if (!r.ok) throw new Error(r.message || '解析中断')
    job = r.job
    if (job.status !== 'running') break
  }
  if (!job) throw new Error('没拿到解析结果')
  if (job.status === 'error') throw new Error(job.error || '解析失败')
  const full = await api('/api/author?id=' + encodeURIComponent(start.id))
  return { id: start.id, job: job, videos: (full.job && full.job.videos) || [] }
}

/** 作者作品筛选 + 排序：关键词 / 最短时长 / 点赞或时长优先 */
function filterAuthorVideos(videos, args) {
  const a = args || {}
  let list = (videos || []).slice()
  const kw = String(a.keyword || '').trim()
  if (kw) list = list.filter(function (v) { return String(v.title || '').indexOf(kw) >= 0 })
  const minD = Number(a.minDuration) || 0
  if (minD > 0) list = list.filter(function (v) { return (Number(v.duration) || 0) >= minD })
  const sort = String(a.sort || 'default')
  if (sort === 'likes') {
    list.sort(function (x, y) { return (Number(y.likes) || 0) - (Number(x.likes) || 0) })
  } else if (sort === 'duration') {
    list.sort(function (x, y) { return (Number(y.duration) || 0) - (Number(x.duration) || 0) })
  }
  return list
}

function modeOf(args) {
  const m = String((args && args.mode) || '')
  if (m === 'video' || m === 'video_transcribe' || m === 'transcript_only') return m
  if (args && args.transcribe === true) return 'video_transcribe'
  return ''
}

async function toolAuthor(args) {
  const url = String(args.url || '').trim()
  if (!url) throw new Error('要传作者主页 url')
  const got = await authorResolve(url)
  const a = got.job.author || {}
  const videos = filterAuthorVideos(got.videos, args)
  const head = '《' + (a.nickname || '作者') + '》主页 ' + (a.awemeCount || got.videos.length) + ' 条，筛出 ' + videos.length + ' 条' +
    (String(args.keyword || '').trim() ? '（关键词「' + args.keyword + '」）' : '') +
    (got.job.loggedIn ? '' : '（未登录，只有前几条；让用户在面板点「登录抖音」扫码）')

  if (String(args.action || 'list') !== 'download') {
    const sample = videos.slice(0, 20).map(function (v, i) {
      return (i + 1) + '. ' + String(v.title || '无标题').slice(0, 36) +
        (v.likes ? ' · 🔥' + v.likes : '') + (v.duration ? ' · ' + v.duration + 's' : '') +
        (v.hasTranscript ? ' · ✓已转写' : '')
    })
    return {
      text: head + '\n' + sample.join('\n'),
      data: { author: a.nickname || '', total: videos.length, videos: videos.slice(0, 20).map(function (v) {
        return { id: v.id, title: v.title, duration: v.duration, likes: v.likes || 0, hasTranscript: !!v.hasTranscript,
          downloaded: !!v.downloaded, images: (v.imageUrls || []).length }
      }) }
    }
  }

  const limit = Number(args.limit || 0)
  const ids = limit > 0 ? videos.slice(0, limit).map(function (v) { return v.id }) : videos.map(function (v) { return v.id })
  const mode = modeOf(args)
  const r = await api('/api/author/download', { method: 'POST', body: { id: got.id, ids: ids, mode: mode } })
  if (!r.ok) return { text: '入队失败：' + (r.message || ''), error: true }
  return {
    text: withJson(
      head + '\n已排入下载 ' + r.queued + ' 条' +
      (r.mode ? '（模式 ' + r.mode + '）' : '') +
      (r.galleries ? '，图文保存 ' + r.galleries + ' 组' : '') +
      (r.dup ? '，跳过重复 ' + r.dup + ' 条' : '') +
      (r.skipped ? '，跳过 ' + r.skipped + ' 条' : '') + '\n用 ed_tasks 查进度。',
      { queued: r.queued, galleries: r.galleries || 0, dup: r.dup || 0, skipped: r.skipped || 0, mode: r.mode || '' }
    ),
    data: r
  }
}

async function toolGallery(args) {
  const url = String(args.url || '').trim()
  if (!url) throw new Error('要传图文链接 url')
  const r = await api('/api/gallery', { method: 'POST', body: { url: url } })
  if (!r.ok) return { text: '解析失败：' + (r.message || ''), error: true }
  const head = '《' + String(r.title || '图文').slice(0, 40) + '》' + r.platform + ' · ' + r.images.length + ' 张'
  const urls = r.images.slice(0, 10).map(function (x, i) { return (i + 1) + '. ' + x.url })
  return {
    text: head + '\n' + urls.join('\n') + (r.images.length > 10 ? '\n…' : '') +
      '\n要保存用 ed_gallery_download（images 传这些 url），或直接用 ed_collect 一步到位。',
    data: { platform: r.platform, title: r.title, count: r.images.length }
  }
}

async function toolGalleryDownload(args) {
  const images = Array.isArray(args.images) ? args.images.filter(function (u) { return typeof u === 'string' }) : []
  if (!images.length) throw new Error('要传 images（图片 URL 数组）')
  const body = {
    url: String(args.url || ''),
    platform: String(args.platform || 'douyin'),
    title: String(args.title || '图文'),
    images: images
  }
  const r = await api('/api/gallery/download', { method: 'POST', body: body })
  if (!r.ok) return { text: '保存失败：' + (r.message || ''), error: true }
  return {
    text: withJson('已保存 ' + r.saved + ' 张' + (r.failed ? '，失败 ' + r.failed + ' 张' : '') + '\n目录：' + r.dir,
      { dir: r.dir, saved: r.saved, failed: r.failed }),
    data: r
  }
}

async function toolSettings(args) {
  if (args.set && typeof args.set === 'object') {
    const r = await api('/api/settings', { method: 'POST', body: args.set })
    if (!r.ok) return { text: '保存失败：' + (r.message || ''), error: true }
    const s = r.settings || {}
    return {
      text: '已保存。当前关键设置：保存目录 ' + (s.saveDir || '') + ' · 并发 ' + (s.concurrency || '') + ' · 打开方式 ' + (s.openWith || 'default'),
      data: { saveDir: s.saveDir, concurrency: s.concurrency, openWith: s.openWith }
    }
  }
  const r = await api('/api/settings')
  const s = r.settings || {}
  return {
    text: '保存目录：' + (s.saveDir || '') + '\n按平台分文件夹：' + !!s.byPlatform + '\n并发：' + (s.concurrency || '') +
      '\n打开方式：' + (s.openWith || 'default') + '\n下载后自动转写：' + !!(s.transcribe && s.transcribe.enabled) +
      '\n（要改就调 ed_settings 带 set，例如 {"set":{"concurrency":4}}）',
    data: {
      saveDir: s.saveDir, byPlatform: !!s.byPlatform, concurrency: s.concurrency,
      openWith: s.openWith || 'default', autoTranscribe: !!(s.transcribe && s.transcribe.enabled)
    }
  }
}

// ------------------------------------------------------------------ 新增 6 个工具

async function toolCollect(args) {
  const raw = String(args.url || '').trim()
  if (!raw) throw new Error('要传 url（链接或整段分享文案）')
  const doWait = args.wait !== false
  const mode = modeOf(args)
  // transcript_only / video_transcribe 都要转写
  const wantTranscript = args.transcribe === true || mode === 'video_transcribe' || mode === 'transcript_only'
  const limit = Math.max(1, Math.min(200, Number(args.limit) || 5))

  const insp = await api('/api/inspect', { method: 'POST', body: { text: raw } })
  const kind = String((insp && insp.kind) || 'video')
  const platform = String((insp && insp.platform) || '')

  // 电商商品：解析 + 全量保存原图/视频
  if (kind === 'shop') {
    const p = await api('/api/shop/parse', { method: 'POST', body: { url: raw } })
    if (!p.ok) return { text: '商品解析失败：' + (p.message || ''), error: true }
    if (!p.images.length && !p.videos.length) {
      return { text: '《' + p.title + '》没抓到图和视频（可能要登录，或链接不是商品详情页）。', error: true }
    }
    const d = await api('/api/shop/download', {
      method: 'POST', body: { title: p.title, images: p.images, videos: p.videos }
    })
    if (!d.ok) return { text: '商品保存失败：' + (d.message || ''), error: true }
    return {
      text: withJson(
        '《' + p.title + '》' + p.platform + ' 商品\n保存 ' + d.saved + ' 个（失败 ' + d.failed + '）\n目录：' + d.dir,
        { kind: 'shop', platform: p.platform, title: p.title, dir: d.dir, saved: d.saved, failed: d.failed,
          images: p.images.length, videos: p.videos.length }
      ),
      data: d
    }
  }

  // 图文图集：解析 + 全量保存原图
  if (kind === 'gallery') {
    const g = await api('/api/gallery', { method: 'POST', body: { url: raw } })
    if (!g.ok) return { text: '图文解析失败：' + (g.message || ''), error: true }
    const d = await api('/api/gallery/download', {
      method: 'POST',
      body: { url: raw, platform: g.platform, title: g.title, images: g.images.map(function (x) { return x.url }) }
    })
    if (!d.ok) return { text: '图文保存失败：' + (d.message || ''), error: true }
    return {
      text: withJson(
        '《' + String(g.title || '图文').slice(0, 40) + '》' + g.platform + ' 图文\n保存 ' + d.saved + ' 张（失败 ' + d.failed + '）\n目录：' + d.dir,
        { kind: 'gallery', platform: g.platform, title: g.title, dir: d.dir, saved: d.saved, failed: d.failed, images: g.images.length }
      ),
      data: d
    }
  }

  // 作者主页：只下前 limit 条，防止 Agent 误下一千条
  if (kind === 'author') {
    const got = await authorResolve(raw)
    const a = got.job.author || {}
    const authorLimit = Math.max(1, Math.min(200, Number(args.limit) || 10))
    const filtered = filterAuthorVideos(got.videos, args)
    const vids = filtered.slice(0, authorLimit)
    if (!vids.length) return { text: '作者主页没有符合条件的作品（可能要登录抖音，或关键词/时长筛得太严）。', error: true }
    const r = await api('/api/author/download', {
      method: 'POST', body: { id: got.id, ids: vids.map(function (v) { return v.id }), mode: mode }
    })
    if (!r.ok) return { text: '作者批量下载失败：' + (r.message || ''), error: true }
    return {
      text: withJson(
        '《' + (a.nickname || '作者') + '》共 ' + got.videos.length + ' 条，筛出 ' + filtered.length + ' 条，下载前 ' + vids.length + ' 条' +
        (mode ? '（模式 ' + mode + (mode === 'transcript_only' ? '，转写成功后自动删原片' : '') + '）' : '') +
        '\n已排入 ' + r.queued + ' 条' +
        (r.galleries ? '，图文 ' + r.galleries + ' 组' : '') + (r.dup ? '，重复跳过 ' + r.dup : '') +
        '\n用 ed_tasks 查进度；要全量请到面板「作者主页」里勾选。',
        { kind: 'author', author: a.nickname || '', queued: r.queued, galleries: r.galleries || 0, dup: r.dup || 0, limit: vids.length, mode: mode }
      ),
      data: r
    }
  }

  // 多条链接：批量入队（默认不阻塞等全部，交给队列慢慢跑）
  if (kind === 'batch') {
    const r = await api('/api/batch', { method: 'POST', body: { text: raw, mode: mode } })
    if (!r.ok) return { text: '批量入队失败：' + (r.message || ''), error: true }
    return {
      text: withJson(
        '识别到 ' + (insp.count || 0) + ' 条链接，已入队 ' + r.count + ' 条' + (r.dup ? '，跳过重复 ' + r.dup : '') +
        '\n用 ed_tasks 查进度。',
        { kind: 'batch', count: r.count, dup: r.dup || 0, ids: Array.isArray(r.ids) ? r.ids : [] }
      ),
      data: r
    }
  }

  // 单条视频：入队 → 可选等待 → 可选转写
  const body = { url: raw, mode: mode }
  if (args.filename) body.filename = String(args.filename).replace(/\.mp4$/i, '')
  const dr = await api('/api/download', { method: 'POST', body: body })
  if (!dr.ok) return { text: '入队失败：' + (dr.message || ''), error: true }
  const taskId = dr.task.id

  if (!doWait) {
    return {
      text: withJson('已入队「' + (dr.task.title || '未命名') + '」，任务 id：' + taskId + '\n用 ed_tasks 查进度，下完再调 ed_transcribe 提取文案。',
        { kind: 'video', taskId: taskId, status: 'queued' }),
      data: { taskId: taskId }
    }
  }

  const t = await waitTask(taskId, 180000)
  if (!t) {
    return {
      text: withJson('任务 ' + taskId + ' 超过 180 秒还没结束，继续在后台跑。用 ed_tasks 查进度。',
        { kind: 'video', taskId: taskId, status: 'timeout' })
    }
  }
  if (t.status !== 'done') {
    return {
      text: withJson('下载' + (t.status === 'error' ? '失败' : '已取消') + '：' + (t.title || taskId) +
        (t.error ? '\n原因：' + t.error : ''),
        { kind: 'video', taskId: taskId, status: t.status, error: t.error || '' }),
      error: t.status === 'error'
    }
  }

  const bundle = {
    kind: 'video', taskId: taskId, platform: t.platform || platform, title: t.title || '',
    file: t.file || '', thumb: t.thumbnail || '', duration: Number(t.duration) || 0,
    bytes: Number(t.got) || 0, status: 'done'
  }
  let extra = ''

  if (wantTranscript) {
    const tr = await api('/api/transcribe', { method: 'POST', body: { id: taskId } })
    if (!tr.ok) {
      extra = '\n（转写没启动：' + (tr.message || '') + '）'
    } else {
      const doc = await waitTranscript(taskId, 180000)
      if (doc && !doc.error) {
        bundle.transcriptText = String(doc.text || '').slice(0, 2000)
        bundle.transcriptChars = Number(doc.chars) || String(doc.text || '').length
        bundle.transcriptSegmentsCount = (doc.segments || []).length
        extra = '\n已提取文案 ' + bundle.transcriptChars + ' 字 / ' + bundle.transcriptSegmentsCount + ' 段（要完整分镜表调 ed_transcript）'
      } else {
        extra = '\n（转写等待超时或未配置语音服务）'
      }
    }
  }

  return {
    text: withJson(
      '下好了：《' + (bundle.title || '未命名') + '》' + (bundle.platform ? ' · ' + bundle.platform : '') +
      (bundle.duration ? ' · ' + bundle.duration + ' 秒' : '') + ' · ' + fmtBytes(bundle.bytes) +
      '\n文件：' + bundle.file + extra,
      bundle
    ),
    data: bundle
  }
}

async function toolShop(args) {
  const raw = String(args.url || '').trim()
  if (!raw) throw new Error('要传 url（淘宝/天猫/京东/拼多多链接或口令）')
  const action = String(args.action || 'parse')
  const includeVideos = args.includeVideos !== false
  const p = await api('/api/shop/parse', { method: 'POST', body: { url: raw } })
  if (!p.ok) return { text: '商品解析失败：' + (p.message || ''), error: true }

  if (action !== 'download') {
    const head = '《' + String(p.title || '商品').slice(0, 50) + '》' + p.platform +
      '\n图片 ' + p.images.length + ' 张，视频 ' + p.videos.length + ' 个'
    const preview = p.images.slice(0, 5).map(function (x, i) { return (i + 1) + '. ' + x.url })
    return {
      text: withJson(head + '\n' + preview.join('\n') + (p.images.length > 5 ? '\n…' : '') +
        '\n要保存调 ed_shop 带 action="download"。',
        { platform: p.platform, title: p.title, images: p.images.length, videos: p.videos.length, url: p.url || '' }),
      data: { platform: p.platform, title: p.title, images: p.images.length, videos: p.videos.length }
    }
  }

  const maxImages = Number(args.maxImages) || 0
  const images = maxImages > 0 ? p.images.slice(0, maxImages) : p.images
  const videos = includeVideos ? p.videos : []
  if (!images.length && !videos.length) return { text: '没有可保存的内容。', error: true }

  const d = await api('/api/shop/download', {
    method: 'POST', body: { title: p.title, images: images, videos: videos }
  })
  if (!d.ok) return { text: '保存失败：' + (d.message || ''), error: true }
  return {
    text: withJson(
      '《' + String(p.title || '商品').slice(0, 50) + '》保存完成\n成功 ' + d.saved + ' 个，失败 ' + d.failed + ' 个\n目录：' + d.dir,
      { dir: d.dir, saved: d.saved, failed: d.failed, images: images.length, videos: videos.length }
    ),
    data: d
  }
}

async function toolTranscribe(args) {
  const id = String(args.id || '').trim()
  if (!id) throw new Error('要传 id（队列任务 id 或素材库 id）')
  const doWait = args.wait !== false

  // 先当作队列任务；不在队列就回退到素材库（历史素材也能一键转写）
  let r = await api('/api/transcribe', { method: 'POST', body: { id: id } })
  let via = 'queue'
  if (!r.ok) {
    const r2 = await api('/api/library/transcribe', { method: 'POST', body: { id: id } })
    if (!r2.ok) {
      return { text: '转写没启动：' + (r2.message || r.message || ''), error: true }
    }
    r = r2
    via = 'library'
  }

  if (!doWait) {
    return { text: '已开始提取文案（' + via + '），完成后再调 ed_transcript 读结果。', data: { id: id, via: via } }
  }

  const doc = await waitTranscript(id, 180000)
  if (doc && !doc.error) {
    const chars = Number(doc.chars) || String(doc.text || '').length
    const segs = (doc.segments || []).length
    return {
      text: withJson(
        '文案提取完成：' + chars + ' 字' + (segs ? ' / ' + segs + ' 段（带时间码）' : '（无时间码）') +
        '\n要完整文稿调 ed_transcript（format=markdown 出分镜表）。\n\n' + String(doc.text || '').slice(0, 600),
        { id: id, chars: chars, segments: segs }
      ),
      data: { id: id, chars: chars, segments: segs }
    }
  }
  return { text: '文案还在提取（或没配语音服务）。稍后再调 ed_transcript 读，参数 id=' + id, error: true }
}

async function toolTranscript(args) {
  const id = String(args.id || '').trim()
  if (!id) throw new Error('要传 id')
  const format = String(args.format || 'markdown').toLowerCase()
  const enc = encodeURIComponent(id)

  if (format === 'json') {
    const r = await api('/api/transcript?id=' + enc)
    if (!r.ok) return { text: '还没有文稿：' + (r.message || ''), error: true }
    const d = r.transcript || {}
    return {
      text: withJson('《' + (d.title || '文稿') + '》' + (Number(d.chars) || 0) + ' 字 / ' + ((d.segments || []).length) + ' 段',
        {
          id: id,
          title: d.title || '',
          chars: Number(d.chars) || String(d.text || '').length,
          seconds: Number(d.seconds) || 0,
          provider: d.provider || '',
          text: String(d.text || ''),
          segments: Array.isArray(d.segments) ? d.segments : []
        }),
      data: d
    }
  }

  const suffix = format === 'srt' ? 'srt' : (format === 'text' || format === 'txt' ? 'txt' : 'md')
  const r = await apiRaw('/api/transcript/' + suffix + '?id=' + enc)
  if (!r.ok) return { text: '还没有文稿（先调 ed_transcribe 提取）。', error: true }
  const body = String(r.text || '')
  return {
    text: '```' + (suffix === 'md' ? 'markdown' : (suffix === 'srt' ? 'srt' : 'text')) + '\n' + body + '\n```',
    data: { id: id, format: suffix, chars: body.length }
  }
}

async function toolLibrary(args) {
  const action = String(args.action || 'list')

  if (action === 'set_category') {
    const id = String(args.id || '').trim()
    if (!id) throw new Error('set_category 要传 id')
    const r = await api('/api/library/category', { method: 'POST', body: { id: id, category: String(args.category || '') } })
    if (!r.ok) return { text: '设置分类失败：' + (r.message || ''), error: true }
    return { text: '已把素材 ' + id + ' 归到「' + (args.category || '未分类') + '」。', data: { id: id, category: args.category || '' } }
  }

  if (action === 'export_md') {
    const r = await apiRaw('/api/library/export?format=md')
    if (!r.ok) return { text: '导出失败。', error: true }
    return { text: '```markdown\n' + String(r.text || '') + '\n```', data: { chars: String(r.text || '').length } }
  }

  const lib = await api('/api/library')
  let items = lib.items || []
  const q = String(args.q || '').trim().toLowerCase()
  const platform = String(args.platform || '').trim().toLowerCase()
  const category = String(args.category || '').trim()
  const hasTr = args.hasTranscript === true
  if (q) {
    items = items.filter(function (x) {
      return String(x.title || '').toLowerCase().indexOf(q) >= 0 ||
        String(x.authorName || '').toLowerCase().indexOf(q) >= 0
    })
  }
  if (platform) items = items.filter(function (x) { return String(x.platform || '').toLowerCase() === platform })
  if (category) items = items.filter(function (x) { return String(x.category || '') === category })
  if (hasTr) items = items.filter(function (x) { return !!x.hasTranscript })

  const limit = Math.max(1, Math.min(100, Number(args.limit) || 20))
  const total = items.length
  const page = items.slice(0, limit)
  const lines = page.map(function (x, i) {
    return (i + 1) + '. [' + (x.platform || '?') + '] ' + String(x.title || '未命名').slice(0, 40) +
      (x.hasTranscript ? ' · 有文稿(' + x.transcriptChars + '字)' : '') +
      (x.category ? ' · ' + x.category : '') +
      '\n   id=' + x.id + (x.exists === false ? '（本地文件已不在）' : '')
  })
  const head = '素材库共 ' + total + ' 条' + (total > page.length ? '，显示前 ' + page.length : '') +
    (q || platform || category || hasTr ? '（已筛选）' : '')
  return {
    text: head + '\n' + lines.join('\n') +
      '\n\n要转写某条：ed_transcribe {id}；要导清单：ed_library {action:"export_md"}。',
    data: { total: total, items: page.map(function (x) {
      return { id: x.id, title: x.title, platform: x.platform, category: x.category || '', hasTranscript: !!x.hasTranscript,
        transcriptChars: x.transcriptChars || 0, exists: x.exists !== false, file: x.file || '' }
    }) }
  }
}

async function toolSetup(args) {
  const body = { force: args.force === true }
  if (Array.isArray(args.targets) && args.targets.length) {
    body.targets = args.targets.filter(function (t) { return t === 'ffmpeg' || t === 'yt-dlp' })
  }
  const r = await api('/api/env/setup', { method: 'POST', body: body })
  if (!r || !r.ok) return { text: '启动补齐失败：' + ((r && r.message) || '未知原因'), error: true }

  // 流式下载可能几分钟：轮询状态，最多等 8 分钟；超时就交回给 Agent，不留假成功
  const deadline = Date.now() + 8 * 60 * 1000
  let st = r.setup || { running: true, items: {} }
  let lastMsg = ''
  while (Date.now() < deadline) {
    await sleep(1500)
    const s = await api('/api/env/setup/status')
    if (s && s.ok && s.setup) {
      st = s.setup
      const msg = String(st.message || '')
      if (msg && msg !== lastMsg) { lastMsg = msg; log('setup: ' + msg) }
      if (!st.running) break
    }
  }
  if (st.running) return { text: '补齐还在后台跑（超过 8 分钟）。稍后再调 ed_health 看结果，或重试一次。', error: true, data: st }

  const lines = []
  for (const k of ['ffmpeg', 'yt-dlp']) {
    const it = (st.items || {})[k] || {}
    const done = it.status === 'ready'
    lines.push((done ? '✓ ' : '✗ ') + k + '：' + (done
      ? (it.path + (it.version ? ' · ' + it.version : ''))
      : (it.error || it.message || '未完成')))
  }
  const env = (await api('/api/env')) || {}
  const tail = st.error ? ('\n\n' + st.error) : '\n\n依赖已补齐，可立即使用（无需重启面板）。'
  return {
    text: '一键补齐结果：\n' + lines.join('\n') + tail + '\n\n接着用 ed_collect / ed_author 继续即可。',
    error: !!st.error,
    data: {
      setup: st,
      env: (env.env || []).map(function (e) { return { key: e.key, name: e.name, ok: !!e.ok, version: e.version || '' } })
    }
  }
}

async function toolHealth() {
  const env = await api('/api/env')
  const author = await api('/api/author/state')
  const shop = await api('/api/shop/state')
  const net = await api('/api/net')
  const tmp = await api('/api/tmp/info')
  const state = await api('/api/state')

  const envList = env.env || []
  const standalone = env.standalone === true
  const fail = envList.filter(function (e) { return !e.ok })
  const active = (state.tasks || []).filter(function (t) {
    return t.status === 'running' || t.status === 'pending' || t.status === 'parsing'
  }).length

  const lines = []
  lines.push('环境：' + (fail.length ? (fail.length + ' 项缺失 — ' + fail.map(function (e) { return e.name }).join('、')) : '全部就绪'))
  for (const f of fail) lines.push('  ⚠ ' + f.name + '：' + (f.install || ''))
  lines.push('抖音登录：' + (author.loggedIn ? '已登录' : (author.known ? '未登录（作者主页只能抓前几条）' : '未检测（浏览器没开）')))
  const tb = !!shop.taobao
  const pd = !!shop.pdd
  lines.push('网购登录：淘宝 ' + (tb ? '已登录' : '未登录') + ' · 拼多多 ' + (pd ? '已登录' : '未登录') + '（京东免登录）')
  lines.push('境外网络：' + (net.ok ? '可访问' + (net.ms ? '（' + net.ms + 'ms）' : '') : '连不上（YouTube/TikTok/X/IG/FB 需要先开代理）'))
  lines.push('临时缓存：' + (tmp.files || 0) + ' 个文件 · ' + fmtBytes(tmp.bytes || 0))
  lines.push('下载队列：进行中 ' + active + ' 条')

  // 顺带看一眼新版本（静默容错：断网或旧面板都不影响体检结论）
  let upd = null
  try { upd = await api('/api/update/check') } catch (e) { upd = null }
  const hasUpd = !!(upd && upd.ok && upd.hasUpdate && !upd.ignored)
  if (hasUpd) {
    lines.push('版本：v' + upd.currentVersion + ' → 有新版本 v' + upd.latestVersion)
  } else if (upd && upd.ok) {
    lines.push('版本：v' + upd.currentVersion + '（已是最新）')
  }

  const todo = []
  if (!author.loggedIn && author.known) todo.push('让用户在面板点「登录抖音」扫码')
  if (!tb || !pd) todo.push('要扒淘宝/拼多多的商品图就先扫码登录（京东不用）')
  if (!net.ok) todo.push('要下 YouTube/TikTok 这类境外平台的视频，先让用户开代理或 VPN')
  const autoFix = fail.filter(function (e) {
    return (e.key === 'ffmpeg' || e.key === 'yt-dlp') && e.canAutoInstall !== false
  })
  const manualFix = fail.filter(function (e) { return autoFix.indexOf(e) < 0 })
  if (autoFix.length) {
    todo.push('缺依赖：' + autoFix.map(function (e) { return e.name }).join('、') +
      '，可调用 `ed_setup` 或运行 `everything-down setup` 一键自动补齐（免管理员权限）')
  }
  if (manualFix.length) {
    todo.push('缺依赖：' + manualFix.map(function (e) { return e.name }).join('、') + '，按上面提示手动安装')
  }
  if (standalone && fail.some(function (e) { return e.key === 'localstt' })) {
    todo.push('独立模式还没有语音转写 Key：在工作台设置 → 语音转文字选「硅基流动」免费模型（FunAudioLLM/SenseVoiceSmall）填入 API Key')
  }
  if (hasUpd) todo.push('发现新版本 v' + upd.latestVersion + '，可在工作台顶栏一键更新或运行 `everything-down update`')

  return {
    text: lines.join('\n') + (todo.length ? '\n\n下一步建议：\n- ' + todo.join('\n- ') : '\n\n一切就绪，可以直接开始采集。'),
    data: {
      ok: fail.length === 0,
      standalone: standalone,
      env: envList.map(function (e) { return { key: e.key, name: e.name, ok: !!e.ok, source: e.source || '', canAutoInstall: e.canAutoInstall !== false } }),
      douyinLoggedIn: !!author.loggedIn,
      taobaoLoggedIn: tb,
      pddLoggedIn: pd,
      net: { ok: !!net.ok, ms: net.ms || 0 },
      tmp: { files: tmp.files || 0, bytes: tmp.bytes || 0 },
      activeTasks: active,
      update: upd && upd.ok
        ? { currentVersion: upd.currentVersion, latestVersion: upd.latestVersion, hasUpdate: !!upd.hasUpdate, ignored: !!upd.ignored }
        : null
    }
  }
}

// ------------------------------------------------------------------ v1.0 新增工具

async function toolCorpus(args) {
  const body = {
    ids: Array.isArray(args.ids) ? args.ids : undefined,
    author: args.author || undefined,
    category: args.category || undefined,
    format: args.format === 'txt' ? 'txt' : 'md',
    includeTimestamps: args.includeTimestamps === true,
    saveToDisk: args.saveToDisk !== false,
    anonymize: args.anonymize === true,
    template: args.template || undefined,
    extraPrompt: args.extraPrompt || undefined,
    sourceKind: args.sourceKind || undefined,
    collectionId: args.collectionId || undefined
  }
  const r = await api('/api/corpus/build', { method: 'POST', body: body })
  if (!r.ok) return { text: r.message || '合并失败', error: true }

  const head = '已合并 ' + r.count + ' 篇' + (r.skipped ? '（跳过未转写 ' + r.skipped + ' 篇）' : '') +
    '，共 ' + r.totalChars + ' 字\n落盘：' + (r.path || '（未落盘）')
  let text = head
  if (r.totalChars <= 12000 && r.content) {
    text += '\n\n' + String(r.content).slice(0, 12000)
  } else {
    text += '\n\n内容较长（' + r.totalChars + ' 字），请直接读取上面的本地文件路径，不要一次性塞进上下文。'
  }
  text += '\n\n可直接贴给任意 AI 的整理提示词：\n' + r.prompt
  return {
    text: withJson(text, {
      path: r.path, count: r.count, skipped: r.skipped, totalChars: r.totalChars, format: r.format, title: r.title
    }),
    data: { path: r.path, count: r.count, totalChars: r.totalChars, title: r.title }
  }
}

async function toolRenderPdf(args) {
  const mode = ['markdown', 'raw', 'ai'].indexOf(String(args.mode)) >= 0 ? String(args.mode) : 'raw'
  const body = {
    mode: mode,
    markdown: args.markdown || undefined,
    author: args.author || undefined,
    ids: Array.isArray(args.ids) ? args.ids : undefined,
    category: args.category || undefined,
    title: args.title || undefined,
    theme: args.theme || undefined,
    template: args.template || undefined,
    extraPrompt: args.extraPrompt || undefined,
    includeIndex: args.includeIndex !== false,
    anonymize: args.anonymize === true,
    sourceKind: args.sourceKind || undefined,
    collectionId: args.collectionId || undefined
  }
  const r = await api('/api/corpus/pdf', { method: 'POST', body: body })
  if (!r.ok) return { text: r.message || '生成 PDF 失败', error: true }
  return {
    text: withJson(
      'PDF 已生成：《' + r.title + '》\n' +
      '页数 ' + r.pages + ' · 大小 ' + fmtBytes(r.bytes) + ' · 主题 ' + (r.themeName || r.theme) + '\n' +
      '文件：' + r.pdfPath + (r.mdPath ? ('\n伴生 Markdown：' + r.mdPath) : ''),
      { pdfPath: r.pdfPath, mdPath: r.mdPath || '', pages: r.pages, bytes: r.bytes, title: r.title, mode: r.mode }
    ),
    data: { pdfPath: r.pdfPath, mdPath: r.mdPath || '', pages: r.pages, bytes: r.bytes, title: r.title }
  }
}

// ------------------------------------------------------------------ 问素材库 / 精准切片（v1.4.0）

async function toolAskLibrary(args) {
  const body = {
    question: String(args.query || args.question || ''),
    scope: args.scope || 'all',
    scopeValue: args.scopeValue || undefined,
    ids: Array.isArray(args.ids) ? args.ids : undefined,
    action: args.action || undefined,
    topK: args.topK || undefined,
    retrieveOnly: true
  }
  const r = await api('/api/library/ask', { method: 'POST', body: body })
  if (!r.ok) return { text: r.message || '检索失败', error: true }
  const cites = r.citations || []
  let text = '在「' + (r.scopeLabel || '全部素材') + '」里召回 ' + cites.length + ' 段原话'
    + '（扫了 ' + r.totalScanned + ' 段 / ' + (r.totalItems || 0) + ' 条素材，BM25 打分）'
  if (r.hint) text += '\n' + r.hint
  for (const c of cites) {
    const ts = (c.startSec != null) ? (' · ' + fmtTs(c.startSec) + (c.endSec != null ? '-' + fmtTs(c.endSec) : '')) : ''
    text += '\n\n[' + c.refIndex + '] 《' + c.title + '》· ' + (c.authorName || '未分类') + ' · ' + (c.platform || '') + ts
      + '\n' + c.snippet
  }
  if (!cites.length) text = '没有召回相关原话：换个关键词，或扩大检索范围（scope=all）。'
  else text += '\n\n—— 请只依据上面编号原话作答，每个结论标注 [编号]。'
  return {
    text: withJson(text, { question: r.question, scope: r.scope, totalScanned: r.totalScanned, citations: cites, agentPrompt: r.agentPrompt }),
    data: { citations: cites, agentPrompt: r.agentPrompt, scope: r.scope }
  }
}

function fmtTs(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  return ('0' + Math.floor(s / 60)).slice(-2) + ':' + ('0' + (s % 60)).slice(-2)
}

async function toolClip(args) {
  const body = {
    id: args.id,
    startSec: args.startSec,
    endSec: args.endSec,
    query: args.query || undefined,
    padBefore: args.padBefore,
    padAfter: args.padAfter,
    redownloadIfMissing: args.redownloadIfMissing === true
  }
  const r = await api('/api/library/clip', { method: 'POST', body: body })
  if (r && r.needRedownload) {
    return {
      text: '原视频已被「仅留文案」模式清理，没有原片可切。\n' + (r.message || '')
        + (r.url ? ('\n原链接：' + r.url) : '')
        + '\n\n确认要临时拉回再切，就带 redownloadIfMissing: true 再调一次 ed_clip。',
      data: { needRedownload: true, url: r.url || '', id: r.id || args.id }
    }
  }
  if (!r.ok) return { text: r.message || '切片失败', error: true }
  return {
    text: withJson(
      '切片已导出：' + r.clipFile + '\n'
      + '区间 ' + fmtTs(r.startSec) + ' → ' + fmtTs(r.endSec) + '（' + r.duration + ' 秒 · ' + fmtBytes(r.bytes) + '）'
      + (r.srtFile ? ('\n同步字幕（时间戳已归零）：' + r.srtFile) : '\n这条素材没有分段时间码，只出了画面片段')
      + (r.redownloaded ? '\n（原片是按链接临时拉回的，已自动清理临时文件）' : ''),
      { clipFile: r.clipFile, srtFile: r.srtFile || '', startSec: r.startSec, endSec: r.endSec, duration: r.duration }
    ),
    data: { clipFile: r.clipFile, srtFile: r.srtFile || '', startSec: r.startSec, endSec: r.endSec, duration: r.duration }
  }
}

// ------------------------------------------------------------------ 工具注册表

const TOOLS = [
  {
    name: 'ed_collect',
    description: '【一站式万能采集】贴一个链接就能自动识别类型并一步到位：单条视频下载、图文图集保存、抖音作者主页批量（默认 10 条，可按点赞/时长排序、按最短时长与关键词筛选）、多条链接批量入队、淘宝/京东/拼多多商品原图与视频。支持三态下载模式：video 仅原片 / video_transcribe 原片+转文案 / transcript_only 仅留文案（转写成功后自动删原片，省 90% 硬盘）。可自动等待并返回完整资产包。不知道用哪个工具时优先用它。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '任意链接或整段分享文案（可含多条链接）' },
        wait: { type: 'boolean', description: '是否等下载完成再返回，默认 true（上限 180 秒）' },
        transcribe: { type: 'boolean', description: '视频下完后是否自动提取文案，默认 false' },
        mode: { type: 'string', enum: ['video', 'video_transcribe', 'transcript_only'], description: '下载模式；transcript_only 会在转写成功后删除原视频' },
        filename: { type: 'string', description: '可选，自定义文件名（不含扩展名）' },
        limit: { type: 'integer', description: '输入是作者主页时最多下多少条，默认 10，上限 200' },
        sort: { type: 'string', enum: ['default', 'likes', 'duration'], description: '作者作品排序：默认最新 / 高赞优先 / 时长优先' },
        minDuration: { type: 'integer', description: '只处理时长 >= 该秒数的作品（干货筛选）' },
        keyword: { type: 'string', description: '只处理标题含该关键词的作品' }
      },
      required: ['url']
    }
  },
  {
    name: 'ed_corpus',
    description: '把指定博主 / 分类 / 素材 IDs 的已转写文稿一次性合并成单个结构化文件（Markdown 或 TXT），专为 AI Agent 批量阅读与提炼知识 PDF 设计，省去逐条调用 ed_transcript。返回落盘路径、篇数、总字数；内容短会直接给正文，长了就让你读本地文件。',
    inputSchema: {
      type: 'object',
      properties: {
        author: { type: 'string', description: '博主名（素材库里的 authorName）' },
        ids: { type: 'array', items: { type: 'string' }, description: '指定素材 IDs' },
        category: { type: 'string', description: '按分类筛选' },
        format: { type: 'string', enum: ['md', 'txt'], description: '默认 md' },
        template: { type: 'string', enum: ['handbook', 'brief', 'business', 'mindmap', 'flashcard', 'glossary', 'sop', 'courseware', 'debate', 'consensus', 'video_script', 'xhs_post'], description: '按哪套模板生成 Agent 整理提示词（12 套内置；也可传 custom:<id>）' },
        collectionId: { type: 'string', description: '按专题取素材（专题知识库 id，与 author/ids 可叠加）' },
        extraPrompt: { type: 'string', description: '额外的整理要求，会写进提示词' },
        includeTimestamps: { type: 'boolean', description: '是否带时间码（有分段时）' },
        saveToDisk: { type: 'boolean', description: '默认 true，落盘到知识手册目录/corpus' },
        anonymize: { type: 'boolean', description: '二创脱敏：语料不保留原视频链接，默认标题不拼博主名（默认 false）' },
        sourceKind: { type: 'string', description: '来源标记：author / search / weekly / custom（会写进知识手册书架）' }
      }
    }
  },
  {
    name: 'ed_render_pdf',
    description: '用本地 Chrome PDF 引擎把 Markdown（或自动合并的博主/批量文稿）渲染成带封面、目录与页码的出版级 PDF 知识手册。三种模式：markdown（Agent 自己提炼完直接渲染，无需在插件里配任何 LLM Key）、raw（离线原文合集）、ai（用插件内配置的模型提炼后出 PDF）。支持三套排版主题。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['markdown', 'raw', 'ai'], description: '默认 raw' },
        markdown: { type: 'string', description: 'mode=markdown 时的成稿内容' },
        author: { type: 'string', description: '按博主聚合文稿' },
        ids: { type: 'array', items: { type: 'string' }, description: '指定素材 IDs' },
        category: { type: 'string', description: '按分类筛选' },
        title: { type: 'string', description: '手册标题' },
        theme: { type: 'string', enum: ['orange', 'academic', 'forest'], description: '排版主题，默认 orange' },
        template: { type: 'string', enum: ['handbook', 'brief', 'business', 'mindmap', 'flashcard', 'glossary', 'sop', 'courseware', 'debate', 'consensus', 'video_script', 'xhs_post'], description: '内容结构模板（12 套内置；也可传 custom:<id> 用用户自定义模板）' },
        collectionId: { type: 'string', description: '按专题生成（专题知识库 id）' },
        extraPrompt: { type: 'string', description: '补充整理要求（与模板叠加）' },
        includeIndex: { type: 'boolean', description: '是否附原视频索引附录，默认 true' },
        anonymize: { type: 'boolean', description: '二创脱敏：隐藏封面博主名、跳过原视频索引附录、AI 改写剔除账号引流信息、页脚无水印（默认 false）' },
        sourceKind: { type: 'string', description: '来源标记：author / search / weekly / custom' }
      }
    }
  },
  {
    name: 'ed_shop',
    description: '电商商品采集：淘宝/天猫、京东、拼多多的商品原图与商品视频。action=parse 只解析看数量，action=download 直接保存到本地。京东免登录；淘宝、拼多多要扫码登录一次。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '商品链接或口令文案' },
        action: { type: 'string', enum: ['parse', 'download'], description: '默认 parse' },
        includeVideos: { type: 'boolean', description: '下载时是否含商品视频，默认 true' },
        maxImages: { type: 'integer', description: '可选，最多下载几张图（不传=全部）' }
      },
      required: ['url']
    }
  },
  {
    name: 'ed_transcribe',
    description: '给一条已下载的视频提取文案（语音转文字）。id 可以是下载队列任务 id，也可以是素材库里的历史素材 id（会自动回退）。默认等转写完成并返回字数与段落数。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '队列任务 id 或素材库 id' },
        wait: { type: 'boolean', description: '是否等转写完成，默认 true' }
      },
      required: ['id']
    }
  },
  {
    name: 'ed_transcript',
    description: '读取文稿/字幕/分镜表。format=markdown 输出带时间码的分镜表（剪辑用），srt 出字幕文件内容，text 出纯文本，json 出结构化段落。Agent 做二创脚本时用它拿干净文案。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '任务 id 或素材库 id' },
        format: { type: 'string', enum: ['text', 'srt', 'markdown', 'json'], description: '默认 markdown（分镜表）' }
      },
      required: ['id']
    }
  },
  {
    name: 'ed_library',
    description: '检索和管理本地素材库（下载过的视频都在这儿）。可按关键词、平台、分类、是否有文稿筛选，避免重复下载；也能给素材打分类、导出 Markdown 清单。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'set_category', 'export_md'], description: '默认 list' },
        q: { type: 'string', description: '关键词（匹配标题与作者）' },
        platform: { type: 'string', description: '平台筛选：douyin / kuaishou / xhs / bilibili / jd ...' },
        category: { type: 'string', description: '分类筛选' },
        hasTranscript: { type: 'boolean', description: '只看已提取文案的' },
        limit: { type: 'integer', description: '默认 20' },
        id: { type: 'string', description: 'set_category 时必填' }
      }
    }
  },
  {
    name: 'ed_setup',
    description: '一键补齐缺失的 ffmpeg / yt-dlp：流式下载到私有工具箱（~/.everything-down/bin），不需要管理员权限，装完立即可用、无需重启。新电脑首次使用或抓流/转写报“缺少 ffmpeg / yt-dlp”时调它。默认等任务完成并返回结果。',
    inputSchema: {
      type: 'object',
      properties: {
        targets: {
          type: 'array',
          items: { type: 'string', enum: ['ffmpeg', 'yt-dlp'] },
          description: '要补的目标，省略=补所有缺失项'
        },
        force: { type: 'boolean', description: '已装也强制重下（默认 false）' }
      }
    }
  },
  {
    name: 'ed_health',
    description: '体检：依赖是否齐全（Chrome/ffmpeg/yt-dlp）、抖音与淘宝拼多多登录态、境外网络连通性、临时缓存占用、当前队列活跃数。Agent 遇到抓不到时先调它，再一句人话告诉用户该干什么。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'ed_panel',
    description: '拿到本机工作台面板的地址（没有就自动启动一个）。想看完整界面、登录抖音、手动挑作品时用。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'ed_parse',
    description: '解析抖音/快手/小红书/B站/TikTok/YouTube 等分享链接，返回标题、平台、时长，不下载。',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: '链接或整段分享文案' } },
      required: ['url']
    }
  },
  {
    name: 'ed_download',
    description: '把一条链接加入下载队列（面板里执行，支持断点续传与失败重试）。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '链接或分享文案' },
        filename: { type: 'string', description: '可选，自定义文件名（不含扩展名）' }
      },
      required: ['url']
    }
  },
  {
    name: 'ed_batch',
    description: '一次粘贴多行链接，全部加入下载队列（自动跳过已下载过的）。',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: '多行文本，里面可以混着分享文案' } },
      required: ['text']
    }
  },
  {
    name: 'ed_tasks',
    description: '查看下载队列进度，或对任务操作：list / retry / cancel / remove / open（打开文件）/ retry_all（重试全部失败）/ clear（清空已结束）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'retry', 'cancel', 'remove', 'open', 'retry_all', 'clear'], description: '默认 list' },
        id: { type: 'string', description: 'retry/cancel/remove/open 时必填' },
        scope: { type: 'string', description: 'retry_all/clear 的范围：all 或 author，默认 all' }
      }
    }
  },
  {
    name: 'ed_author',
    description: '抖音作者主页：列出该主页的作品（含点赞数、时长、是否已有文稿）；action=download 时把作品加入下载队列（图文作品会自动存图集）。支持关键词过滤、最短时长筛选、按点赞/时长排序，以及三态下载模式。作品多需要先在面板扫码登录。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '作者主页链接或分享文案' },
        action: { type: 'string', enum: ['list', 'download'], description: '默认 list' },
        limit: { type: 'integer', description: 'download 时最多下多少条，默认全部' },
        keyword: { type: 'string', description: '只处理标题含这个关键词的作品' },
        minDuration: { type: 'integer', description: '只处理时长 >= 该秒数的作品' },
        sort: { type: 'string', enum: ['default', 'likes', 'duration'], description: '排序：默认最新 / 高赞优先 / 时长优先' },
        mode: { type: 'string', enum: ['video', 'video_transcribe', 'transcript_only'], description: '下载模式' }
      },
      required: ['url']
    }
  },
  {
    name: 'ed_gallery',
    description: '解析图文（图集）作品，返回全部图片地址。支持抖音、快手、小红书。',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: '图文链接或分享文案' } },
      required: ['url']
    }
  },
  {
    name: 'ed_gallery_download',
    description: '把图文作品里的图片保存到本地（传 ed_gallery 返回的图片地址）。',
    inputSchema: {
      type: 'object',
      properties: {
        images: { type: 'array', items: { type: 'string' }, description: '图片地址数组' },
        title: { type: 'string', description: '标题，用来建文件夹' },
        platform: { type: 'string', description: '平台标识：douyin / kuaishou / xhs' },
        url: { type: 'string', description: '原作品链接（可选）' }
      },
      required: ['images']
    }
  },
  {
    name: 'ed_ask_library',
    description: '问素材库：在你的本地素材库里做 BM25 精准检索，返回带 [1]..[N] 编号的原话片段（含博主、标题、平台、时间码），让你基于真实本地素材零幻觉作答。支持限定范围（全部 / 某个专题 / 某位博主 / 指定素材）和四颗深度思考动作（提炼金句 / 犀利拷问 / 延展选题 / 找观点矛盾）。零配置即可用，不需要模型 Key。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要问的问题或关键词（中文英文都行）' },
        scope: { type: 'string', enum: ['all', 'collection', 'author', 'ids'], description: '检索范围，默认 all' },
        scopeValue: { type: 'string', description: 'scope=collection 时填专题 id，scope=author 时填博主名' },
        ids: { type: 'array', items: { type: 'string' }, description: 'scope=ids 时的素材 id 列表' },
        action: { type: 'string', enum: ['quotes', 'challenge', 'expand', 'contradictions'], description: '深度思考动作：提炼金句 / 犀利拷问 / 延展选题 / 找观点矛盾（不写 query 时自动用对应问题）' },
        topK: { type: 'integer', description: '召回几段原话，默认 8，上限 16' }
      }
    }
  },
  {
    name: 'ed_clip',
    description: '按句精准切片：从本地原视频里截出某一小段（无损无水印 MP4 + 同步字幕 .srt，时间戳自动归零），前后自动留缓冲。传秒数直接切；只传一句原文（query）会自动在文稿分段里定位这句话的起止时间。原片被「仅留文案」清理过时会返回 needRedownload 提示，确认后带 redownloadIfMissing:true 临时拉回再切。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '素材库 id' },
        startSec: { type: 'number', description: '起始秒（可省略，改用 query）' },
        endSec: { type: 'number', description: '结束秒' },
        query: { type: 'string', description: '只给一句原文，自动定位它的时间码' },
        padBefore: { type: 'number', description: '前面多留几秒，默认 2' },
        padAfter: { type: 'number', description: '后面多留几秒，默认 3' },
        redownloadIfMissing: { type: 'boolean', description: '原片已清理时是否临时拉回（默认 false，只给提示）' }
      },
      required: ['id']
    }
  },
  {
    name: 'ed_settings',
    description: '查看或修改设置（保存目录、并发、打开方式、是否自动转写）。',
    inputSchema: {
      type: 'object',
      properties: { set: { type: 'object', description: '要改的字段，例如 {"concurrency":4}' } }
    }
  }
]

const HANDLERS = {
  ed_collect: toolCollect,
  ed_corpus: toolCorpus,
  ed_render_pdf: toolRenderPdf,
  ed_ask_library: toolAskLibrary,
  ed_clip: toolClip,
  ed_shop: toolShop,
  ed_transcribe: toolTranscribe,
  ed_transcript: toolTranscript,
  ed_library: toolLibrary,
  ed_health: toolHealth,
  ed_setup: toolSetup,
  ed_panel: toolPanel,
  ed_parse: toolParse,
  ed_download: toolDownload,
  ed_batch: toolBatch,
  ed_tasks: toolTasks,
  ed_author: toolAuthor,
  ed_gallery: toolGallery,
  ed_gallery_download: toolGalleryDownload,
  ed_settings: toolSettings
}

// ------------------------------------------------------------------ 协议

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id: id, result: result })
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id: id, error: { code: code, message: message } })
}

async function handleMessage(msg) {
  const method = msg.method
  const id = msg.id
  const params = msg.params || {}

  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: params.protocolVersion || '2024-11-05',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'everything-down', version: VERSION }
    })
  }
  if (method === 'ping') return reply(id, {})
  if (method === 'tools/list') return reply(id, { tools: TOOLS })
  if (method === 'tools/call') {
    const name = params.name
    const handler = HANDLERS[name]
    if (!handler) return replyError(id, -32602, '未知工具：' + name)
    try {
      const out = await handler(params.arguments || {})
      const result = { content: [{ type: 'text', text: String(out.text || '') }], isError: !!out.error }
      if (out.data !== undefined) result.structuredContent = { data: out.data }
      return reply(id, result)
    } catch (e) {
      return reply(id, { content: [{ type: 'text', text: '执行失败：' + String(e.message || e) }], isError: true })
    }
  }
  if (method === 'notifications/initialized') return
  if (id !== undefined) return replyError(id, -32601, '不支持的方法：' + method)
}

const rl = createInterface({ input: process.stdin })
let chain = Promise.resolve()
rl.on('line', function (line) {
  const text = String(line || '').trim()
  if (!text) return
  chain = chain.then(async function () {
    let msg = null
    try { msg = JSON.parse(text) } catch (e) { log('bad json: ' + text.slice(0, 120)); return }
    try { await handleMessage(msg) } catch (e) { log('handler error: ' + String(e.message || e)) }
  })
})
rl.on('close', function () { killOwnPanel(); process.exit(0) })
log('server v' + VERSION + ' started, ' + TOOLS.length + ' tools, waiting for requests')
