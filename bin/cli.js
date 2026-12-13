#!/usr/bin/env node
/**
 * Everything down — 统一 CLI 入口
 *
 * 让不装 DSH 的普通用户（以及任何 AI Agent）也能直接用：
 *   everything-down                 等价 serve --open（双击启动器走的就是这条）
 *   everything-down serve           起本地工作台
 *   everything-down mcp             stdio 模式跑 MCP Server（给 Claude Code / Cursor / Codex 等接）
 *   everything-down doctor          环境体检（缺什么、怎么装）
 *   everything-down collect <url>   命令行一站式采集
 *   everything-down mcp-config      输出可直接粘贴的 MCP 客户端配置
 *
 * 零第三方依赖，只用 Node.js 内置模块（>= 18）。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findChrome, findFfmpeg, findYtdlp } from '../lib/engine.js'
import { getSetupState, setupTools, getBinDir } from '../lib/setup.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const PKG = (function () {
  try { return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) } catch (e) { return { version: '0.0.0' } }
})()
const VERSION = String(PKG.version || '0.0.0')

const DATA_DIR = process.env.ED_DATA_DIR || join(homedir(), '.everything-down')
const LOGIN_PROFILE = join(DATA_DIR, 'chrome')

function c(color, s) {
  if (!process.stdout.isTTY) return s
  const map = { g: 32, r: 31, y: 33, b: 36, dim: 2, bold: 1 }
  return '\u001b[' + (map[color] || 0) + 'm' + s + '\u001b[0m'
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms) }) }

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
    }
    return true
  } catch (e) {
    return false
  }
}

/** 探一个端口上是不是我们的面板 */
async function pingPanel(port) {
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(function () { ctrl.abort() }, 700)
    const r = await fetch('http://127.0.0.1:' + port + '/api/ping', { signal: ctrl.signal })
    clearTimeout(timer)
    if (!r.ok) return false
    const j = await r.json()
    return !!j && j.app === 'everything-down'
  } catch (e) { return false }
}

async function findPanel(basePort, span) {
  const n = span || 12
  for (let p = basePort; p <= basePort + n; p++) {
    if (await pingPanel(p)) return 'http://127.0.0.1:' + p
  }
  return ''
}

// ------------------------------------------------------------------ serve

async function cmdServe(argv, defaultOpen) {
  const port = Number(getFlag(argv, '--port') || process.env.ED_PORT || 7788)
  // 标记独立运行：/api/update/restart 只有看到这个才允许平滑重启；
  // 作为 DSH 插件运行时没有这个变量，所以永远不会去杀宿主进程。
  process.env.ED_STANDALONE = '1'
  const { startServer } = await import('../lib/server.js')
  const r = await startServer({ port: port })
  console.log('')
  console.log('  ' + c('bold', 'Everything Down') + ' ' + c('dim', 'v' + VERSION))
  console.log('  工作台已启动：' + c('b', r.url))
  if (r.port !== port) console.log('  ' + c('y', '（端口 ' + port + ' 被占用，自动换到 ' + r.port + '）'))
  console.log('  ' + c('dim', 'Ctrl+C 停止'))
  console.log('')
  if (defaultOpen || hasFlag(argv, '--open') || process.env.ED_OPEN === '1') openBrowser(r.url)
  // 常驻，等 Ctrl+C
  await new Promise(function () {})
}

// ------------------------------------------------------------------ mcp

async function cmdMcp(argv) {
  const child = spawn(process.execPath, [join(HERE, 'mcp.js')], { stdio: 'inherit', env: process.env })
  child.on('exit', function (code) { process.exit(code == null ? 0 : code) })
  await new Promise(function () {})
}

// ------------------------------------------------------------------ doctor

/** 工具从哪儿来的：私有工具箱 / 系统 */
function toolSourceOf(p) {
  if (!p) return ''
  try {
    if (String(p).toLowerCase().indexOf(String(getBinDir()).toLowerCase()) === 0) return '私有工具箱'
  } catch (e) {}
  return '系统'
}

function dirSize(dir) {
  let files = 0, bytes = 0
  try {
    if (!existsSync(dir)) return { files: 0, bytes: 0 }
    for (const name of readdirSync(dir)) {
      try {
        const st = statSync(join(dir, name))
        if (st.isFile()) { files++; bytes += st.size }
      } catch (e) {}
    }
  } catch (e) {}
  return { files: files, bytes: bytes }
}

function cookieFileExists() {
  return existsSync(join(LOGIN_PROFILE, 'Default', 'Network', 'Cookies')) ||
    existsSync(join(LOGIN_PROFILE, 'Default', 'Cookies'))
}

async function probeNet() {
  const urls = ['https://www.gstatic.com/generate_204', 'https://1.1.1.1/cdn-cgi/trace']
  for (const u of urls) {
    const t0 = Date.now()
    try {
      const ctrl = new AbortController()
      const timer = setTimeout(function () { ctrl.abort() }, 3500)
      const r = await fetch(u, { signal: ctrl.signal })
      clearTimeout(timer)
      if (r.ok) return { ok: true, ms: Date.now() - t0 }
    } catch (e) {}
  }
  return { ok: false, ms: 0 }
}

async function collectDoctorData() {
  const nodeOk = Number(process.versions.node.split('.')[0]) >= 18
  const chrome = findChrome()
  const ffmpeg = findFfmpeg()
  const ytdlp = findYtdlp()
  const tmp = dirSize(join(DATA_DIR, 'tmp'))
  const net = await probeNet()
  // 顺带看一眼有没有新版本（静默容错：离线只是少一行，不影响 doctor 结论）
  let upd = null
  try {
    const { checkUpdate } = await import('../lib/updater.js')
    upd = await checkUpdate({})
  } catch (e) { upd = null }
  return {
    node: { ok: nodeOk, version: process.version, need: '>= 18' },
    chrome: { ok: !!chrome, path: chrome || '', source: toolSourceOf(chrome) },
    ffmpeg: { ok: !!ffmpeg, path: ffmpeg || '', source: toolSourceOf(ffmpeg) },
    ytdlp: { ok: !!ytdlp, path: ytdlp || '', source: toolSourceOf(ytdlp) },
    binDir: getBinDir(),
    setup: getSetupState(),
    login: {
      dir: LOGIN_PROFILE,
      douyin: cookieFileExists(),
      taobao: cookieFileExists(),
      pdd: cookieFileExists()
    },
    net: { ok: net.ok, ms: net.ms },
    tmp: { dir: join(DATA_DIR, 'tmp'), files: tmp.files, bytes: tmp.bytes },
    update: {
      currentVersion: VERSION,
      latestVersion: (upd && upd.latestVersion) || '',
      hasUpdate: !!(upd && upd.ok && upd.hasUpdate),
      ignored: !!(upd && upd.ignored),
      error: (upd && upd.error) || ''
    },
    version: VERSION
  }
}

function fmtSize(n) {
  const v = Number(n) || 0
  if (v < 1024) return v + ' B'
  if (v < 1048576) return (v / 1024).toFixed(1) + ' KB'
  if (v < 1073741824) return (v / 1048576).toFixed(1) + ' MB'
  return (v / 1073741824).toFixed(2) + ' GB'
}

async function cmdDoctor(argv) {
  const d = await collectDoctorData()
  if (hasFlag(argv, '--json')) {
    process.stdout.write(JSON.stringify(d, null, 2) + '\n')
    return
  }
  const rows = [
    ['Node.js', d.node.ok, d.node.version, d.node.ok ? '' : '需要 Node.js >= 18，去 https://nodejs.org 安装'],
    ['Chrome / Edge', d.chrome.ok, d.chrome.path || '未找到', d.chrome.ok ? '' : '装 Chrome 或 Edge（抖音/快手/小红书要靠它跑页面）'],
    ['ffmpeg', d.ffmpeg.ok, (d.ffmpeg.path || '未找到') + (d.ffmpeg.ok && d.ffmpeg.source ? '（' + d.ffmpeg.source + '）' : ''), d.ffmpeg.ok ? '' : '运行 everything-down setup ffmpeg 一键自动补齐（免管理员权限）'],
    ['yt-dlp', d.ytdlp.ok, (d.ytdlp.path || '未找到') + (d.ytdlp.ok && d.ytdlp.source ? '（' + d.ytdlp.source + '）' : ''), d.ytdlp.ok ? '' : '运行 everything-down setup yt-dlp 一键自动补齐（免管理员权限）'],
    ['境外网络', d.net.ok, d.net.ok ? ('可访问 ' + d.net.ms + 'ms') : '连不上', d.net.ok ? '' : 'YouTube/TikTok/X/IG/FB 需要先开代理或 VPN'],
    ['登录档案', d.login.douyin, d.login.dir, d.login.douyin ? '' : '首次用抖音/淘宝/拼多多时在面板里扫码即可自动生成'],
    ['临时缓存', true, d.tmp.files + ' 个文件 · ' + fmtSize(d.tmp.bytes), ''],
    ['版本', true, 'v' + d.version + (d.update && d.update.hasUpdate
      ? ('　有新版本 v' + d.update.latestVersion + '（运行 everything-down update 更新）')
      : (d.update && d.update.error ? '　（检查更新失败，不影响使用）' : '　已是最新')), '']
  ]
  console.log('')
  console.log('  ' + c('bold', 'Everything Down') + ' ' + c('dim', 'v' + d.version) + '  环境体检')
  console.log('')
  for (const [name, ok, detail, fix] of rows) {
    const mark = ok ? c('g', '✓') : c('r', '✗')
    console.log('  ' + mark + ' ' + name.padEnd(16, ' ') + c('dim', String(detail)))
    if (!ok && fix) console.log('      ' + c('y', '→ ' + fix))
  }
  const bad = rows.filter(function (r) { return !r[1] }).length
  console.log('')
  console.log(bad ? ('  ' + c('y', bad + ' 项需要处理，按上面的 → 提示装完再跑一次 everything-down doctor')) : ('  ' + c('g', '全部就绪，可以开始采集。')))
  console.log('')
}

async function cmdUpdate(argv) {
  const { checkUpdate, applyUpdate } = await import('../lib/updater.js')
  const wantJson = hasFlag(argv, '--json')
  const checkOnly = hasFlag(argv, '--check')
  const info = await checkUpdate({ force: true })

  if (checkOnly || !info.hasUpdate || !info.ok) {
    if (wantJson) {
      process.stdout.write(JSON.stringify(info, null, 2) + '\n')
    } else if (!info.ok) {
      console.log('')
      console.log('  ' + c('r', '✗') + ' ' + info.error)
      console.log('  ' + c('dim', '检查更新失败不影响使用，稍后再试即可。'))
      console.log('')
    } else {
      console.log('')
      console.log('  当前版本：' + c('bold', 'v' + info.currentVersion))
      console.log('  最新版本：' + c('bold', 'v' + info.latestVersion) +
        (info.hasUpdate ? ('  ' + c('y', '（可更新）')) : ('  ' + c('g', '（已是最新）'))))
      if (info.ignored) console.log('  ' + c('dim', '（这个版本已被标记忽略，面板里不会再提示）'))
      if (info.fromCache) console.log('  ' + c('dim', '（来自缓存，--check 会强制重新检查）'))
      if (info.notes) {
        console.log('')
        console.log('  更新说明：')
        console.log(String(info.notes).split('\n').slice(0, 20).map(function (l) { return '    ' + l }).join('\n'))
      }
      console.log('')
    }
    return info
  }

  // 有新版且用户没要求只检查 → 直接更新
  if (!wantJson) {
    console.log('')
    console.log('  发现新版本 v' + info.latestVersion + '（当前 v' + info.currentVersion + '），开始更新…')
  }
  const r = await applyUpdate({})
  if (wantJson) {
    process.stdout.write(JSON.stringify(r, null, 2) + '\n')
    return r
  }
  console.log('')
  if (!r.ok) {
    console.log('  ' + c('r', '✗') + ' ' + (r.message || '更新失败'))
    if (r.dirty) console.log('  ' + c('dim', '提示：先 git status 看一眼，把改动提交或备份后再更新。'))
  } else {
    console.log('  ' + c('g', '✓') + ' 已更新：v' + r.fromVersion + ' → v' + r.toVersion + '（' + r.method + '）')
    if (r.changed && r.changed.length) console.log('  ' + c('dim', '改动 ' + r.changed.length + ' 项：' + r.changed.slice(0, 8).join(', ')))
    if (r.needsRestart) {
      console.log('  ' + c('y', r.isStandalone ? '需要重启服务生效：重新运行 everything-down serve 即可' : '需要重启 DSH 客户端生效'))
    } else {
      console.log('  ' + c('dim', '只改了页面/文档，刷新面板即可'))
    }
  }
  console.log('')
  return r
}

// ------------------------------------------------------------------ mcp-config

function mcpClientConfig(client, mcpPath) {
  const cmd = process.execPath
  if (client === 'claude') {
    return {
      mcpServers: {
        'everything-down': { command: cmd, args: [mcpPath] }
      }
    }
  }
  if (client === 'cursor') {
    return {
      mcpServers: {
        'everything-down': { command: cmd, args: [mcpPath] }
      }
    }
  }
  if (client === 'codex') {
    return {
      mcpServers: {
        'everything-down': { command: cmd, args: [mcpPath], env: {} }
      }
    }
  }
  if (client === 'antigravity') {
    return {
      mcpServers: {
        'everything-down': { command: cmd, args: [mcpPath], transport: 'stdio' }
      }
    }
  }
  return {
    mcpServers: {
      'everything-down': { command: cmd, args: [mcpPath] }
    }
  }
}

async function cmdMcpConfig(argv) {
  const client = String(getFlag(argv, '--client') || 'claude').toLowerCase()
  const mcpPath = join(HERE, 'mcp.js')
  const cfg = mcpClientConfig(client, mcpPath)
  console.log('')
  console.log('  客户端：' + c('bold', client))
  console.log('  ' + c('dim', '把下面这段合并进该客户端的 MCP 配置文件（已有 mcpServers 就把 everything-down 这一项加进去）'))
  console.log('')
  console.log(JSON.stringify(cfg, null, 2))
  console.log('')
  console.log('  ' + c('dim', '说明：command 用的是本机 node 绝对路径，换机器请改成本机 node。'))
  console.log('  ' + c('dim', '免 clone 的 npx 写法（直接从 GitHub 拉起）：'))
  console.log('  ' + c('dim', '  "command": "npx", "args": ["-y", "github:hzwym8912-code/dsh-everything-down", "mcp"]'))
  console.log('  ' + c('dim', '如已发布至 npm，也可简写为："args": ["-y", "dsh-everything-down", "mcp"]'))
  console.log('')
}

// ------------------------------------------------------------------ collect

async function cmdCollect(argv) {
  const url = String(argv[1] || '').trim()
  if (!url || url.indexOf('--') === 0) {
    console.error('用法：everything-down collect <url> [--platform auto] [--transcribe] [--no-wait] [--json]')
    process.exit(1)
  }
  const wantJson = hasFlag(argv, '--json')
  const noWait = hasFlag(argv, '--no-wait')
  const transcribe = hasFlag(argv, '--transcribe')
  const portHint = Number(getFlag(argv, '--port') || process.env.ED_PORT || 7788)

  // 先找已开的面板，没有再临时拉起一个（用 CLI 专属任务文件，不碰真实队列）
  let base = await findPanel(portHint, 12)
  let owned = null
  if (!base) {
    const child = spawn(process.execPath, [join(HERE, 'panel.js'), String(portHint)], {
      detached: true,
      stdio: 'ignore',
      env: Object.assign({}, process.env, { ED_TASKS_SUFFIX: process.env.ED_TASKS_SUFFIX || '-cli' })
    })
    owned = child
    child.unref()
    for (let i = 0; i < 60; i++) {
      await sleep(500)
      base = await findPanel(portHint, 12)
      if (base) break
    }
  }
  if (!base) {
    console.error('面板没起来（端口都被占用了？用 --port 换个端口）')
    process.exit(1)
  }

  const api = async function (path, opts) {
    const init = Object.assign({ cache: 'no-store' }, opts || {})
    if (init.body && typeof init.body !== 'string') {
      init.body = JSON.stringify(init.body)
      init.headers = Object.assign({ 'content-type': 'application/json' }, init.headers || {})
    }
    const r = await fetch(base + path, init)
    const text = await r.text()
    try { return JSON.parse(text) } catch (e) { return { ok: false, message: text.slice(0, 300) } }
  }

  let keepAliveForAsync = false
  try {
    const insp = await api('/api/inspect', { method: 'POST', body: { text: url } })
    const kind = String((insp && insp.kind) || 'video')
    let out = null

    if (kind === 'shop') {
      const p = await api('/api/shop/parse', { method: 'POST', body: { url: url } })
      if (!p.ok) throw new Error(p.message || '商品解析失败')
      const d = await api('/api/shop/download', { method: 'POST', body: { title: p.title, images: p.images, videos: p.videos } })
      if (!d.ok) throw new Error(d.message || '保存失败')
      out = { kind: 'shop', platform: p.platform, title: p.title, dir: d.dir, saved: d.saved, failed: d.failed, images: p.images.length, videos: p.videos.length }
    } else if (kind === 'gallery') {
      const g = await api('/api/gallery', { method: 'POST', body: { url: url } })
      if (!g.ok) throw new Error(g.message || '图文解析失败')
      const d = await api('/api/gallery/download', {
        method: 'POST', body: { url: url, platform: g.platform, title: g.title, images: g.images.map(function (x) { return x.url }) }
      })
      if (!d.ok) throw new Error(d.message || '保存失败')
      out = { kind: 'gallery', platform: g.platform, title: g.title, dir: d.dir, saved: d.saved, failed: d.failed, images: g.images.length }
    } else if (kind === 'author') {
      const limit = Math.max(1, Math.min(200, Number(getFlag(argv, '--limit')) || 5))
      const start = await api('/api/author', { method: 'POST', body: { url: url } })
      if (!start.ok) throw new Error(start.message || '作者主页解析失败')
      let job = null
      for (let i = 0; i < 200; i++) {
        await sleep(1500)
        const jr = await api('/api/author?id=' + encodeURIComponent(start.id) + '&meta=1')
        if (!jr.ok) throw new Error(jr.message || '解析中断')
        job = jr.job
        if (job.status !== 'running') break
      }
      if (!job || job.status === 'error') throw new Error((job && job.error) || '作者主页解析失败')
      const full = await api('/api/author?id=' + encodeURIComponent(start.id))
      const vids = ((full.job && full.job.videos) || []).slice(0, limit)
      if (!vids.length) throw new Error('作者主页没有抓到作品（可能需要登录抖音）')
      const dr = await api('/api/author/download', { method: 'POST', body: { id: start.id, ids: vids.map(function (v) { return v.id }) } })
      if (!dr.ok) throw new Error(dr.message || '入队失败')
      if (dr.queued > 0) keepAliveForAsync = true
      out = { kind: 'author', author: (job.author && job.author.nickname) || '', queued: dr.queued, galleries: dr.galleries || 0, dup: dr.dup || 0, panel: base }
    } else if (kind === 'batch') {
      const r = await api('/api/batch', { method: 'POST', body: { text: url } })
      if (!r.ok) throw new Error(r.message || '入队失败')
      if (r.count > 0) keepAliveForAsync = true
      out = { kind: 'batch', queued: r.count, dup: r.dup || 0, ids: r.ids || [], panel: base }
    } else {
      const dr = await api('/api/download', { method: 'POST', body: { url: url } })
      if (!dr.ok) throw new Error(dr.message || '入队失败')
      const id = dr.task.id
      if (noWait) {
        keepAliveForAsync = true
        out = { kind: 'video', taskId: id, status: 'queued', panel: base }
      } else {
        let t = null
        const deadline = Date.now() + 180000
        while (Date.now() < deadline) {
          await sleep(1500)
          const st = await api('/api/state')
          t = (st.tasks || []).find(function (x) { return x.id === id })
          if (t && (t.status === 'done' || t.status === 'error' || t.status === 'cancelled')) break
        }
        if (!t) throw new Error('下载超时（任务还在后台跑，用 everything-down serve 打开面板看进度）')
        if (t.status !== 'done') throw new Error(t.error || ('下载' + t.status))
        out = {
          kind: 'video', taskId: id, platform: t.platform, title: t.title,
          file: t.file, thumb: t.thumbnail, duration: t.duration, bytes: t.got
        }
        if (transcribe) {
          const tr = await api('/api/transcribe', { method: 'POST', body: { id: id } })
          if (tr.ok) {
            const dl = Date.now() + 180000
            while (Date.now() < dl) {
              await sleep(2000)
              const d2 = await api('/api/transcript?id=' + encodeURIComponent(id))
              if (d2 && d2.ok && d2.transcript) {
                out.transcriptText = String(d2.transcript.text || '')
                out.transcriptChars = Number(d2.transcript.chars) || out.transcriptText.length
                out.transcriptSegmentsCount = (d2.transcript.segments || []).length
                break
              }
            }
          }
        }
      }
    }

    if (wantJson) {
      process.stdout.write(JSON.stringify(out, null, 2) + '\n')
    } else {
      console.log('')
      if (out.kind === 'video') {
        console.log('  ' + c('g', '✓') + ' 下好了：《' + (out.title || '未命名') + '》')
        console.log('  文件：' + out.file)
        if (out.duration) console.log('  时长：' + out.duration + ' 秒 · ' + fmtSize(out.bytes))
        if (out.transcriptChars) console.log('  文案：' + out.transcriptChars + ' 字 / ' + (out.transcriptSegmentsCount || 0) + ' 段')
        if (out.status === 'queued') console.log('  ' + c('dim', '已入队，任务 id ' + out.taskId))
      } else if (out.kind === 'shop' || out.kind === 'gallery') {
        console.log('  ' + c('g', '✓') + ' 《' + (out.title || '') + '》')
        console.log('  保存 ' + out.saved + ' 个（失败 ' + out.failed + '）')
        console.log('  目录：' + out.dir)
      } else {
        console.log('  ' + c('g', '✓') + ' 已入队 ' + out.queued + ' 条' + (out.dup ? '，跳过重复 ' + out.dup : ''))
      }
      console.log('')
    }
  } finally {
    // 只有同步跑完才关自己拉起来的面板；若还有异步队列在后台跑则保留它继续下
    if (owned && !keepAliveForAsync && hasFlag(argv, '--keep-panel') === false) {
      try { owned.kill() } catch (e) {}
    }
  }
}

// ------------------------------------------------------------------ setup

async function cmdSetup(argv) {
  if (hasFlag(argv, '--help') || hasFlag(argv, '-h')) {
    console.log(`
  ${c('bold', 'everything-down setup')} ${c('dim', '[ffmpeg] [yt-dlp] [--force] [--json]')}

  免安装、免管理员权限地把缺的工具补到私有工具箱：
    ${c('dim', '~/.everything-down/bin')}（可用 ED_DATA_DIR 覆盖）

    ${c('dim', '不带目标 = 只补缺的；带目标 = 只补指定项；--force = 已装也重下')}
`)
    return
  }
  const asJson = hasFlag(argv, '--json')
  const force = hasFlag(argv, '--force')
  const wanted = argv.slice(1).filter(function (a) { return a === 'ffmpeg' || a === 'yt-dlp' })
  const list = wanted.length ? wanted : ['ffmpeg', 'yt-dlp'].filter(function (k) {
    return !(k === 'ffmpeg' ? findFfmpeg() : findYtdlp())
  })

  if (!list.length && !force) {
    if (asJson) process.stdout.write(JSON.stringify({ ok: true, message: '依赖已就绪', setup: getSetupState() }, null, 2) + '\n')
    else console.log('  ' + c('g', '✓') + ' ffmpeg / yt-dlp 都已就绪，无需补齐。')
    return
  }

  if (!asJson) {
    console.log('')
    console.log('  ' + c('bold', 'Everything Down') + ' ' + c('dim', 'v' + VERSION) + '  一键补齐：' + list.join('、'))
    console.log('  ' + c('dim', '下载到：' + getBinDir() + '（不写系统目录，不需要管理员权限）'))
    console.log('')
  }

  let lastLine = ''
  let state = null
  try {
    state = await setupTools({
      targets: list.length ? list : undefined,
      force: force,
      onProgress: function (st) {
        if (asJson) return
        const line = String(st.message || '')
        if (line && line !== lastLine) {
          lastLine = line
          process.stdout.write('\r  ' + c('dim', line.padEnd(48, ' ')))
        }
      }
    })
  } catch (e) {
    if (asJson) process.stdout.write(JSON.stringify({ ok: false, error: String((e && e.message) || e) }, null, 2) + '\n')
    else console.log('\n  ' + c('r', '✗') + ' 补齐失败：' + String((e && e.message) || e))
    process.exitCode = 1
    return
  }

  if (asJson) {
    process.stdout.write(JSON.stringify({
      ok: !state.error,
      message: state.message,
      binDir: getBinDir(),
      setup: state
    }, null, 2) + '\n')
  } else {
    process.stdout.write('\r' + ' '.repeat(54) + '\r')
    for (const key of ['ffmpeg', 'yt-dlp']) {
      const it = state.items[key] || {}
      const mark = it.status === 'ready' ? c('g', '✓') : c('r', '✗')
      console.log('  ' + mark + ' ' + key.padEnd(10, ' ') + c('dim', it.status === 'ready'
        ? (it.path + (it.version ? '  · ' + it.version : ''))
        : (it.error || it.message || it.status)))
    }
    console.log('')
    console.log(state.error ? ('  ' + c('y', state.message)) : ('  ' + c('g', '依赖已补齐，可立即使用（不用重启面板）。')))
  }
  if (state.error) process.exitCode = 1
}

// ------------------------------------------------------------------ 帮助 / 参数

function getFlag(argv, name) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name) {
      const next = argv[i + 1]
      if (next && String(next).indexOf('--') !== 0) return next
      return ''
    }
    if (String(argv[i]).indexOf(name + '=') === 0) return String(argv[i]).slice(name.length + 1)
  }
  return ''
}

function hasFlag(argv, name) {
  return argv.some(function (a) { return a === name })
}

function printHelp() {
  console.log(`
  ${c('bold', 'Everything Down')} ${c('dim', 'v' + VERSION)}
  ${c('dim', 'Agent-First 短视频 + 电商无水印素材引擎')}

  ${c('bold', '用法')}
    everything-down [serve] [--port 7788] [--open]    起本地工作台（不带参数默认 serve --open）
    everything-down mcp                               stdio 模式跑 MCP Server（给 AI 客户端接）
    everything-down setup [ffmpeg] [yt-dlp] [--force] 免安装一键补齐依赖（下到私有工具箱，免管理员）
    everything-down update [--check] [--json]         检查并一键更新到最新版
    everything-down doctor [--json]                   环境体检：缺什么、怎么装
    everything-down collect <url> [选项]              命令行一站式采集
    everything-down mcp-config [--client claude|cursor|codex|antigravity]
                                                      输出可直接粘贴的 MCP 客户端配置
    everything-down --version | -v                    看版本
    everything-down --help | -h                       看这份帮助

  ${c('bold', 'collect 选项')}
    --transcribe      下完自动提取文案
    --no-wait         只入队，不等下载完成
    --json            输出结构化 JSON（给脚本 / Agent 用）
    --port <n>        指定面板端口（默认从 7788 起找）
    --keep-panel      采集完不关闭临时拉起的后台面板

  ${c('bold', 'update 选项')}
    --check           只检查版本，不执行更新
    --json            输出 JSON（含 currentVersion / latestVersion / hasUpdate）

  ${c('bold', '示例')}
    everything-down collect "https://v.douyin.com/xxxxx/" --transcribe
    everything-down collect "https://item.taobao.com/item.htm?id=123" --json
    everything-down update --check
    everything-down doctor
    everything-down mcp-config --client cursor

  ${c('bold', '在 DSH 里用')}
    把本目录放进 DSH 插件目录即可作为插件运行，设置页会多出「Everything down」，
    并自动复用宿主的本地语音识别（免费、不联网）。
`)
}

// ------------------------------------------------------------------ main

async function main() {
  const argv = process.argv.slice(2)
  const first = argv[0] || ''

  if (first === '--version' || first === '-v' || first === 'version') {
    console.log(VERSION)
    return
  }
  if (first === '--help' || first === '-h' || first === 'help') {
    printHelp()
    return
  }

  if (first === 'serve' || first === '' || first === '.') return cmdServe(argv, first === '' || first === '.')
  if (first === 'mcp') return cmdMcp(argv)
  if (first === 'doctor') return cmdDoctor(argv)
  if (first === 'setup') return cmdSetup(argv)
  if (first === 'update' || first === 'upgrade') return cmdUpdate(argv)
  if (first === 'collect' || first === 'get' || first === 'dl') return cmdCollect(argv)
  if (first === 'mcp-config' || first === 'mcpconfig') return cmdMcpConfig(argv)

  console.error('未知命令：' + first)
  printHelp()
  process.exit(1)
}

main().catch(function (e) {
  console.error('出错了：' + String(e && e.stack ? e.stack : e))
  process.exit(1)
})
