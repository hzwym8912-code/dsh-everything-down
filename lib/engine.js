/**
 * Everything down — 下载引擎
 *
 * 浏览器常驻：一次启动、多次复用，省掉每次 1~2 秒的冷启动。
 * 早停：一旦抓到视频流立刻收工，不再傻等满时长。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, mkdirSync, statSync, createWriteStream, unlinkSync, renameSync, copyFileSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, basename, dirname } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

// 可执行文件探测：每次用到时动态查，装完立刻生效、无需重启。
// 查找顺序：环境变量 > 私有工具箱 <数据目录>/bin > PATH > WinGet Links > 常见安装位置 > WinGet Packages 浅扫描。
// 这里刻意不写任何个人路径：别的用户机器上那串路径根本不存在。
function commandInPath(name) {
  const dirs = String(process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':')
  const exts = process.platform === 'win32'
    ? String(process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';')
    : ['']
  for (const dir of dirs) {
    if (!dir) continue
    for (const ext of exts) {
      try {
        const full = join(dir, name + ext)
        if (existsSync(full)) return full
      } catch (e) {}
    }
  }
  return ''
}

const IS_WIN = process.platform === 'win32'

/** 私有工具箱：一键补齐的 ffmpeg / yt-dlp 都落在这里（支持 ED_DATA_DIR 隔离） */
export function getBinDir() {
  return join(process.env.ED_DATA_DIR || join(homedir(), '.everything-down'), 'bin')
}

function isExecutable(p) {
  try { return statSync(p).isFile() } catch (e) { return false }
}

function resolveCandidate(c) {
  if (!c) return ''
  if (c.indexOf('/') >= 0 || c.indexOf('\\') >= 0) return isExecutable(c) ? c : ''
  return commandInPath(c)
}

function localAppData() {
  return process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
}

function binNames(base) {
  return IS_WIN ? [base + '.exe', base] : [base]
}

function pythonScripts() {
  const out = []
  if (!IS_WIN) return out
  const root = join(localAppData(), 'Programs', 'Python')
  try {
    for (const n of readdirSync(root)) {
      if (/^Python\d/i.test(n)) out.push(join(root, n, 'Scripts', 'yt-dlp.exe'))
    }
  } catch (e) {}
  return out
}

let wingetScan = null
function wingetPackageMap() {
  if (!IS_WIN) return {}
  if (wingetScan && Date.now() - wingetScan.at < 60000) return wingetScan.map
  const map = {}
  const root = join(localAppData(), 'Microsoft', 'WinGet', 'Packages')
  const want = { 'ffmpeg.exe': 'ffmpeg', 'ffprobe.exe': 'ffprobe', 'yt-dlp.exe': 'yt-dlp' }
  const walk = function (dir, depth) {
    if (depth > 3) return
    let list = []
    try { list = readdirSync(dir, { withFileTypes: true }) } catch (e) { return }
    for (const ent of list) {
      if (ent.isDirectory()) { walk(join(dir, ent.name), depth + 1); continue }
      const key = want[ent.name]
      if (key && !map[key]) map[key] = join(dir, ent.name)
    }
  }
  walk(root, 0)
  wingetScan = { at: Date.now(), map: map }
  return map
}

const TOOL_CACHE = new Map()
const TOOL_TTL = 1500

/** 一键补齐成功后调用：清掉探测缓存，下一秒就认得新装好的工具 */
export function clearToolCache() {
  TOOL_CACHE.clear()
  wingetScan = null
}

const TOOL_SPEC = {
  ffmpeg: {
    env: 'ED_FFMPEG', base: 'ffmpeg', wingetKey: 'ffmpeg',
    common: ['C:/ffmpeg/bin/ffmpeg.exe', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']
  },
  ffprobe: {
    env: 'ED_FFPROBE', base: 'ffprobe', wingetKey: 'ffprobe',
    common: ['C:/ffmpeg/bin/ffprobe.exe', '/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', '/usr/bin/ffprobe']
  },
  ytdlp: {
    env: 'ED_YTDLP', base: 'yt-dlp', wingetKey: 'yt-dlp',
    common: [].concat(pythonScripts(), ['/opt/homebrew/bin/yt-dlp', '/usr/local/bin/yt-dlp', '/usr/bin/yt-dlp'])
  },
  chrome: {
    env: 'ED_CHROME',
    base: process.platform === 'win32' ? 'chrome' : 'google-chrome',
    aliases: ['msedge', 'chromium', 'chromium-browser'],
    common: [
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser'
    ]
  }
}

function computeTool(kind) {
  const spec = TOOL_SPEC[kind]
  // 1) 环境变量
  const fromEnv = resolveCandidate(process.env[spec.env])
  if (fromEnv) return fromEnv
  // 2) 私有工具箱（一键补齐落这里）
  for (const n of binNames(spec.base)) {
    const p = join(getBinDir(), n)
    if (isExecutable(p)) return p
  }
  // 3) PATH
  const inPath = commandInPath(spec.base)
  if (inPath) return inPath
  for (const alt of spec.aliases || []) {
    const hit = commandInPath(alt)
    if (hit) return hit
  }
  // 4) WinGet Links：刚跑完 winget 但当前进程 PATH 还没刷新时的兜底
  if (IS_WIN) {
    for (const n of binNames(spec.base)) {
      const p = join(localAppData(), 'Microsoft', 'WinGet', 'Links', n)
      if (isExecutable(p)) return p
    }
  }
  // 5) 常见安装位置
  for (const p of spec.common) if (isExecutable(p)) return p
  // 6) WinGet Packages 浅扫描（最多 3 层，带 60 秒缓存）
  if (IS_WIN && spec.wingetKey) {
    const hit = wingetPackageMap()[spec.wingetKey]
    if (hit && isExecutable(hit)) return hit
  }
  return ''
}

function findTool(kind) {
  const hit = TOOL_CACHE.get(kind)
  const now = Date.now()
  if (hit && now - hit.at < TOOL_TTL) return hit.path
  const path = computeTool(kind)
  TOOL_CACHE.set(kind, { path: path, at: now })
  return path
}

export function findChrome() { return findTool('chrome') }
export function findFfmpeg() { return findTool('ffmpeg') }
export function findFfprobe() { return findTool('ffprobe') }
export function findYtdlp() { return findTool('ytdlp') }

// 向后兼容：旧代码里还在 import 这几个常量（内部已全部改走动态查找）
const CHROME = [findChrome()].filter(Boolean)
const FFMPEG = [findFfmpeg() || 'ffmpeg']
const YTDLP = [findYtdlp() || 'yt-dlp']
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'
const WX_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.49(0x18003128) NetType/WIFI Language/zh_CN'

export function pick(list) {
  for (const p of list) {
    if (p.indexOf('/') >= 0 || p.indexOf('\\') >= 0) { if (existsSync(p)) return p }
    else return p
  }
  return list[list.length - 1]
}

/**
 * 浏览器到底找没找到。返回可用路径，找不到返回 ''。
 * 给面板和解析失败提示用：区分「链接没戏」和「你机器上压根没有浏览器」。
 */
export function browserFound() {
  return findChrome()
}

export function platformOf(url) {
  const u = String(url || '').toLowerCase()
  if (/ixigua\.com/.test(u)) return 'xigua'
  if (/douyin\.com|iesdouyin/.test(u)) return 'douyin'
  if (/kuaishou\.com|gifshow\.com|chenzhongtech/.test(u)) return 'kuaishou'
  if (/xiaohongshu\.com|xhslink/.test(u)) return 'xhs'
  if (/bilibili\.com|b23\.tv/.test(u)) return 'bilibili'
  if (/weibo\.(com|cn)/.test(u)) return 'weibo'
  if (/youtube\.com|youtu\.be/.test(u)) return 'youtube'
  if (/tiktok\.com/.test(u)) return 'tiktok'
  if (/x\.com|twitter\.com/.test(u)) return 'x'
  if (/instagram\.com/.test(u)) return 'instagram'
  if (/facebook\.com|fb\.watch/.test(u)) return 'facebook'
  return 'other'
}

export function extractUrl(text) {
  const m = String(text || '').match(/https?:\/\/[^\s"'<>()]+/)
  return m ? m[0].replace(/[，。、；：）】]+$/, '') : ''
}

function run(cmd, args, timeoutMs) {
  return new Promise(function (resolvePromise) {
    const child = spawn(cmd, args, { windowsHide: true })
    let out = ''
    let err = ''
    const timer = setTimeout(function () { try { child.kill('SIGKILL') } catch (e) {} }, timeoutMs || 600000)
    child.stdout.on('data', function (d) { out += d.toString('utf8') })
    child.stderr.on('data', function (d) { err += d.toString('utf8') })
    child.on('error', function (e) { clearTimeout(timer); resolvePromise({ code: -1, stdout: out, stderr: err + ' ' + e.message }) })
    child.on('close', function (c) { clearTimeout(timer); resolvePromise({ code: c, stdout: out, stderr: err }) })
  })
}

// ---------------------------------------------------------------- 常驻浏览器

let shared = null

async function waitCdp(port, tries) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/json/version')
      if (r.ok) return await r.json()
    } catch (e) { /* not ready */ }
    await new Promise(function (r) { setTimeout(r, 150) })
  }
  return null
}

// 浏览器档案：普通嗅探和作者主页共用同一份登录态。
// 抖音现在对未登录的临时浏览器会返回「Please wait...」验证页，抓不到视频；
// 用登录过的档案才能直接看到页面。档案被占用时退回临时档案。
const LOGIN_PROFILE = join(homedir(), '.everything-down', 'chrome')

async function ensureBrowser() {
  if (shared && shared.alive) return shared
  const chrome = findChrome()
  if (!chrome) throw new Error('没有找到 Chrome 或 Edge')
  if (chrome.indexOf('/') >= 0 || chrome.indexOf('\\') >= 0) {
    if (!existsSync(chrome)) throw new Error('浏览器路径不存在：' + chrome)
  }

  const flags = function (port, profile) {
    return [
      '--remote-debugging-port=' + port,
      '--user-data-dir=' + profile,
      '--headless=new', '--disable-gpu', '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-blink-features=AutomationControlled',
      '--disable-background-networking',
      '--no-first-run', '--no-default-browser-check',
      'about:blank'
    ]
  }

  const tryLaunch = async function (profile, keep) {
    try { mkdirSync(profile, { recursive: true }) } catch (e) {}
    const port = 9300 + Math.floor(Math.random() * 500)
    const child = spawn(chrome, flags(port, profile), { windowsHide: true, stdio: 'ignore' })
    // spawn 失败（没装浏览器、路径不对）会发 'error' 事件。
    // 不接住它 = 未捕获异常 = 整个宿主进程退出，所以这里必须挂。
    let spawnError = null
    child.on('error', function (e) { spawnError = e })
    child.on('exit', function () { /* 正常退出由 waitCdp/close 流程处理 */ })
    const ver = await waitCdp(port, keep ? 70 : 100)
    if (!ver) {
      try { child.kill('SIGKILL') } catch (e) {}
      if (!keep) { try { rmSync(profile, { recursive: true, force: true }) } catch (e) {} }
      throw new Error(spawnError
        ? ('浏览器启动失败：' + (spawnError.message || spawnError.code || 'spawn error'))
        : '浏览器启动失败（没等到调试端口，可能被安全软件拦了）')
    }
    return { child: child, ver: ver, port: port, profile: profile, keep: keep }
  }

  // 如果作者主页后台浏览器处于空闲状态且占着登录档案，先让它退场，避免嗅探被迫降级为未登录临时档案
  if (authorOwned && !authorBusyCount) {
    try { releaseAuthorBrowser() } catch (e) {}
    await sleep(400)
  }

  let launched = null
  try {
    // 优先登录档案：抖音未登录页面会被「Please wait...」挡住
    launched = await tryLaunch(LOGIN_PROFILE, true)
  } catch (e) {
    // 登录档案可能正被可见登录窗口或运行中的作者主页占用，退回临时档案
    launched = await tryLaunch(mkdtempSync(join(tmpdir(), 'ed-')), false)
  }
  const child = launched.child
  const ver = launched.ver
  const profile = launched.profile
  const keepProfile = launched.keep
  const ws = new WebSocket(ver.webSocketDebuggerUrl)
  try {
    await new Promise(function (resolvePromise, rejectPromise) {
      const timer = setTimeout(function () { rejectPromise(new Error('浏览器连接超时')) }, 10000)
      ws.addEventListener('open', function () { clearTimeout(timer); resolvePromise() })
      ws.addEventListener('error', function () { clearTimeout(timer); rejectPromise(new Error('浏览器连接失败')) })
    })
  } catch (e) {
    try { child.kill('SIGKILL') } catch (err) {}
    try { rmSync(profile, { recursive: true, force: true }) } catch (err) {}
    throw new Error('浏览器连接失败：' + (e && e.message ? e.message : e))
  }

  let seq = 0
  const pend = new Map()
  const handlers = new Map()  // sessionId -> fn

  ws.addEventListener('message', function (ev) {
    let m = null
    try { m = JSON.parse(ev.data) } catch (e) { return }   // 坏消息直接丢，不能让监听器抛
    if (!m) return
    if (m.id && pend.has(m.id)) {
      const p = pend.get(m.id); pend.delete(m.id)
      if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result)
      return
    }
    if (m.sessionId && handlers.has(m.sessionId)) {
      const fn = handlers.get(m.sessionId)
      try { fn(m) } catch (e) {}
    }
  })

  // 第 4 个参数可单独指定超时；Page.navigate 冷启动+短链跳转经常超过 15s，默认放宽到 30s
  const send = function (method, params, sessionId, timeoutMs) {
    const wait = Number(timeoutMs) > 0 ? Number(timeoutMs) : (method === 'Page.navigate' ? 30000 : 15000)
    return new Promise(function (res, rej) {
      const id = ++seq
      const timer = setTimeout(function () {
        if (!pend.has(id)) return
        pend.delete(id)
        rej(new Error('CDP 超时：' + method))
      }, wait)
      pend.set(id, {
        res: function (v) { clearTimeout(timer); res(v) },
        rej: function (e) { clearTimeout(timer); rej(e) }
      })
      try {
        ws.send(JSON.stringify({ id: id, method: method, params: params || {}, sessionId: sessionId }))
      } catch (e) {
        clearTimeout(timer)
        pend.delete(id)
        rej(e)
      }
    })
  }

  const api = {
    child: child,
    ws: ws,
    send: send,
    handlers: handlers,
    profile: profile,
    usingTempProfile: !keepProfile,
    // headless 的默认 UA 带 HeadlessChrome，淘宝能认出来；这里给出真实版本号
    realUA: (function () {
      const v = String((ver && ver.Browser) || '').replace(/^Chrome\//, '')
      if (!v) return ''
      return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + v + ' Safari/537.36'
    })(),
    alive: true,
    justCreated: true,
    lastUsed: Date.now(),
    close: function () {
      api.alive = false
      try { ws.close() } catch (e) {}
      try { child.kill('SIGKILL') } catch (e) {}
      // 登录档案不能删，删了下次又变成未登录
      if (!keepProfile) setTimeout(function () { try { rmSync(profile, { recursive: true, force: true }) } catch (e) {} }, 1500)
      if (shared === api) shared = null
    }
  }
  ws.addEventListener('close', function () {
    api.alive = false
    if (shared === api) shared = null
    // 浏览器断了就把所有等着回话的请求全部拒掉，否则下载任务会永久卡在 running
    for (const entry of pend.values()) {
      try { entry.rej(new Error('浏览器已断开')) } catch (e) {}
    }
    pend.clear()
  })

  shared = api
  return api
}

// 常驻浏览器只有一个，批量并发时多个页面会抢资源、互相拖死。
// 这里用一条串行队列，同一时刻只跑一个嗅探。
let sniffLock = Promise.resolve()
export function sniffOne(url, opts) {
  const run = sniffLock.then(function () { return sniff(url, opts) })
  sniffLock = run.then(function () {}, function () {})
  return run
}

export function shutdownBrowser() {
  if (shared) shared.close()
}

function kindOf(url, mime) {
  const m = String(mime || '').toLowerCase()
  const u = String(url || '').toLowerCase()
  if (m.indexOf('mpegurl') >= 0 || /\.m3u8(\?|$)/.test(u)) return 'hls'
  if (m.indexOf('audio/') === 0 || /media-audio|audio-und|audio-track/.test(u) || /\.(m4a|mp3|aac)(\?|$)/.test(u)) return 'audio'
  if (/\.ts(\?|$)/.test(u) || m.indexOf('mp2t') >= 0) return 'segment'
  // B 站 DASH：xxx-1-30216.m4s 这类是音频轨，其余 qn 是视频轨
  if (/-1-302\d{2}\.m4s/.test(u)) return 'audio'
  if (/-1-\d+\.m4s/.test(u)) return 'video'
  if (m.indexOf('video/') === 0 || /media-video|\.(mp4|m4v|mov|flv)(\?|$)/.test(u)) return 'video'
  if (m.indexOf('image/') === 0) return 'image'
  return null
}

const photos = new Map()
export function photosFound() { return [...photos.values()] }
export function resetPhotos() { photos.clear() }

function isGenericPageTitle(t) {
  const s = String(t || '').trim()
  if (!s) return true
  return /^(抖音|抖音-记录美好生活|快手|小红书|哔哩哔哩|bilibili|西瓜视频|微博|Please wait|Just a moment|about:blank)/i.test(s) && s.length < 18
}

function collectPhotos(node, depth, targetMap) {
  const store = targetMap || photos
  if (!node || typeof node !== 'object' || (depth || 0) > 6) return
  if (Array.isArray(node)) {
    for (const x of node) collectPhotos(x, (depth || 0) + 1, store)
    return
  }
  const id = node.photoId || node.id || ''
  const caption = node.caption || node.title || ''
  const urls = []
  const pickUrl = function (v) {
    if (typeof v === 'string' && /^https?:\/\/.+\.(mp4|m3u8)/i.test(v)) urls.push(v)
    if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) {
        if (typeof v[k] === 'string' && /^https?:\/\/.+\.(mp4|m3u8)/i.test(v[k])) urls.push(v[k])
      }
    }
  }
  pickUrl(node.photoUrl); pickUrl(node.srcNoMark); pickUrl(node.playUrl)
  pickUrl(node.manifest); pickUrl(node.adaptationSet); pickUrl(node.representation)
  if (id && urls.length) {
    store.set(String(id), { photoId: String(id), caption: String(caption).slice(0, 120), urls: [...new Set(urls)].slice(0, 6) })
  }
  for (const k of Object.keys(node)) {
    if (node[k] && typeof node[k] === 'object') collectPhotos(node[k], (depth || 0) + 1, store)
  }
}

/**
 * 打开页面嗅探媒体地址。
 * opts: { waitMs, userAgent, mobile, earlyStop }
 * earlyStop = true 时，一旦出现视频流就提前收工（默认开启）。
 */
export async function sniff(url, opts) {
  const o = opts || {}
  const b = await ensureBrowser()
  const coldStart = !!b.justCreated
  // 注意：这里先不清 justCreated。只有 Page.navigate 真正成功后才算「这次冷启动已消费」，
  // 否则第一次导航超时后重试会丢掉冷启动加时。
  // 浏览器刚启动那一次，页面首屏更慢，给一点额外时间
  const maxWait = Number(o.waitMs || 15000) + (coldStart ? 7000 : 0)
  b.lastUsed = Date.now()

  const found = new Map()
  const localPhotos = new Map()
  const jsonIds = []
  let title = ''
  let earlySrc = ''
  let earlyTitle = ''
  let pageDuration = 0
  let pagePoster = ''
  let firstMediaAt = 0

  let targetId = ''
  let sid = ''

  const cleanupTarget = async function () {
    if (!sid && !targetId) return
    if (sid) b.handlers.delete(sid)
    if (targetId) {
      try { await b.send('Target.closeTarget', { targetId: targetId }) } catch (e) {}
    }
  }

  try {
    const created = await b.send('Target.createTarget', { url: 'about:blank' })
    targetId = created.targetId
    const attached = await b.send('Target.attachToTarget', { targetId: targetId, flatten: true })
    sid = attached.sessionId

    b.handlers.set(sid, function (m) {
      if (m.method === 'Network.responseReceived') {
        const r = m.params.response
        const kind = kindOf(r.url, r.mimeType)
        const junk = /douyinstatic\.com|\/obj\/douyin-pc-web\/|uuu_265|\/aweme\/v1\/web\//i.test(r.url)
        if (kind && kind !== 'image' && kind !== 'segment' && !junk && !found.has(r.url)) {
          found.set(r.url, { kind: kind, url: r.url, mime: r.mimeType || '', size: 0 })
          if ((kind === 'video' || kind === 'hls') && !firstMediaAt) firstMediaAt = Date.now()
        }
        const mt = String(r.mimeType || '')
        if ((/json/.test(mt) || /graphql|\/rest\//i.test(r.url)) && jsonIds.length < 12) {
          jsonIds.push({ id: m.params.requestId, url: r.url })
        }
      }
    })

    await b.send('Network.enable', {}, sid)
    await b.send('Page.enable', {}, sid)
    await b.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'Object.defineProperty(navigator,"webdriver",{get:()=>undefined});'
    }, sid)
    if (o.mobile) {
      await b.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }, sid)
    }
    await b.send('Emulation.setUserAgentOverride', { userAgent: o.userAgent || b.realUA || UA, platform: o.mobile ? 'iPhone' : 'Win32' }, sid)
    await b.send('Page.navigate', { url: url }, sid)
    // 导航真正成功，冷启动加时才算用掉
    b.justCreated = false

    const startedAt = Date.now()
    let playTriggered = false

    // 轮询：抓够就停，不等满
    while (Date.now() - startedAt < maxWait) {
      await new Promise(function (r) { setTimeout(r, 350) })

      if (!earlySrc) {
        try {
          const e = await b.send('Runtime.evaluate', {
            expression: 'JSON.stringify({src:((document.querySelector("video")||{}).currentSrc)||"", t:document.title})',
            returnByValue: true
          }, sid)
          const v = JSON.parse((e.result || {}).value || '{}')
          const fake = /douyinstatic|uuu_265|\/obj\/douyin-pc-web\//i.test(String(v.src || ''))
          if (v.src && /^https?:/.test(v.src) && !fake) { earlySrc = v.src; earlyTitle = String(v.t || '') }
        } catch (e) { /* ignore */ }
      }

      const wait = Date.now() - startedAt
      if (!playTriggered && wait > (o.mobile ? 2500 : 4000)) {
        playTriggered = true
        try {
          await b.send('Runtime.evaluate', {
            expression: '(() => { const vs = document.querySelectorAll("video"); vs.forEach(v => { try { v.muted = true; v.play().catch(() => {}) } catch (e) {} }); return vs.length })()',
            returnByValue: true
          }, sid)
        } catch (e) { /* ignore */ }
      }

      if (o.earlyStop !== false) {
        // 移动端页面（快手）是单个合并 mp4，currentSrc 一出现就够用了
        if (o.mobile && earlySrc) break
        const hasVideo = [...found.values()].some(function (m) { return m.kind === 'video' || m.kind === 'hls' })
        const hasAudio = [...found.values()].some(function (m) { return m.kind === 'audio' })
        // 视频到手后再给 1.2 秒收音轨，然后收工
        if (hasVideo && (hasAudio || earlySrc) && firstMediaAt && Date.now() - firstMediaAt > 1200) break
        if (hasVideo && Date.now() - firstMediaAt > 2500) break
      }
    }

    try {
      const t = await b.send('Runtime.evaluate', {
        expression: 'JSON.stringify({t:document.title, d:(document.querySelector("video")||{}).duration||0, p:(document.querySelector("video")||{}).poster||""})',
        returnByValue: true
      }, sid)
      const v = JSON.parse((t.result || {}).value || '{}')
      title = String(v.t || '')
      pageDuration = Number(v.d || 0)
      pagePoster = String(v.p || '')
    } catch (e) { /* ignore */ }

    for (const item of jsonIds) {
      try {
        const body = await b.send('Network.getResponseBody', { requestId: item.id }, sid)
        const text = String(body.body || '')
        if (text.length < 40 || text.length > 3000000) continue
        collectPhotos(JSON.parse(text), 0, localPhotos)
      } catch (e) { /* 拿不到就跳过 */ }
    }
  } catch (e) {
    const msg = String((e && e.message) || e)
    // 僵死会话：建页/挂载/导航超时，或浏览器已断开。
    // 主动关掉这个异常常驻实例，下一次自动重试会起一个全新的健康浏览器，而不是在它身上连撞。
    const dead = /CDP 超时：(Target\.createTarget|Target\.attachToTarget|Page\.navigate)/.test(msg) ||
      /浏览器已断开|Target closed|WebSocket is not open/i.test(msg)
    if (dead) {
      try { b.close() } catch (x) {}
    }
    throw e
  } finally {
    try { await cleanupTarget() } catch (e) {}
  }

  const media = [...found.values()]
  const cdn = function (u) { return /douyinvod|kwaicdn|ndcimgs|yximgs|kuaishou|chenzhongtech/i.test(u) ? 0 : 1 }
  const order = { video: 0, hls: 1, audio: 2 }
  media.sort(function (a, b2) {
    const d = (order[a.kind] === undefined ? 9 : order[a.kind]) - (order[b2.kind] === undefined ? 9 : order[b2.kind])
    if (d !== 0) return d
    return cdn(a.url) - cdn(b2.url)
  })

  const bestTitle = (!isGenericPageTitle(title) ? title : '') || (!isGenericPageTitle(earlyTitle) ? earlyTitle : '') || title || earlyTitle
  return {
    title: bestTitle,
    media: media,
    duration: pageDuration,
    poster: pagePoster,
    currentSrc: earlySrc,
    photos: [...localPhotos.values()],
    usingTempProfile: !!b.usingTempProfile,
    elapsedMs: Math.round(Date.now() - (firstMediaAt || Date.now()))
  }
}

// ------------------------------------------------------------------ 下载

function httpFail(status) {
  const e = new Error('HTTP ' + status)
  e.httpStatus = status
  return e
}

/**
 * 下载一次（内部用）：先写 .part，支持 Range 续传，写完再改名成正式文件。
 * 失败时 .part 会留着，下次调用自动从断点接着下。
 */
async function downloadOnce(url, file, o) {
  const part = file + '.part'
  mkdirSync(dirname(file), { recursive: true })
  const headers = {
    'user-agent': o.userAgent || UA,
    referer: o.referer || 'https://www.douyin.com/',
    accept: '*/*'
  }
  let startByte = 0
  try {
    if (existsSync(part)) {
      const s = statSync(part).size
      if (s > 0) startByte = s
    }
  } catch (e) {}
  if (startByte > 0) headers.range = 'bytes=' + startByte + '-'

  if (o.signal && o.signal.aborted) {
    const ce = new Error('任务已取消')
    ce.cancelled = true
    throw ce
  }
  const r = await fetch(url, { headers, signal: o.signal })
  // 416：说明 .part 已经是完整文件（上一次改名失败留下的），直接收尾
  if (r.status === 416 && startByte > 0) {
    try { await r.body?.cancel() } catch (e) {}
    try { renameSync(part, file); return { size: startByte, total: startByte, resumed: true } } catch (e) {}
  }
  if (!r.ok && r.status !== 206) throw httpFail(r.status)
  if (!r.body) throw new Error('服务器没有返回数据')

  let total = 0
  if (r.status === 206) {
    const cr = r.headers.get('content-range') || ''
    const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(cr)
    if (!m || Number(m[1]) !== startByte) {
      try { await r.body.cancel() } catch (e) {}
      throw new Error('续传区间对不上，重新下载')
    }
    total = Number(m[3]) || 0
    if (total && startByte >= total) {
      try { await r.body.cancel() } catch (e) {}
      try { renameSync(part, file); return { size: startByte, total: total, resumed: true } } catch (e) {}
    }
  } else {
    // 200：服务端没理 Range，返回的是完整内容，从头写
    if (startByte > 0) { try { unlinkSync(part) } catch (e) {} }
    startByte = 0
    total = Number(r.headers.get('content-length') || 0)
  }

  let got = startByte
  if (o.onProgress) { try { o.onProgress(got, total) } catch (e) {} }
  const stream = Readable.fromWeb(r.body)
  stream.on('data', function (chunk) {
    got += chunk.length
    if (o.onProgress) o.onProgress(got, total)
  })
  await pipeline(stream, createWriteStream(part, { flags: startByte > 0 ? 'a' : 'w' }), o.signal ? { signal: o.signal } : undefined)

  // CDN 中途断流 HTTP 层不报错，必须自己核对大小；对不上就抛，交给上层重试（.part 留着）
  let size = 0
  try { size = statSync(part).size } catch (e) {}
  if (total > 0 && size < total * 0.98) {
    throw new Error('下载不完整（' + Math.round(size / 1024) + 'KB / ' + Math.round(total / 1024) + 'KB）')
  }
  try {
    renameSync(part, file)
  } catch (e) {
    copyFileSync(part, file)
    try { unlinkSync(part) } catch (err) {}
  }
  return { size: size, total: total, resumed: startByte > 0 }
}

/**
 * 下载文件（外层）：断点续传 + 网络类错误自动重试。
 * 4xx（直链过期这类）不重试，直接抛给上层去重新解析。
 */
export async function downloadFile(url, file, opts) {
  const o = opts || {}
  const tries = Math.max(1, Number(o.retries || 3))
  let lastErr = null
  for (let i = 0; i < tries; i++) {
    try {
      return await downloadOnce(url, file, o)
    } catch (e) {
      if ((o.signal && o.signal.aborted) || e.cancelled || e.name === 'AbortError') {
        const ce = new Error('任务已取消')
        ce.cancelled = true
        throw ce
      }
      lastErr = e
      const st = Number(e.httpStatus || 0)
      const permanent = st >= 400 && st < 500 && st !== 408 && st !== 429
      if (permanent) break
      if (i < tries - 1) await new Promise(function (r) { setTimeout(r, 600 * Math.pow(2, i)) })
    }
  }
  throw lastErr
}

export async function merge(video, audio, out) {
  const r = await run(findFfmpeg() || 'ffmpeg', ['-y', '-loglevel', 'error', '-i', video, '-i', audio, '-c', 'copy', '-movflags', '+faststart', out], 900000)
  if (r.code !== 0) throw new Error('合并失败：' + r.stderr.slice(-300))
  return out
}

/** 从视频里提取 MP3（只留声音，不要画面） */
export async function extractAudio(video, out) {
  const r = await run(findFfmpeg() || 'ffmpeg', ['-y', '-loglevel', 'error', '-i', video, '-vn', '-acodec', 'libmp3lame', '-q:a', '2', out], 900000)
  if (r.code !== 0) throw new Error('提取音频失败：' + r.stderr.slice(-300))
  return out
}

/** 从本地视频抽一帧持久化缩略图（避免在线封面链接几天后 403 裂图） */
export async function extractThumb(video, out) {
  if (!video || !existsSync(video)) return false
  try { mkdirSync(dirname(out), { recursive: true }) } catch (e) {}
  let r = await run(findFfmpeg() || 'ffmpeg', ['-y', '-loglevel', 'error', '-ss', '00:00:01', '-i', video, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', out], 18000)
  if (r.code !== 0 || !existsSync(out) || statSync(out).size < 200) {
    r = await run(findFfmpeg() || 'ffmpeg', ['-y', '-loglevel', 'error', '-ss', '00:00:00', '-i', video, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', out], 18000)
  }
  return existsSync(out) && statSync(out).size >= 200
}

// ------------------------------------------------------------------ 按句精准切片（v1.4.0）

const AUDIO_EXT_RE = /\.(m4a|mp3|aac|wav|flac|ogg|opus)$/i

/** 秒 → SRT 时间戳 00:00:00,000 */
function srtStamp(sec) {
  const s = Math.max(0, Number(sec) || 0)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = Math.floor(s % 60)
  const ms = Math.round((s - Math.floor(s)) * 1000)
  const p2 = function (n) { return ('0' + n).slice(-2) }
  return p2(h) + ':' + p2(m) + ':' + p2(ss) + ',' + ('00' + Math.min(999, ms)).slice(-3)
}

/**
 * 从文稿分段里取落在 [startSec, endSec] 的字幕，时间戳归零到 0s 起。
 * 返回 { cues: [{start,end,text}], srt, text }；没有分段时 cues 为空。
 */
export function sliceSrtForRange(segments, startSec, endSec) {
  const from = Math.max(0, Number(startSec) || 0)
  const to = Math.max(from + 0.1, Number(endSec) || 0)
  const list = Array.isArray(segments) ? segments : []
  const cues = []
  const collect = function (strictStart) {
    cues.length = 0
    for (const s of list) {
      const a = Number(s.start || 0)
      const b = Number(s.end == null ? a + 2 : s.end)
      if (b <= from || a >= to) continue
      if (strictStart && a < from - 0.15) continue
      const st = Math.max(a, from) - from
      const en = Math.max(st + 0.3, Math.min(b, to) - from)
      const t = String(s.text || '').trim()
      if (!t) continue
      cues.push({ start: Math.round(st * 1000) / 1000, end: Math.round(en * 1000) / 1000, text: t })
    }
  }
  // 优先只收录起点落在切片内的完整句子，避免把前一句的半截尾巴带进首条字幕
  collect(true)
  if (!cues.length) collect(false)
  const srt = cues.map(function (c, i) {
    return (i + 1) + '\n' + srtStamp(c.start) + ' --> ' + srtStamp(c.end) + '\n' + c.text
  }).join('\n\n') + (cues.length ? '\n' : '')
  return { cues: cues, srt: srt, text: cues.map(function (c) { return c.text }).join('\n') }
}

/**
 * 用本机 ffmpeg 精准截取 [startSec, endSec]，输出无水印 MP4（或音频片段）。
 * 帧精确：-ss 放在 -i 后面慢一点但不会首帧黑屏/花屏；单次上限 600 秒防误操作。
 */
export async function clipVideoSegment(videoFile, startSec, endSec, outFile, opts) {
  const o = opts || {}
  if (!videoFile || !existsSync(videoFile)) {
    const e = new Error('原视频文件不存在')
    e.code = 'ENOENT_MEDIA'
    throw e
  }
  const from = Math.max(0, Number(startSec) || 0)
  let dur = (Number(endSec) || 0) - from
  if (!(dur > 0)) dur = 1
  dur = Math.max(1, Math.min(600, dur))
  ensureDirFor(outFile)
  const isAudio = AUDIO_EXT_RE.test(String(videoFile))
  const args = ['-y', '-loglevel', 'error', '-ss', String(Math.round(from * 1000) / 1000), '-i', videoFile, '-t', String(Math.round(dur * 1000) / 1000)]
  if (isAudio) {
    args.push('-vn', '-c:a', 'aac', '-b:a', '192k')
  } else {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-movflags', '+faststart')
  }
  args.push(outFile)
  const r = await run(findFfmpeg() || 'ffmpeg', args, 900000)
  if (r.code !== 0) throw new Error('ffmpeg 切片失败：' + String(r.stderr || '').trim().split('\n').slice(-2).join(' ').slice(0, 200))
  if (!existsSync(outFile) || statSync(outFile).size < 1000) throw new Error('切片输出为空，可能是原视频已损坏')
  return { ok: true, file: outFile, bytes: statSync(outFile).size, duration: Math.round(dur) }
}

function ensureDirFor(file) {
  try { mkdirSync(dirname(file), { recursive: true }) } catch (e) {}
}

/**
 * yt-dlp 的公共参数。
 * proxy 来自设置（国内不填；要用境外平台时填本机代理，比如 http://127.0.0.1:7890，
 * 开了全局 VPN 就不用填）。
 */export function ytdlpArgs(settings, extra) {
  const a = ['--no-warnings', '--no-playlist']
  const proxy = String((settings && settings.proxy) || '').trim()
  if (proxy) a.push('--proxy', proxy)
  return extra ? a.concat(extra) : a
}

/**
 * TikTok 专用：必须伪装 Chrome 的 TLS 指纹，否则网页接口返回壳页面
 * （报 Unexpected response from webpage request）。
 * 需要本机 Python 装了 curl_cffi，没装的话 yt-dlp 会直接报错，回退到浏览器嗅探。
 */
export function tiktokArgs(settings, extra) {
  return ytdlpArgs(settings, ['--impersonate', 'chrome']).concat(extra || [])
}

export function safeName(name) {
  return String(name || '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[，。！？、；：""''《》【】（）!?,;:()]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .trim()
    .slice(0, 42) || ('video_' + Date.now())
}

// ------------------------------------------------------------------ 作者主页
//
// 抖音主页列表是页面自己算签名的：直接请求 /aweme/v1/web/aweme/post/ 会被
// ArgusSecurityPlugin 拦成 403，所以照旧用浏览器打开页面，截它自己发的请求，
// 再靠滚动翻页。未登录时平台只给首页那几条（has_more=0），要完整列表必须登录，
// 所以这里的浏览器用户目录是固定的，登录态能留到下次。

const DATA_DIR_ED = join(homedir(), '.everything-down')
// v1.4.1：测试隔离——自动化测试可用 ED_AUTHOR_PROFILE / ED_AUTHOR_PORT 指到沙盒档案与独立端口，
// 绝不碰用户真实登录档案（~/.everything-down/chrome）和 9334 端口。
export const AUTHOR_PROFILE = process.env.ED_AUTHOR_PROFILE
  ? String(process.env.ED_AUTHOR_PROFILE)
  : join(DATA_DIR_ED, 'chrome')
const AUTHOR_PORT = Number(process.env.ED_AUTHOR_PORT) || 9334

let authorConn = null
let authorOwned = null
let authorBusyCount = 0

function releaseAuthorBrowser() {
  if (authorIdleTimer) { clearTimeout(authorIdleTimer); authorIdleTimer = null }
  if (authorConn) { try { authorConn.close() } catch (e) {} authorConn = null }
  if (authorOwned) { try { authorOwned.kill('SIGKILL') } catch (e) {} authorOwned = null }
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms) }) }

async function cdpVersionOnce(port) {
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/json/version')
    if (r.ok) return await r.json()
  } catch (e) {}
  return null
}

async function connectCdp(ver) {
  const ws = new WebSocket(ver.webSocketDebuggerUrl)
  await new Promise(function (resolvePromise, rejectPromise) {
    const timer = setTimeout(function () { rejectPromise(new Error('浏览器连接超时')) }, 10000)
    ws.addEventListener('open', function () { clearTimeout(timer); resolvePromise() })
    ws.addEventListener('error', function () { clearTimeout(timer); rejectPromise(new Error('浏览器连接失败')) })
  })
  let seq = 0
  const pend = new Map()
  const handlers = new Map()
  ws.addEventListener('message', function (ev) {
    let m = null
    try { m = JSON.parse(ev.data) } catch (e) { return }
    if (!m) return
    if (m.id && pend.has(m.id)) {
      const p = pend.get(m.id); pend.delete(m.id)
      if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result)
      return
    }
    if (m.sessionId && handlers.has(m.sessionId)) {
      try { handlers.get(m.sessionId)(m) } catch (e) {}
    }
  })
  const api = {
    ws: ws, handlers: handlers, alive: true,
    send: function (method, params, sessionId) {
      return new Promise(function (res, rej) {
        const id = ++seq
        const timer = setTimeout(function () {
          if (!pend.has(id)) return
          pend.delete(id)
          rej(new Error('CDP 超时：' + method))
        }, 15000)
        pend.set(id, {
          res: function (v) { clearTimeout(timer); res(v) },
          rej: function (e) { clearTimeout(timer); rej(e) }
        })
        try {
          ws.send(JSON.stringify({ id: id, method: method, params: params || {}, sessionId: sessionId }))
        } catch (e) {
          clearTimeout(timer)
          pend.delete(id)
          rej(e)
        }
      })
    },
    close: function () { api.alive = false; try { ws.close() } catch (e) {} }
  }
  ws.addEventListener('close', function () {
    api.alive = false
    for (const entry of pend.values()) {
      try { entry.rej(new Error('浏览器已断开')) } catch (e) {}
    }
    pend.clear()
  })
  return api
}

/** 作者主页专用浏览器：固定端口 + 固定用户目录；已经开着就复用 */
async function authorSession() {
  if (authorConn && authorConn.alive) return authorConn
  let ver = await cdpVersionOnce(AUTHOR_PORT)
  if (!ver) {
    // 后台嗅探浏览器正占着登录档案时先让它退场，否则主页浏览器起不来
    if (shared && shared.alive && !shared.usingTempProfile) {
      try { shutdownBrowser() } catch (e) {}
      await sleep(500)
    }
    const chrome = findChrome()
    if (!chrome) throw new Error('没有找到 Chrome 或 Edge')
    mkdirSync(AUTHOR_PROFILE, { recursive: true })
    const child = spawn(chrome, [
      '--remote-debugging-port=' + AUTHOR_PORT,
      '--user-data-dir=' + AUTHOR_PROFILE,
      '--headless=new', '--disable-gpu', '--mute-audio',
      '--window-size=1400,1100',
      '--disable-blink-features=AutomationControlled',
      '--no-first-run', '--no-default-browser-check',
      'about:blank'
    ], { windowsHide: true, stdio: 'ignore' })
    let spawnError = null
    child.on('error', function (e) { spawnError = e })
    authorOwned = child
    for (let i = 0; i < 100; i++) {
      ver = await cdpVersionOnce(AUTHOR_PORT)
      if (ver) break
      await sleep(150)
    }
    if (!ver) {
      try { child.kill('SIGKILL') } catch (e) {}
      authorOwned = null
      throw new Error(spawnError
        ? ('主页浏览器启动失败：' + (spawnError.message || spawnError.code || 'spawn error'))
        : '主页浏览器没起来（可能登录窗口还开着占着目录，先关掉它）')
    }
  }
  const conn = await connectCdp(ver)
  authorConn = conn
  return conn
}

// 自己拉起来的浏览器别一直常驻：3 分钟没人用就关掉（登录态在磁盘上，下次照样有）
let authorIdleTimer = null
function scheduleAuthorIdleClose() {
  if (authorIdleTimer) clearTimeout(authorIdleTimer)
  authorIdleTimer = setTimeout(function () {
    if (!authorOwned) return
    try { if (authorConn) authorConn.close() } catch (e) {}
    authorConn = null
    try { authorOwned.kill('SIGKILL') } catch (e) {}
    authorOwned = null
  }, 180000)
}

/** 开一个可见窗口让用户扫码登录（登录态写进固定用户目录，下次直接复用） */
/** 登录窗口如果开在屏幕外（负坐标），用 CDP 把它挪回可见区域。
 *  Chrome 会把窗口位置记在档案里：一旦某次窗口跑到了负坐标
 *  （比如之前用 --window-position=-2400,-2400 把窗口挪到屏幕外做测试），
 *  之后每次打开的登录窗口都会继承那个位置，用户根本看不到窗口。
 *  扫码窗口必须让人看见，所以启动后统一校正一次。 */
async function ensureWindowVisible(port, want) {
  const ver = await cdpVersionOnce(port)
  if (!ver) return { moved: false, reason: 'no-cdp' }
  let conn = null
  try {
    conn = await connectCdp(ver)
    const list = await conn.send('Target.getTargets', {})
    const page = (list.targetInfos || []).filter(function (t) {
      return t.type === 'page' && !/^devtools:/i.test(String(t.url || ''))
    })[0]
    if (!page) return { moved: false, reason: 'no-page' }
    const w = await conn.send('Browser.getWindowForTarget', { targetId: page.targetId })
    const b = (w && w.bounds) || {}
    const left = Number(b.left)
    const top = Number(b.top)
    const ww = Number(b.width) || 0
    const wh = Number(b.height) || 0
    // 负坐标或者离谱的大坐标 = 在屏幕外；宽高为 0 也可能是坏状态
    const off = !isFinite(left) || !isFinite(top) ||
      left < 0 || top < 0 || left > 4000 || top > 3000 ||
      ww <= 0 || wh <= 0
    if (!off) return { moved: false, bounds: b }

    // 最大化/最小化状态下 setWindowBounds 会直接报错，先恢复普通状态
    try {
      await conn.send('Browser.setWindowBounds', {
        windowId: w.windowId, bounds: { windowState: 'normal' }
      })
    } catch (e) {}

    const nb = {
      left: (want && want.left) || 80,
      top: (want && want.top) || 60,
      width: (want && want.width) || 1260,
      height: (want && want.height) || 900,
      windowState: 'normal'
    }
    await conn.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: nb })
    return { moved: true, from: b, to: nb }
  } catch (e) {
    return { moved: false, error: String((e && e.message) || e) }
  } finally {
    if (conn) { try { conn.close() } catch (e) {} }
  }
}

/** 浏览器刚起来时窗口可能还没建好，后台守在旁边，一看到窗口在屏幕外就挪回来。
 *  不阻塞调用方，最多盯 10 秒。 */
function ensureWindowVisibleSoon(port, want) {
  ;(async function () {
    for (let i = 0; i < 25; i++) {
      await sleep(400)
      try {
        const r = await ensureWindowVisible(port, want)
        // 检查成功（不管挪没挪）就收工
        if (r && (r.moved || r.bounds)) {
          if (r.moved) {
            try {
              console.error('[everything-down] 登录窗口原来在屏幕外 ' + JSON.stringify(r.from) + '，已挪到 ' + JSON.stringify(r.to))
            } catch (e) {}
          }
          return
        }
      } catch (e) {}
    }
  })().catch(function () {})
}

export async function openAuthorLogin(platform) {
  const plat = platform === 'bilibili' ? 'bilibili' : 'douyin'
  const targetUrl = plat === 'bilibili' ? 'https://passport.bilibili.com/login' : 'https://www.douyin.com/'
  try { shutdownBrowser() } catch (e) {}
  releaseAuthorBrowser()
  await sleep(600)
  const ver = await cdpVersionOnce(AUTHOR_PORT)
  if (ver) {
    const conn = await connectCdp(ver)
    try { await conn.send('Target.createTarget', { url: targetUrl }) } catch (e) {}
    authorConn = conn
    ensureWindowVisibleSoon(AUTHOR_PORT, { left: 80, top: 60, width: 1260, height: 900 })
    return { ok: true, reused: true, platform: plat }
  }
  const chrome = findChrome()
  if (!chrome) throw new Error('没有找到 Chrome 或 Edge')
  mkdirSync(AUTHOR_PROFILE, { recursive: true })
  const child = spawn(chrome, [
    '--remote-debugging-port=' + AUTHOR_PORT,
    '--user-data-dir=' + AUTHOR_PROFILE,
    '--no-first-run', '--no-default-browser-check',
    '--window-position=80,60',
    '--window-size=1260,900',
    '--new-window', targetUrl
  ], { detached: true, stdio: 'ignore', windowsHide: false })
  child.on('error', function (e) {
    // 扫码窗口起不来不能把宿主带崩：记一笔，让上层提示用户手动开浏览器
    try { console.error('[everything-down] 登录窗口启动失败: ' + (e && e.message ? e.message : e)) } catch (err) {}
  })
  child.unref()
  // --window-position 对已有档案的 Chrome 经常不生效（它会恢复上次记的位置），
  // 所以起完再通过 CDP 校正一次
  ensureWindowVisibleSoon(AUTHOR_PORT, { left: 80, top: 60, width: 1260, height: 900 })
  return { ok: true, reused: false, platform: plat }
}

/** 读 cookie 判断有没有登录（同一份登录档案里同时看抖音与 B 站）；同时检查 AUTHOR_PORT 与存活中的登录档案嗅探浏览器 */
export async function authorLoginState() {
  const readCookies = async function (conn) {
    let targetId = ''
    try {
      const t = await conn.send('Target.createTarget', { url: 'about:blank' })
      targetId = t.targetId
      const att = await conn.send('Target.attachToTarget', { targetId: targetId, flatten: true })
      const r = await conn.send('Network.getCookies', {
        urls: ['https://www.douyin.com/', 'https://www.bilibili.com/']
      }, att.sessionId)
      const cookies = r.cookies || []
      const names = cookies.map(function (c) { return c.name })
      const douyin = names.indexOf('sessionid') >= 0 || names.indexOf('sessionid_ss') >= 0
      const bilibili = cookies.some(function (c) {
        return c.name === 'SESSDATA' && String(c.value || '').trim().length > 0 && /bilibili\.com$/i.test(String(c.domain || ''))
      })
      return { known: true, loggedIn: douyin, douyin: douyin, bilibili: bilibili }
    } finally {
      if (targetId) { try { await conn.send('Target.closeTarget', { targetId: targetId }) } catch (e) {} }
    }
  }
  const none = { known: false, loggedIn: false, douyin: false, bilibili: false }
  const ver = await cdpVersionOnce(AUTHOR_PORT)
  if (ver) {
    let conn = null
    try {
      conn = await connectCdp(ver)
      return await readCookies(conn)
    } catch (e) {
      return none
    } finally {
      if (conn) { try { conn.close() } catch (e) {} }
    }
  }
  if (shared && shared.alive && !shared.usingTempProfile) {
    try {
      return await readCookies(shared)
    } catch (e) {}
  }
  return none
}

function awemeToVideo(a) {
  const v = a.video || {}
  const first = function (obj) { return ((obj || {}).url_list || [])[0] || '' }
  let play = first(v.play_addr) || first(v.play_addr_h264) || first(v.play_addr_265)
  const rates = Array.isArray(v.bit_rate) ? v.bit_rate : []
  for (const b of rates) { if (!play) play = first(b.play_addr) }
  const cover = first(v.cover) || first(v.origin_cover) || first(v.dynamic_cover) || first(v.raw_cover)
  const imgs = Array.isArray(a.images) ? a.images : []
  const imageUrls = imgs.map(function (im) {
    const list = (im && im.url_list) || (im && im.download_url_list) || []
    return list.find(function (u) { return /^https?:/.test(u) && !/\.heic/i.test(u) }) || list[0] || ''
  }).filter(function (u) { return /^https?:/.test(u) })
  return {
    id: String(a.aweme_id || ''),
    title: String(a.desc || '').trim(),
    duration: Math.round(Number(v.duration || a.duration || 0) / 1000),
    cover: cover || imageUrls[0] || '',
    play: /^https?:/.test(play) ? play : '',
    images: imgs.length,
    imageUrls: imageUrls,
    likes: Number((a.statistics || {}).digg_count || 0),
    createTime: Number(a.create_time || 0),
    isTop: !!a.is_top
  }
}

function cleanAuthorName(pageTitle) {
  return String(pageTitle || '').replace(/\s*-\s*抖音.*$/, '').replace(/的抖音.*$/, '').trim() || '抖音作者'
}

// ------------------------------------------------------------------ B 站 UP 主

/** 识别 B 站 UP 主空间链接（含 /video、/upload/video、/lists、/channel 等路径） */
export function isBilibiliAuthorUrl(rawUrl) {
  const u = extractUrl(rawUrl) || String(rawUrl || '').trim()
  return /^(?:https?:\/\/)?(?:www\.|m\.|space\.)?bilibili\.com\/(?:space\/)?\d+/i.test(u) &&
    /space\.bilibili\.com\/\d+|bilibili\.com\/space\/\d+/i.test(u)
}

/** 从 B 站主页链接里取 UID（取不到返回空字符串） */
export function extractBilibiliUid(rawUrl) {
  const u = extractUrl(rawUrl) || String(rawUrl || '').trim()
  const m = u.match(/space\.bilibili\.com\/(\d+)/i) || u.match(/bilibili\.com\/space\/(\d+)/i)
  return m ? m[1] : ''
}

/** 识别 B 站短链（b23.tv / bili2233.cn） */
export function isBilibiliShortUrl(rawUrl) {
  const u = extractUrl(rawUrl) || String(rawUrl || '').trim()
  return /^https?:\/\/(?:b23\.tv|bili2233\.cn)\/[0-9A-Za-z]+/i.test(u)
}

/** 在离线映射里找短链对应的目标地址（key 忽略大小写与末尾斜杠） */
function biliShortMapLookup(url, map) {
  if (!map || typeof map !== 'object') return ''
  if (typeof map[url] === 'string' && map[url]) return map[url]
  const key = String(url || '').replace(/\/+$/, '').toLowerCase()
  for (const k of Object.keys(map)) {
    if (String(k).replace(/\/+$/, '').toLowerCase() === key && typeof map[k] === 'string' && map[k]) return map[k]
  }
  return ''
}

/**
 * 展开 B 站短链（b23.tv / bili2233.cn → space.bilibili.com/<uid> 等）。
 * 离线优先：opts.shortMap 或环境变量 ED_BILI_SHORT_MAP（JSON 对象映射，仅测试/离线用）；
 * 否则跟随 HTTP 302。任何失败都优雅退回原 url，不抛错。
 */
export async function resolveBilibiliShortUrl(rawUrl, opts) {
  const o = opts || {}
  const url = extractUrl(rawUrl) || String(rawUrl || '').trim()
  if (!isBilibiliShortUrl(url)) return url
  let map = o.shortMap
  if (!map) {
    const env = String(process.env.ED_BILI_SHORT_MAP || '').trim()
    if (env) { try { map = JSON.parse(env) } catch (e) { map = null } }
  }
  const hit = biliShortMapLookup(url, map)
  if (hit) return hit
  try {
    const res = await fetch(url, {
      method: 'GET', redirect: 'follow',
      headers: { 'user-agent': UA },
      signal: AbortSignal.timeout(Number(o.timeoutMs) || 8000)
    })
    try { if (res.body && res.body.cancel) res.body.cancel().catch(function () {}) } catch (e) {}
    const finalUrl = String(res.url || '')
    if (/^https?:\/\//i.test(finalUrl) && !isBilibiliShortUrl(finalUrl)) return finalUrl
    return url
  } catch (e) {
    return url
  }
}

function isBilibiliVideoUrl(u) {
  return /bilibili\.com\/video\/(?:BV[0-9A-Za-z]{6,}|av\d+)/i.test(String(u || ''))
}

/** B 站图片地址归一化：//i0.hdslb.com/... 和 http:// 统一成 https:// */
function normalizeBiliImg(raw) {
  let u = String(raw || '').trim()
  if (!u) return ''
  if (u.indexOf('//') === 0) u = 'https:' + u
  else if (/^http:\/\//i.test(u)) u = 'https://' + u.slice(7)
  return u
}

/** "MM:SS" / "HH:MM:SS" / 数字 → 秒 */
function parseBiliLength(v) {
  if (typeof v === 'number') return Math.max(0, Math.round(v))
  const s = String(v == null ? '' : v).trim()
  if (!s) return 0
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s))
  const parts = s.split(':').map(function (x) { return Number(x) || 0 })
  let sec = 0
  for (const p of parts) sec = sec * 60 + p
  return Math.round(sec)
}

function biliError(message, extra) {
  const e = new Error(message)
  if (extra) Object.assign(e, extra)
  return e
}

/** 把一条 B 站接口条目 / mock 条目归一化成统一结构 */
function biliVideoOf(e) {
  const bvid = String(e.bvid || e.id || (e.aid ? ('av' + e.aid) : '')).trim()
  return {
    id: bvid,
    bvid: bvid,
    platform: 'bilibili',
    url: String(e.webpage_url || e.url || ('https://www.bilibili.com/video/' + bvid)),
    title: String(e.title || '').trim(),
    duration: parseBiliLength(e.length != null ? e.length : (e.duration != null ? e.duration : 0)),
    cover: normalizeBiliImg(e.thumbnail || e.cover || e.pic || ((e.thumbnails || [])[0] || {}).url || ''),
    likes: Number(e.likes != null ? e.likes : (e.view_count != null ? e.view_count : (e.play != null ? e.play : (e.stat && e.stat.view) || 0))) || 0,
    comments: Number(e.comments != null ? e.comments : (e.comment_count != null ? e.comment_count : (e.comment != null ? e.comment : (e.stat && e.stat.reply) || 0))) || 0,
    createTime: Number(e.createTime || e.timestamp || e.created || e.pubdate || 0) || 0,
    isGallery: false,
    play: ''
  }
}

/** 读离线测试注入数据：opts.mockEntries 优先，其次环境变量 ED_BILI_AUTHOR_MOCK 指向的 JSON 文件 */
function biliMockPayload(opts) {
  if (opts && (Array.isArray(opts.mockEntries) || opts.mockNeedLogin === true)) {
    return {
      entries: Array.isArray(opts.mockEntries) ? opts.mockEntries : [],
      nickname: opts.mockNickname || '',
      avatar: opts.mockAvatar || '', signature: opts.mockSignature || '', follower: Number(opts.mockFollower) || 0,
      needLogin: opts.mockNeedLogin === true, message: opts.mockMessage || '',
      awemeCount: Number(opts.mockAwemeCount) || 0,
      loggedIn: opts.mockLoggedIn !== false,
      partialNeedLogin: typeof opts.mockPartialNeedLogin === 'boolean' ? opts.mockPartialNeedLogin : undefined
    }
  }
  const file = String(process.env.ED_BILI_AUTHOR_MOCK || '').trim()
  if (!file) return null
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'))
    if (Array.isArray(j)) return { entries: j, nickname: '' }
    return {
      entries: Array.isArray(j.entries) ? j.entries : [],
      nickname: String(j.nickname || j.uploader || ''),
      avatar: String(j.avatar || ''),
      signature: String(j.signature || ''),
      follower: Number(j.follower) || 0,
      needLogin: j.needLogin === true,
      message: String(j.message || ''),
      // v1.4.1 收口：未登录只抓到第 1 页的离线模拟字段
      awemeCount: Number(j.awemeCount) || 0,
      loggedIn: j.loggedIn !== false,
      partialNeedLogin: typeof j.partialNeedLogin === 'boolean' ? j.partialNeedLogin : undefined
    }
  } catch (e) {
    throw new Error('B 站离线模拟数据读取失败：' + String((e && e.message) || e).slice(0, 120))
  }
}

/** 页面里找「下一页」按钮并点击（兼容新版 vui 分页与旧版 be-pager） */
async function biliClickNextPage(b, sid, sleepFn) {
  try {
    const expr = `(function(){
      var sels = ['.vui_pagenation--btn-side', '.be-pager-next'];
      for (var i = 0; i < sels.length; i++) {
        var list = document.querySelectorAll(sels[i]);
        for (var j = 0; j < list.length; j++) {
          var el = list[j];
          var t = String(el.textContent || '').replace(/\\s+/g, '');
          var dis = !!el.disabled || el.classList.contains('disabled') || el.classList.contains('be-pager-disabled') || el.getAttribute('aria-disabled') === 'true';
          if (dis) continue;
          if (sels[i] === '.be-pager-next' || t.indexOf('下一页') >= 0) { try { el.click() } catch (e) {} return true; }
        }
      }
      return false;
    })()`
    const r = await b.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sid)
    return !!(r && r.result && r.result.value)
  } catch (e) { return false }
}

/**
 * 列出一个 B 站 UP 主空间的投稿：
 * - 离线 mock（opts.mockEntries / ED_BILI_AUTHOR_MOCK）优先，便于自动化测试；
 * - 主路径：复用常驻登录档案 CDP 浏览器（与抖音同一份 AUTHOR_PROFILE）打开 UP 主空间页，
 *   拦截页面自带签名的 B 站接口（/x/space/wbi/arc/search 等）并自动翻页。
 *   未登录 / 412 风控拦截 → 抛出带 needLogin:true 的结构化错误，前端弹框引导扫码后自动续抓。
 * opts: { limit, timeoutMs, settings, onProgress, shouldStop, mockEntries, mockNickname }
 */
export async function listBilibiliAuthor(rawUrl, opts) {
  const o = opts || {}
  let inputUrl = extractUrl(rawUrl) || String(rawUrl || '').trim()
  if (isBilibiliShortUrl(inputUrl)) inputUrl = await resolveBilibiliShortUrl(inputUrl, o)
  if (isBilibiliVideoUrl(inputUrl)) {
    throw new Error('这是单个 B 站视频链接，不是 UP 主主页；请切到「下载台」解析它')
  }
  const uid = extractBilibiliUid(inputUrl)
  if (!uid) throw new Error('没有识别到 B 站 UP 主 UID（链接要带 space.bilibili.com/数字，短链会自动展开）')

  // ---------- 离线 mock 路径（自动化测试 / 离线验证） ----------
  const mock = biliMockPayload(o)
  if (mock) {
    if (mock.needLogin) {
      throw biliError(mock.message || 'B 站触发了风控拦截（412），需要扫码登录 B 站后才能拉取 UP 主投稿列表', {
        needLogin: true, platform: 'bilibili',
        authorName: mock.nickname || ('B 站 UP 主 ' + uid), statusCode: 412
      })
    }
    const mockStopped = !!(o.shouldStop && o.shouldStop())
    const entries = mockStopped ? [] : mock.entries
    let videos = entries.filter(function (e) { return e && (e.id || e.bvid || e.aid) }).map(biliVideoOf)
    if (o.limit > 0) videos = videos.slice(0, Number(o.limit))
    const nickname = mock.nickname || ('B 站 UP 主 ' + uid)
    const mockLoggedIn = mock.loggedIn !== false
    const awemeTotal = Number(mock.awemeCount) > 0 ? Number(mock.awemeCount) : videos.length
    const mockLimited = !!(o.limit > 0 && videos.length >= Number(o.limit))
    // 未登录只抓到第 1 页（如 3 / 54）：显式字段优先，否则自动推导
    const partial = typeof mock.partialNeedLogin === 'boolean'
      ? mock.partialNeedLogin
      : (!mockLoggedIn && awemeTotal > videos.length && !mockLimited && !mockStopped)
    const mockMissing = Math.max(0, awemeTotal - videos.length)
    const author = {
      nickname: nickname, uid: uid, secUid: uid,
      avatar: normalizeBiliImg(mock.avatar || ''), signature: String(mock.signature || ''),
      awemeCount: awemeTotal, follower: Number(mock.follower) || 0
    }
    if (o.onProgress) { try { o.onProgress({ fetched: videos.length, hasMore: false, via: 'mock' }) } catch (e) {} }
    return {
      ok: true, platform: 'bilibili', url: 'https://space.bilibili.com/' + uid + '/video', pageTitle: nickname,
      author: author, videos: videos, loggedIn: mockLoggedIn, hasMore: false, complete: !partial,
      partialNeedLogin: !!partial, missingCount: mockMissing, via: 'mock'
    }
  }

  // ---------- 主路径：CDP 拦截页面自带接口 ----------
  const keepOriginal = /\/lists\/|\/channel\/|\/collectiondetail/i.test(inputUrl)
  const targetUrl = keepOriginal ? inputUrl : ('https://space.bilibili.com/' + uid + '/upload/video')
  authorBusyCount++
  let b = null
  let targetId = ''
  let sid = ''
  try {
    b = await authorSession()
    const created = await b.send('Target.createTarget', { url: 'about:blank' })
    targetId = created.targetId
    const att = await b.send('Target.attachToTarget', { targetId: targetId, flatten: true })
    sid = att.sessionId

    const kinds = ['info', 'stat', 'nav', 'arc', 'seasons', 'series']
    const pending = {}; const queues = {}
    kinds.forEach(function (k) { pending[k] = new Set(); queues[k] = [] })
    const statusById = new Map()
    const urlById = new Map()
    const videos = new Map()
    let blockedStatus = 0
    let blockedCode = 0
    let blockedMsg = ''
    let nickname = ''
    let avatar = ''
    let signature = ''
    let follower = 0
    let navTotal = 0
    let pageCount = 0
    let arcOkPages = 0

    const kindOfBiliApi = function (u) {
      const s = String(u || '')
      if (/\/x\/space\/(?:wbi\/)?acc\/info/.test(s)) return 'info'
      if (/\/x\/relation\/stat/.test(s)) return 'stat'
      if (/\/x\/space\/navnum/.test(s)) return 'nav'
      if (/\/x\/space\/(?:wbi\/)?arc\/search/.test(s)) return 'arc'
      if (/\/x\/polymer\/web-space\/seasons_archives_list/.test(s)) return 'seasons'
      if (/\/x\/series\/archives/.test(s)) return 'series'
      return ''
    }

    b.handlers.set(sid, function (m) {
      if (m.method === 'Network.responseReceived') {
        const resp = (m.params && m.params.response) || {}
        const reqId = m.params && m.params.requestId
        if (!reqId) return
        const k = kindOfBiliApi(resp.url)
        if (!k) return
        urlById.set(reqId, String(resp.url || ''))
        statusById.set(reqId, Number(resp.status) || 0)
        pending[k].add(reqId)
        if (k === 'arc' && (resp.status === 412 || resp.status === 403)) blockedStatus = Number(resp.status)
      } else if (m.method === 'Network.loadingFinished') {
        const reqId = m.params && m.params.requestId
        if (!reqId) return
        for (const k of kinds) {
          if (pending[k].delete(reqId)) queues[k].push(reqId)
        }
      } else if (m.method === 'Network.loadingFailed') {
        const reqId = m.params && m.params.requestId
        if (!reqId) return
        for (const k of kinds) pending[k].delete(reqId)
      }
    })

    const drain = async function () {
      for (const k of kinds) {
        while (queues[k].length) {
          const reqId = queues[k].shift()
          const st = statusById.get(reqId) || 0
          let j = null
          for (let attempt = 0; attempt < 2 && !j; attempt++) {
            try {
              const body = await b.send('Network.getResponseBody', { requestId: reqId }, sid)
              j = JSON.parse(String((body && body.body) || '{}'))
            } catch (e) { await sleep(120) }
          }
          if (!j) continue
          const code = Number(j.code)
          if (k === 'arc' || k === 'seasons' || k === 'series') {
            if (st === 412 || st === 403) { if (!blockedStatus) blockedStatus = st; continue }
            if (code === -101 || code === -352 || code === -401) {
              blockedCode = code; blockedMsg = String(j.message || j.msg || ''); continue
            }
            if (code !== 0 && code !== undefined) {
              if (!blockedCode && code < 0) { blockedCode = code; blockedMsg = String(j.message || j.msg || '') }
              continue
            }
            const d = j.data || {}
            const rawList = k === 'arc'
              ? ((d.list && d.list.vlist) || d.archives || [])
              : (d.archives || (d.list && d.list.vlist) || d.archives_list || [])
            const arr = Array.isArray(rawList) ? rawList : []
            for (const it of arr) {
              const v = biliVideoOf(it)
              if (v.id && !videos.has(v.id)) videos.set(v.id, v)
            }
            arcOkPages++
            const pc = Number((d.page && (d.page.count || d.page.total)) || 0)
            if (pc > pageCount) pageCount = pc
            if (d.page && d.page.total) navTotal = Math.max(navTotal, Number(d.page.total) || 0)
          } else if (k === 'info') {
            const d = j.data || {}
            if (code === 0 && d) {
              if (d.name) nickname = String(d.name)
              if (d.face) avatar = normalizeBiliImg(d.face)
              if (d.sign != null) signature = String(d.sign || '')
            }
          } else if (k === 'stat') {
            const d = j.data || {}
            if (code === 0 && d && d.follower != null) follower = Number(d.follower) || 0
          } else if (k === 'nav') {
            const d = j.data || {}
            if (code === 0 && d) {
              const n = Number(d.video || d.videos || 0)
              if (n > navTotal) navTotal = n
            }
          }
        }
      }
    }

    const readPageText = async function () {
      try {
        const r = await b.send('Runtime.evaluate', {
          expression: 'document.body ? String(document.body.innerText || "").slice(0, 6000) : ""', returnByValue: true
        }, sid)
        return String((r && r.result && r.result.value) || '')
      } catch (e) { return '' }
    }

    try {
      await b.send('Network.enable', { maxTotalBufferSize: 100 * 1024 * 1024, maxResourceBufferSize: 20 * 1024 * 1024 }, sid)
    } catch (e) {
      try { await b.send('Network.enable', {}, sid) } catch (e2) {}
    }
    try { await b.send('Page.enable', {}, sid) } catch (e) {}
    try {
      await b.send('Page.addScriptToEvaluateOnNewDocument', {
        source: 'Object.defineProperty(navigator,"webdriver",{get:()=>undefined});'
      }, sid)
    } catch (e) {}
    try { await b.send('Emulation.setUserAgentOverride', { userAgent: UA, platform: 'Win32' }, sid) } catch (e) {}
    try { await b.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1100, deviceScaleFactor: 1, mobile: false }, sid) } catch (e) {}
    await b.send('Page.navigate', { url: targetUrl }, sid)

    const startedAt = Date.now()
    const deadline = startedAt + Number(o.timeoutMs || 180000)
    let stopped = false
    let pageText = ''

    // 1) 等首屏：拿到第一批数据、或检测到风控/需登录就立刻跳出（不傻等 20 秒）
    while (Date.now() - startedAt < 20000) {
      if (o.shouldStop && o.shouldStop()) { stopped = true; break }
      await sleep(500)
      await drain()
      if (videos.size > 0) break
      if (blockedStatus === 412 || blockedStatus === 403 || blockedCode) break
      const inFlight = pending.arc.size || pending.seasons.size || pending.series.size
      if (!inFlight && Date.now() - startedAt > 2500) {
        pageText = await readPageText()
        if (/特殊原因无法请求|请先登录|登录后查看|安全验证/.test(pageText)) break
      }
    }

    // 2) 自动翻页
    let rounds = 0
    let idle = 0
    let hasMore = false
    while (!stopped && Date.now() < deadline && rounds < 200) {
      if (o.shouldStop && o.shouldStop()) { stopped = true; break }
      if (o.limit && videos.size >= Number(o.limit)) break
      if (blockedStatus === 412 || blockedStatus === 403 || blockedCode) break
      const needMore = pageCount > 0 ? (videos.size < pageCount) : (arcOkPages > 0)
      if (!needMore) break
      const before = videos.size
      const clicked = await biliClickNextPage(b, sid, sleep)
      if (!clicked) break
      hasMore = true
      await sleep(900 + Math.floor(Math.random() * 300))
      const waitEnd = Date.now() + 5000
      while (Date.now() < waitEnd) {
        await drain()
        if (videos.size > before || blockedStatus === 412 || blockedStatus === 403 || blockedCode) break
        if (!(pending.arc.size || pending.seasons.size || pending.series.size || queues.arc.length || queues.seasons.length || queues.series.length)) break
        await sleep(250)
      }
      await drain()
      rounds++
      if (videos.size === before) idle++; else idle = 0
      if (o.onProgress) {
        try { o.onProgress({ fetched: videos.size, hasMore: hasMore, via: 'cdp' }) } catch (e) {}
      }
      if (idle >= 3) break
    }
    // 收尾：等仍在传输的分页响应落齐
    const flushEnd = Date.now() + 1200
    while ((pending.arc.size || pending.seasons.size || pending.series.size) && Date.now() < flushEnd) {
      await sleep(200)
      await drain()
    }
    await drain()

    pageText = await readPageText()
    if (o.shouldStop && o.shouldStop()) stopped = true

    // 3) 读登录态
    let biliLoggedIn = false
    try {
      const ck = await b.send('Network.getCookies', { urls: ['https://www.bilibili.com/', 'https://space.bilibili.com/'] }, sid)
      biliLoggedIn = (ck.cookies || []).some(function (c) {
        return c.name === 'SESSDATA' && String(c.value || '').trim().length > 0 && /bilibili\.com$/i.test(String(c.domain || ''))
      })
    } catch (e) {}
    logBili('list cdp uid=' + uid + ' items=' + videos.size + ' pages=' + arcOkPages + ' status=' + blockedStatus + ' code=' + blockedCode + ' login=' + biliLoggedIn)

    if (!videos.size) {
      const needLogin = blockedStatus === 412 || blockedStatus === 403 ||
        blockedCode === -101 || blockedCode === -352 || blockedCode === -401 ||
        /特殊原因无法请求|请先登录/.test(pageText) || !biliLoggedIn
      if (needLogin) {
        const sc = blockedStatus || blockedCode || 412
        const msg = biliLoggedIn
          ? ('B 站返回风控校验（' + sc + '），登录态可能已失效，请重新扫码登录 B 站后再试')
          : 'B 站触发了风控拦截（412），需要扫码登录 B 站后才能拉取 UP 主投稿列表'
        throw biliError(msg, {
          needLogin: true, platform: 'bilibili',
          authorName: nickname || ('B 站 UP 主 ' + uid), statusCode: sc
        })
      }
      throw new Error('页面里没抓到 B 站投稿列表' + (nickname ? ('（' + nickname + '）') : '') + '，稍后再试一次')
    }

    let list = [...videos.values()]
    if (o.limit > 0 && list.length > Number(o.limit)) list = list.slice(0, Number(o.limit))
    list.sort(function (a, b2) { return (b2.createTime || 0) - (a.createTime || 0) })
    const an = nickname || ('B 站 UP 主 ' + uid)
    const limited = !!(o.limit && list.length >= Number(o.limit))
    const complete = !stopped && !limited && (pageCount > 0 ? list.length >= pageCount : !hasMore)
    const moreLeft = !complete && !stopped
    // v1.4.1 收口：未登录时 B 站常常只给第 1 页（40 条），翻页被拦 —— 不再安静漏数据，标记未拉全
    const totalDeclared = Math.max(pageCount, navTotal, list.length)
    const partialNeedLogin = !stopped && !limited && !biliLoggedIn &&
      (totalDeclared > list.length || blockedStatus === 412 || blockedStatus === 403 ||
        blockedCode === -101 || blockedCode === -352 || blockedCode === -401)
    const missingCount = Math.max(0, totalDeclared - list.length)
    if (o.onProgress) { try { o.onProgress({ fetched: list.length, hasMore: moreLeft, via: 'cdp' }) } catch (e) {} }
    logBili('list done uid=' + uid + ' via=cdp items=' + list.length + ' total=' + totalDeclared +
      ' partial=' + partialNeedLogin + (o.limit ? (' limit=' + o.limit) : ''))
    return {
      ok: true,
      platform: 'bilibili',
      url: 'https://space.bilibili.com/' + uid + '/video',
      pageTitle: an,
      author: {
        nickname: an, uid: uid, secUid: uid, avatar: avatar, signature: signature,
        awemeCount: totalDeclared, follower: follower
      },
      videos: list,
      loggedIn: biliLoggedIn,
      hasMore: moreLeft,
      complete: complete,
      stopped: stopped,
      partialNeedLogin: !!partialNeedLogin,
      missingCount: missingCount,
      via: 'cdp'
    }
  } finally {
    authorBusyCount = Math.max(0, authorBusyCount - 1)
    try { if (b && sid) b.handlers.delete(sid) } catch (e) {}
    try { if (b && targetId) await b.send('Target.closeTarget', { targetId: targetId }) } catch (e) {}
    scheduleAuthorIdleClose()
  }
}

/** B 站抓取调试日志：只写 stderr（绝不碰真实数据目录），默认静默 */
function logBili(msg) {
  if (!process.env.ED_DEBUG) return
  try { process.stderr.write('[bili] ' + msg + '\n') } catch (e) {}
}

/**
 * 列出一个作者主页的作品：抖音走 CDP 抓取，B 站 UP 主走 yt-dlp 平铺抓取。
 * opts: { limit, timeoutMs, onProgress({fetched,hasMore}), shouldStop(), settings }
 */
export async function listAuthor(rawUrl, opts) {
  const o = opts || {}
  let url = extractUrl(rawUrl) || String(rawUrl || '').trim()
  if (!/^https?:/.test(url)) throw new Error('没有识别到主页链接')
  // v1.4.1：b23.tv / bili2233.cn 短链先展开，再判断是 UP 主主页、单条视频还是别的
  if (isBilibiliShortUrl(url)) url = await resolveBilibiliShortUrl(url, o)
  if (isBilibiliVideoUrl(url)) {
    throw new Error('这是单个 B 站视频链接，不是 UP 主主页；请切到「下载台」解析它')
  }
  if (isBilibiliAuthorUrl(url)) return listBilibiliAuthor(url, o)
  authorBusyCount++
  let b = null
  try {
    b = await authorSession()
  } catch (e) {
    authorBusyCount = Math.max(0, authorBusyCount - 1)
    throw e
  }

  const created = await b.send('Target.createTarget', { url: 'about:blank' })
  const targetId = created.targetId
  const att = await b.send('Target.attachToTarget', { targetId: targetId, flatten: true })
  const sid = att.sessionId

  // 等 Network.loadingFinished 再读响应体：responseReceived 触发时大 JSON 往往还在传输中，
  // 立刻调用 getResponseBody 会报 No data found for resource 并永久漏掉整页作品。
  const pendingPosts = new Set()
  const pendingProfiles = new Set()
  const postIds = []
  const profileIds = []
  b.handlers.set(sid, function (m) {
    if (m.method === 'Network.responseReceived') {
      const u = String((m.params && m.params.response && m.params.response.url) || '')
      const reqId = m.params && m.params.requestId
      if (!reqId) return
      if (/aweme\/v1\/web\/aweme\/post/.test(u)) pendingPosts.add(reqId)
      else if (/user\/profile\/other/.test(u)) pendingProfiles.add(reqId)
    } else if (m.method === 'Network.loadingFinished') {
      const reqId = m.params && m.params.requestId
      if (!reqId) return
      if (pendingPosts.delete(reqId)) postIds.push(reqId)
      if (pendingProfiles.delete(reqId)) profileIds.push(reqId)
    } else if (m.method === 'Network.loadingFailed') {
      const reqId = m.params && m.params.requestId
      if (!reqId) return
      pendingPosts.delete(reqId)
      pendingProfiles.delete(reqId)
    }
  })

  const videos = new Map()
  let author = null
  let loggedIn = false
  let hasMore = true
  let cursorSeen = 0
  let droppedPages = 0
  let stopped = false

  const readJsonBody = async function (reqId) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const body = await b.send('Network.getResponseBody', { requestId: reqId }, sid)
        return JSON.parse(String((body && body.body) || '{}'))
      } catch (e) {
        if (attempt === 0) await sleep(120)
      }
    }
    return null
  }

  const drain = async function () {
    while (cursorSeen < postIds.length) {
      const id = postIds[cursorSeen++]
      const j = await readJsonBody(id)
      if (!j) { droppedPages++; continue }
      const list = j.aweme_list || []
      for (const a of list) {
        const v = awemeToVideo(a)
        if (v.id && (v.play || v.images)) videos.set(v.id, v)
      }
      if (j.has_more === 0) hasMore = false
      else if (j.has_more === 1) hasMore = true
      if (!author && list.length && list[0].author) {
        const au = list[0].author
        author = {
          nickname: String(au.nickname || ''),
          secUid: String(au.sec_uid || ''),
          avatar: ((au.avatar_thumb || {}).url_list || [])[0] || ((au.avatar_medium || {}).url_list || [])[0] || '',
          signature: String(au.signature || ''),
          awemeCount: Number(au.aweme_count || 0),
          follower: Number(au.follower_count || 0)
        }
      }
    }
    while (profileIds.length) {
      const id = profileIds.shift()
      const j = await readJsonBody(id)
      if (!j) continue
      const u = j.user || {}
      if (u.nickname) {
        author = {
          nickname: String(u.nickname || ''),
          secUid: String(u.sec_uid || ''),
          avatar: ((u.avatar_thumb || {}).url_list || [])[0] || '',
          signature: String(u.signature || ''),
          awemeCount: Number(u.aweme_count || 0),
          follower: Number(u.follower_count || 0)
        }
      }
    }
  }

  const scrollDown = async function () {
    try {
      await b.send('Runtime.evaluate', {
        expression: '(() => { const se = document.scrollingElement || document.documentElement; se.scrollTop = se.scrollHeight; window.scrollBy(0, 1500); return se.scrollTop })()',
        returnByValue: true
      }, sid)
    } catch (e) {}
    try {
      await b.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 700, y: 600, deltaX: 0, deltaY: 1800, pointerType: 'mouse' }, sid)
    } catch (e) {}
  }

  try {
    try {
      await b.send('Network.enable', {
        maxTotalBufferSize: 100 * 1024 * 1024,
        maxResourceBufferSize: 20 * 1024 * 1024
      }, sid)
    } catch (e) {
      await b.send('Network.enable', {}, sid)
    }
    await b.send('Page.enable', {}, sid)
    await b.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'Object.defineProperty(navigator,"webdriver",{get:()=>undefined});'
    }, sid)
    await b.send('Emulation.setUserAgentOverride', { userAgent: UA, platform: 'Win32' }, sid)
    await b.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1100, deviceScaleFactor: 1, mobile: false }, sid)
    await b.send('Page.navigate', { url: url }, sid)

    const startedAt = Date.now()
    const deadline = startedAt + Number(o.timeoutMs || 900000)

    // 1) 等首屏：主页信息 + 第一批作品（且首屏在途响应全部传完）
    let firstAt = 0
    while (Date.now() - startedAt < 30000) {
      await sleep(600)
      await drain()
      if (!firstAt && videos.size) firstAt = Date.now()
      if (firstAt && author && pendingPosts.size === 0 && pendingProfiles.size === 0) break
      if (o.shouldStop && o.shouldStop()) { stopped = true; break }
    }
    // 2) 滚动翻页：存在在途请求时不误判空闲或提前结束
    let idle = 0
    let rounds = 0
    while (!stopped && Date.now() < deadline && rounds < 600) {
      if (o.shouldStop && o.shouldStop()) { stopped = true; break }
      if (o.limit && videos.size >= Number(o.limit)) break
      if (!hasMore && pendingPosts.size === 0 && cursorSeen >= postIds.length) break
      const before = videos.size
      if (hasMore && pendingPosts.size === 0) {
        await scrollDown()
      }
      await sleep(pendingPosts.size > 0 ? 450 : 850)
      await drain()
      rounds++
      if (videos.size === before && pendingPosts.size === 0) idle++; else idle = 0
      if (o.onProgress) {
        try { o.onProgress({ fetched: videos.size, hasMore: hasMore, rounds: rounds }) } catch (e) {}
      }
      if (idle >= 8) break
    }
    // 收尾：等最后一两秒内仍在传输的分页或 profile 响应落齐
    const flushEnd = Date.now() + 3000
    while ((pendingPosts.size > 0 || pendingProfiles.size > 0) && Date.now() < flushEnd) {
      await sleep(200)
      await drain()
    }
    await drain()

    let finalUrl = url
    let pageTitle = ''
    try {
      const e = await b.send('Runtime.evaluate', { expression: 'JSON.stringify({h:location.href,t:document.title})', returnByValue: true }, sid)
      const v = JSON.parse((e.result || {}).value || '{}')
      finalUrl = String(v.h || url)
      pageTitle = String(v.t || '')
    } catch (e) {}
    try {
      const ck = await b.send('Network.getCookies', { urls: ['https://www.douyin.com/'] }, sid)
      const names = (ck.cookies || []).map(function (c) { return c.name })
      loggedIn = names.indexOf('sessionid') >= 0 || names.indexOf('sessionid_ss') >= 0
    } catch (e) {}

    if (/\/video\/|\/note\//.test(finalUrl)) {
      throw new Error('这是单个作品链接，不是作者主页；用「单个链接」解析它')
    }
    if (!videos.size) {
      const err = new Error(loggedIn
        ? '页面里没抓到作品列表，稍后再试一次'
        : '没抓到作品列表。抖音不给未登录用户看完整主页，先点「登录抖音」扫码再解析')
      if (!loggedIn) { err.needLogin = true; err.platform = 'douyin' }
      throw err
    }

    const list = [...videos.values()].sort(function (a, b2) {
      if (a.isTop !== b2.isTop) return a.isTop ? -1 : 1
      return (b2.createTime || 0) - (a.createTime || 0)
    })
    return {
      ok: true,
      url: finalUrl,
      pageTitle: pageTitle,
      author: author || { nickname: cleanAuthorName(pageTitle), secUid: '', avatar: '', signature: '', awemeCount: 0, follower: 0 },
      videos: list,
      loggedIn: loggedIn,
      hasMore: hasMore,
      complete: !hasMore,
      droppedPages: droppedPages,
      stopped: stopped
    }
  } finally {
    authorBusyCount = Math.max(0, authorBusyCount - 1)
    b.handlers.delete(sid)
    try { await b.send('Target.closeTarget', { targetId: targetId }) } catch (e) {}
    scheduleAuthorIdleClose()
  }
}

// ------------------------------------------------------------------ 图文（图集）
// 抖音/快手/小红书三家的图文页都能靠浏览器打开：抖音截 detail 接口，
// 小红书读 __INITIAL_STATE__，快手读 INIT_STATE（键名整体做了 -1 位移，解码后再找 atlas 图）。

function sleepG(ms) { return new Promise(function (r) { setTimeout(r, ms) }) }

let galleryLock = Promise.resolve()
/** 图文解析串行排队：常驻浏览器只有一个，并发会互相拖死 */
export function galleryOne(url, opts) {
  const run = galleryLock.then(function () { return gallery(url, opts) })
  galleryLock = run.then(function () {}, function () {})
  return run
}

// 页面里跑的取图脚本（不用正则，省得转义出错）
const DOM_IMG_JS = '(function(){var out=[];var seen={};var hosts=["douyinpic.com","yximgs.com","kwimgs.com","xhscdn.com"];'
  + 'for(var i=0;i<document.images.length;i++){var im=document.images[i];var s=im.currentSrc||im.src||"";'
  + 'if(s.indexOf("http")!==0)continue;var isAtlas=s.indexOf("/atlas/")>=0;if(!isAtlas&&im.naturalWidth<500)continue;var ok=false;'
  + 'for(var h=0;h<hosts.length;h++){if(s.indexOf(hosts[h])>=0){ok=true;break}}if(!ok)continue;'
  + 'if(s.indexOf("aweme-avatar")>=0||s.indexOf("uhead")>=0||s.indexOf("image-cut-tos")>=0)continue;'
  + 'var k=s.split("?")[0];if(seen[k])continue;seen[k]=1;out.push({url:s,w:im.naturalWidth,h:im.naturalHeight})}'
  + 'return JSON.stringify(out.slice(0,40))})()'

const XHS_STATE_JS = '(function(){var st=window.__INITIAL_STATE__||{};var n=st.note||{};var m=n.noteDetailMap||{};'
  + 'var k=n.currentNoteId||Object.keys(m)[0];var note=(m[k]||{}).note;if(!note)return "";'
  + 'var imgs=(note.imageList||[]).map(function(i){return {url:i.urlDefault||i.urlPre||"",w:i.width||0,h:i.height||0}});'
  + 'return JSON.stringify({title:note.title||"",author:(note.user||{}).nickname||"",images:imgs})})()'

const KS_STATE_JS = '(function(){var raw=JSON.stringify(window.INIT_STATE||{});if(raw.length<200)return "";'
  + 'var dec="";for(var i=0;i<raw.length;i++){dec+=String.fromCharCode(raw.charCodeAt(i)+1)}'
  + 'var parts=dec.split("\"");var uniq={};var out=[];'
  + 'for(var j=0;j<parts.length;j++){var u=parts[j];if(u.indexOf("http")!==0)continue;'
  + 'if(u.indexOf("atlas")<0&&u.indexOf(".jpg")<0&&u.indexOf(".png")<0)continue;'
  + 'if(u.indexOf("uhead")>=0)continue;if(uniq[u])continue;uniq[u]=1;out.push({url:u,w:0,h:0})}'
  + 'return JSON.stringify({images:out.slice(0,60)})})()'

/** 解析一个图文链接，返回 { platform, title, author, images } */
/**
 * 把抓到的图片整理干净：
 *   快手：只认 /atlas/ 里的图集图，按 _0 _1 序号排（DOM 里会混进推荐流和其他作品的封面）
 *   抖音/小红书：同一张图会有多个变体（~noop 原图 / ~tplv 展示图，!nd_dft 压缩图），按前缀合并、优先原图
 */
function pickGalleryImages(platform, list) {
  const clean = []
  for (const im of list) {
    let u = String(im.url || '').trim()
    if (!/^https?:/.test(u)) continue
    if (platform === 'xhs' && u.indexOf('http://') === 0) u = 'https://' + u.slice(7)
    clean.push({ url: u, w: im.w || 0, h: im.h || 0 })
  }
  if (platform === 'kuaishou') {
    const atlas = clean.filter(function (x) { return x.url.indexOf('/atlas/') >= 0 })
    if (atlas.length) {
      const uniq = []
      const seen = {}
      for (const a of atlas) {
        const k = a.url.split('?')[0]
        if (seen[k]) continue
        seen[k] = 1
        uniq.push(a)
      }
      uniq.sort(function (a, b) { return a.url.localeCompare(b.url) })
      return uniq
    }
  }
  const rank = platform === 'douyin'
    ? function (u) { return u.indexOf('~noop') >= 0 ? 0 : (u.indexOf('~tplv-dy-aweme-images') >= 0 ? 1 : 2) }
    : function (u) { return u.indexOf('!') < 0 ? 0 : 1 }
  const groups = new Map()
  for (const im of clean) {
    const key = platform === 'douyin' ? im.url.split('~')[0] : im.url.split('!')[0]
    const prev = groups.get(key)
    if (!prev || rank(im.url) < rank(prev.url) || (rank(im.url) === rank(prev.url) && im.w * im.h > prev.w * prev.h)) {
      groups.set(key, im)
    }
  }
  return [...groups.values()]
}
export async function gallery(rawUrl, opts) {
  const link = extractUrl(rawUrl) || String(rawUrl || '').trim()
  if (!/^https?:/.test(link)) throw new Error('没有识别到链接')
  const platform = platformOf(link)
  if (['douyin', 'kuaishou', 'xhs'].indexOf(platform) < 0) {
    throw new Error('图文目前支持抖音、快手、小红书')
  }
  const b = await ensureBrowser()
  const created = await b.send('Target.createTarget', { url: 'about:blank' })
  const targetId = created.targetId
  const att = await b.send('Target.attachToTarget', { targetId: targetId, flatten: true })
  const sid = att.sessionId
  const pendingDetails = new Set()
  const detailIds = []
  b.handlers.set(sid, function (m) {
    if (m.method === 'Network.responseReceived') {
      const u = String((m.params && m.params.response && m.params.response.url) || '')
      const reqId = m.params && m.params.requestId
      if (reqId && u.indexOf('/aweme/v1/web/aweme/detail') >= 0) pendingDetails.add(reqId)
    } else if (m.method === 'Network.loadingFinished') {
      const reqId = m.params && m.params.requestId
      if (reqId && pendingDetails.delete(reqId)) detailIds.push(reqId)
    } else if (m.method === 'Network.loadingFailed') {
      const reqId = m.params && m.params.requestId
      if (reqId) pendingDetails.delete(reqId)
    }
  })
  const mobile = platform === 'kuaishou'
  const ev = async function (expr) {
    try {
      const r = await b.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sid)
      return r.result ? r.result.value : undefined
    } catch (e) { return undefined }
  }

  let images = []
  let title = ''
  let author = ''
  try {
    await b.send('Network.enable', {}, sid)
    await b.send('Page.enable', {}, sid)
    if (mobile) {
      await b.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }, sid)
    }
    await b.send('Emulation.setUserAgentOverride', { userAgent: mobile ? WX_UA : UA, platform: mobile ? 'iPhone' : 'Win32' }, sid)
    await b.send('Page.navigate', { url: link }, sid)

    const deadline = Date.now() + Number(opts && opts.timeoutMs || 30000)
    while (Date.now() < deadline) {
      await sleepG(700)
    if (platform === 'kuaishou') {
      try { await b.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 200, y: 400, deltaX: 0, deltaY: 900, pointerType: 'mouse' }, sid) } catch (e) {}
    }
      // 抖音：先看接口
      while (platform === 'douyin' && detailIds.length) {
        const id = detailIds.shift()
        try {
          const body = await b.send('Network.getResponseBody', { requestId: id }, sid)
          const j = JSON.parse(String(body.body || '{}'))
          const d = j.aweme_detail || (Array.isArray(j.aweme_details) ? j.aweme_details[0] : null)
          if (d) {
            title = String(d.desc || '')
            author = String((d.author || {}).nickname || '')
            images = (Array.isArray(d.images) ? d.images : []).map(function (im) {
              const list = im.url_list || []
              return { url: list[0] || '', w: im.width || 0, h: im.height || 0 }
            }).filter(function (x) { return /^https?:/.test(x.url) })
          }
        } catch (e) {}
      }
      // 小红书：读页面状态
      if (platform === 'xhs' && !images.length) {
        const raw = await ev(XHS_STATE_JS)
        if (raw) {
          try {
            const j = JSON.parse(String(raw))
            title = String(j.title || '')
            author = String(j.author || '')
            images = (j.images || []).filter(function (x) { return /^https?:/.test(x.url) })
          } catch (e) {}
        }
      }
      // 快手：解码 INIT_STATE
      if (platform === 'kuaishou' && !images.length) {
        const raw = await ev(KS_STATE_JS)
        if (raw) {
          try {
            const j = JSON.parse(String(raw))
            const list = (j.images || []).filter(function (x) { return /^https?:/.test(x.url) })
            if (list.length) images = list
          } catch (e) {}
        }
      }
      // 兜底：直接从 DOM 抓大图
      if (!images.length) {
        const raw = await ev(DOM_IMG_JS)
        if (raw) {
          try {
            const list = JSON.parse(String(raw))
            if (Array.isArray(list) && list.length) images = list
          } catch (e) {}
        }
      }
      if (images.length) break
    }

    if (!title) {
      const t = await ev('document.title')
      title = String(t || '').replace(/\s*-\s*(小红书|抖音|快手).*$/, '').trim()
    }
    // 快手/抖音的 title 只有平台名，退回 meta 描述（正好是正文前几十字）
    if (!title || title === '快手' || title === '抖音' || title === '小红书') {
      const meta = await ev('(function(){var ms=document.querySelectorAll("meta");for(var i=0;i<ms.length;i++){var n=ms[i].getAttribute("name")||ms[i].getAttribute("property");if(n==="description"||n==="og:title"){return ms[i].content||""}}return ""})()')
      const mt = String(meta || '').trim()
      if (mt.length > 4) title = mt.replace(/\s+/g, ' ').slice(0, 50)
    }
  } finally {
    b.handlers.delete(sid)
    try { await b.send('Target.closeTarget', { targetId: targetId }) } catch (e) {}
  }

  const out = pickGalleryImages(platform, images)
  if (!out.length) throw new Error('这个页面里没抓到图片（可能不是图文作品，或者平台改版了）')
  return { ok: true, platform: platform, url: link, title: title, author: author, images: out }
}

// ------------------------------------------------------------------ 网购商品
const SHOP_LOGIN_PORT = 9336
const SHOP_MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

/** 商品图还原成原图：淘宝缩略图带 _60x60q90.jpg 后缀，拼多多带 ?imageView2 缩放参数 */
function bigImg(raw) {
  let s = String(raw || '').trim()
  if (!s) return ''
  if (s.indexOf('//') === 0) s = 'https:' + s
  if (/alicdn\.com|taobaocdn\.com/i.test(s)) s = s.replace(/(\.(?:jpg|jpeg|png|webp))_[^/]*$/i, '$1')
  if (/pddpic\.com|yangkeduo|pinduoduo/i.test(s)) s = s.replace(/\?.*$/, '')
  return s
}

// 页面内抓取：图片（含缩略图/懒加载/背景图）、video 标签、HTML 里的 mp4 直链
const SHOP_GRAB_JS = String.raw`(function(){
  var out={imgs:[],vids:[],title:'',href:location.href};
  var seenI={},seenV={};
  function norm(u){u=String(u||'').trim();if(u.indexOf('//')===0)u='https:'+u;return u}
  function addI(u,w,h,force){
    u=norm(u);
    if(!u||u.indexOf('http')!==0)return;
    if(!/alicdn\.com|taobaocdn\.com|pddpic\.com|yangkeduo|pinduoduo/i.test(u))return;
    var k=u.split('?')[0].replace(/(\.(jpg|jpeg|png|webp))_.*$/i,'$1');
    if(seenI[k])return;
    if(!force&&w&&w<250)return;
    seenI[k]=1;
    out.imgs.push({url:u,w:w||0,h:h||0});
  }
  function addV(u,w,h,d){
    u=norm(u);
    if(!u||u.indexOf('http')!==0)return;
    if(/\.m3u8/i.test(u))return;
    if(seenV[u])return;
    seenV[u]=1;
    out.vids.push({url:u,width:w||0,height:h||0,duration:Math.round(d||0)});
  }
  var imgs=document.images||[];
  for(var i=0;i<imgs.length;i++){
    var el=imgs[i];
    addI(el.currentSrc||el.src||'',el.naturalWidth||0,el.naturalHeight||0,0);
    var ds=el.getAttribute('data-src')||el.getAttribute('data-ks-lazyload')||el.getAttribute('data-lazy')||'';
    if(ds)addI(ds,0,0,1);
  }
  var thumbs=document.querySelectorAll('#J_UlThumb img,.tb-thumb img,[class*="thumb"] img,[class*="Thumb"] img');
  for(var q=0;q<thumbs.length;q++){addI(thumbs[q].currentSrc||thumbs[q].src||'',0,0,1)}
  var sts=document.querySelectorAll('[style]');
  for(var s2=0;s2<sts.length;s2++){
    var m=(sts[s2].getAttribute('style')||'').match(/url\(["']?([^"')]+)["']?\)/);
    if(m)addI(m[1],0,0,1);
  }
  var vs=document.querySelectorAll('video');
  for(var k=0;k<vs.length;k++){
    var v=vs[k];
    addV(v.currentSrc||v.src||'',v.videoWidth||0,v.videoHeight||0,v.duration||0);
    var ss=v.querySelectorAll('source');
    for(var z=0;z<ss.length;z++)addV(ss[z].src||'',0,0,0);
  }
  var html='';
  try{html=document.documentElement.innerHTML}catch(e){}
  // 页面数据里的 URL 常被转义成 https:\/\/... ，先还原再匹配
  html=html.replace(/\\\//g,'/');
  var re=/(?:https?:)?\/\/[^"'\\\s<>]+\.mp4[^"'\\\s<>]*/gi;
  var mm,n2=0;
  while((mm=re.exec(html))&&n2<30){n2++;addV(mm[0],0,0,0)}
  var og='';
  var ms=document.querySelectorAll('meta');
  for(var n=0;n<ms.length;n++){
    var pn=ms[n].getAttribute('property')||ms[n].getAttribute('name');
    if(pn==='og:title')og=ms[n].content||'';
  }
  function txt(el){return String((el&&(el.innerText||el.textContent))||'').replace(/\s+/g,' ').trim()}
  var cands=[];
  try{
    var rd=window.rawData||window.__INITIAL_STATE__||null;
    var g=rd&&rd.store&&rd.store.initDataObj&&rd.store.initDataObj.goods;
    if(g&&g.goods_name)cands.push(String(g.goods_name));
    if(g&&g.goodsName)cands.push(String(g.goodsName));
    var g2=rd&&rd.initDataObj&&rd.initDataObj.goods;
    if(g2&&g2.goods_name)cands.push(String(g2.goods_name));
    if(g2&&g2.goodsName)cands.push(String(g2.goodsName));
  }catch(e){}
  var tsel=['#J_Title .tb-main-title','.tb-main-title','h1','[class*="goodsName"]','[class*="goods-name"]','[class*="goodsTitle"]','[class*="goods-title"]','[class*="itemTitle"]','[class*="item-title"]'];
  for(var ti=0;ti<tsel.length;ti++){
    var els=document.querySelectorAll(tsel[ti]);
    for(var ei=0;ei<els.length&&ei<4;ei++){
      var tx=txt(els[ei]);
      if(tx&&tx.length>=4&&tx.length<=120)cands.push(tx);
    }
  }
  if(og)cands.push(og);
  cands.push(document.title||'');
  out.cands=cands;
  out.title=cands[0]||'';
  return JSON.stringify(out);
})()`

/** 开一个可见窗口让用户扫码登录淘宝/拼多多：登录态写进同一份档案，后台嗅探直接复用 */
export async function openShopLogin(which) {
  const chrome = findChrome()
  if (!chrome) throw new Error('没有找到 Chrome 或 Edge')
  const p = /pdd|pinduoduo|yangkeduo/i.test(String(which || '')) ? 'pdd' : 'taobao'
  const target = p === 'pdd' ? 'https://mobile.yangkeduo.com/login.html' : 'https://login.taobao.com/'
  // 后台无头浏览器或作者主页浏览器正占着这份档案时可见窗口打不开，先让它们退场
  try { shutdownBrowser() } catch (e) {}
  try { releaseAuthorBrowser() } catch (e) {}
  await sleep(600)
  mkdirSync(LOGIN_PROFILE, { recursive: true })
  const child = spawn(chrome, [
    '--user-data-dir=' + LOGIN_PROFILE,
    '--remote-debugging-port=' + SHOP_LOGIN_PORT,
    '--no-first-run', '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--window-position=80,60',
    '--window-size=1200,900',
    '--new-window', target
  ], { detached: true, stdio: 'ignore', windowsHide: false })
  child.on('error', function (e) {
    try { console.error('[everything-down] 登录窗口启动失败: ' + (e && e.message ? e.message : e)) } catch (err) {}
  })
  child.unref()
  // 档案里可能记着屏幕外的窗口位置，起完校正一次，否则用户看不到扫码框
  ensureWindowVisibleSoon(SHOP_LOGIN_PORT, { left: 80, top: 60, width: 1200, height: 900 })
  return { ok: true, platform: p }
}

/** 读 cookie 判断淘宝/拼多多有没有登录过 */
export async function shopLoginState() {
  const out = { known: false, taobao: false, pdd: false }
  const readFrom = async function (conn, sid) {
    const r1 = await conn.send('Network.getCookies', { urls: ['https://www.taobao.com/', 'https://login.taobao.com/'] }, sid)
    const n1 = (r1.cookies || []).map(function (c) { return c.name })
    out.taobao = n1.indexOf('cookie2') >= 0 && (n1.indexOf('unb') >= 0 || n1.indexOf('_l_g_') >= 0)
    const r2 = await conn.send('Network.getCookies', { urls: ['https://mobile.yangkeduo.com/'] }, sid)
    const n2 = (r2.cookies || []).map(function (c) { return c.name })
    out.pdd = n2.indexOf('PDDAccessToken') >= 0 || n2.indexOf('pdd_user_id') >= 0
    out.known = true
  }

  // 登录窗口开着：直接问它
  const ver = await cdpVersionOnce(SHOP_LOGIN_PORT)
  if (ver) {
    let conn = null
    let targetId = ''
    try {
      conn = await connectCdp(ver)
      const t = await conn.send('Target.createTarget', { url: 'about:blank' })
      targetId = t.targetId
      const att = await conn.send('Target.attachToTarget', { targetId: targetId, flatten: true })
      await readFrom(conn, att.sessionId)
    } catch (e) {
      out.known = false
    }
    if (conn) {
      if (targetId) { try { await conn.send('Target.closeTarget', { targetId: targetId }) } catch (e) {} }
      try { conn.close() } catch (e) {}
    }
    return out
  }

  // 窗口关着：用后台浏览器读同一份档案
  let b = null
  let targetId = ''
  try {
    b = await ensureBrowser()
    const t = await b.send('Target.createTarget', { url: 'about:blank' })
    targetId = t.targetId
    const att = await b.send('Target.attachToTarget', { targetId: targetId, flatten: true })
    await readFrom(b, att.sessionId)
  } catch (e) {
    out.known = false
  }
  if (b && targetId) { try { await b.send('Target.closeTarget', { targetId: targetId }) } catch (e) {} }
  return out
}

function shopPlatformOf(link) {
  const s = String(link || '')
  if (/jd\.com|3\.cn|360buy|jingxi/i.test(s)) return 'jd'
  if (/taobao|tmall|tb\.cn/i.test(s)) return 'taobao'
  if (/yangkeduo|pinduoduo|pdd/i.test(s)) return 'pdd'
  return 'other'
}

export async function shopOne(rawUrl, opts) {
  const raw = String(rawUrl || '').trim()
  const link = extractUrl(raw) || raw
  if (!/^https?:\/\//.test(link)) throw new Error('没有识别到链接')
  const platform = shopPlatformOf(link)
  if (platform === 'other') throw new Error('贴淘宝/天猫、京东、拼多多的商品链接都行')
  const b = await ensureBrowser()
  if (platform === 'jd') return await shopOneJd(b, link)
  return await shopOneDom(b, link, platform)
}

/**
 * 京东：短链 3.cn 会跳到视频详情页，视频直链藏在 location.href 的 playInfo 参数里。
 */
async function shopOneJd(b, link) {
  const t = await b.send('Target.createTarget', { url: 'about:blank' })
  const targetId = t.targetId
  const att = await b.send('Target.attachToTarget', { targetId: targetId, flatten: true })
  const sid = att.sessionId
  const mobileUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
  try {
    await b.send('Page.enable', {}, sid)
    await b.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'Object.defineProperty(navigator,"webdriver",{get:()=>undefined});'
    }, sid)
    await b.send('Emulation.setUserAgentOverride', { userAgent: mobileUA, platform: 'iPhone' }, sid)
    await b.send('Emulation.setDeviceMetricsOverride', { width: 430, height: 932, deviceScaleFactor: 2, mobile: true }, sid)
    await b.send('Page.navigate', { url: link }, sid)

    // 等首屏 + 多滚几次，把懒加载的图和视频都逼出来
    for (let i = 0; i < 8; i++) {
      await sleep(1000)
      try {
        await b.send('Runtime.evaluate', {
          expression: '(function(){var se=document.scrollingElement||document.documentElement;se.scrollTop=se.scrollHeight;return se.scrollTop})()',
          returnByValue: true
        }, sid)
      } catch (e) {}
    }

    const infoE = await b.send('Runtime.evaluate', {
      expression: '(function(){var ms=document.querySelectorAll("meta");var og="";for(var i=0;i<ms.length;i++){var n=ms[i].getAttribute("property")||ms[i].getAttribute("name");if(n==="og:title"){og=ms[i].content||""}}var hs=document.querySelectorAll("h1,h2");var h1="";for(var j=0;j<hs.length;j++){var x=(hs[j].innerText||"").trim();if(x.length>8&&x.length<90){h1=x;break}}return JSON.stringify({href:location.href,t:document.title||"",og:og,h1:h1})})()',
      returnByValue: true
    }, sid)
    const info = JSON.parse((infoE.result || {}).value || '{}')
    const href = String(info.href || link)
    const cleanTitle = function (s) {
      return String(s || '')
        .replace(/\s*-\s*京东.*$/, '')
        .replace(/【[^】]*】.*$/, '')
        .replace(/\s+/g, ' ')
        .trim()
    }
    let title = cleanTitle(info.h1) || cleanTitle(info.og) || cleanTitle(info.t)
    if (!title || /^(京东视频|京东|商品详情)$/.test(title)) {
      // 视频广场页拿不到商品名，用 skuId 兜底，至少不同商品不会混到一个文件夹
      let sku = ''
      try {
        const u2 = new URL(href)
        sku = u2.searchParams.get('skuId') || u2.searchParams.get('sku') || ''
        if (!sku) {
          const m = href.match(/product\/(\d+)/) || href.match(/item\.jd\.com\/(\d+)/) || href.match(/\/(\d{8,})\.html/)
          if (m) sku = m[1]
        }
      } catch (e) {}
      title = sku ? ('京东商品_' + sku) : '京东商品'
    }

    // 视频：京东视频详情页把直链放在 playInfo 参数里
    const videos = []
    try {
      const u = new URL(href)
      const pi = u.searchParams.get('playInfo')
      if (pi) {
        const p = JSON.parse(pi)
        const vu = String(p.videoUrl || '')
        if (/^https?:/.test(vu)) {
          videos.push({
            url: vu,
            width: Number(p.vw) || 0,
            height: Number(p.vh) || 0,
            duration: Number(p.videoDuration) || 0
          })
        }
      }
    } catch (e) {}

    // 图片：只认京东自家 CDN，按尺寸过滤掉图标
    const imgE = await b.send('Runtime.evaluate', {
      expression: '(function(){var out=[];var seen={};var imgs=document.images;for(var i=0;i<imgs.length;i++){var s=imgs[i].currentSrc||imgs[i].src||"";if(s.indexOf("http")!==0)continue;if(!/360buyimg|jdphoto|img14|img30|img13|img10/i.test(s))continue;var w=imgs[i].naturalWidth||0;if(w&&w<200)continue;var k=s.split("?")[0];if(seen[k])continue;seen[k]=1;out.push({url:s,w:w,h:imgs[i].naturalHeight||0})}return JSON.stringify(out.slice(0,60))})()',
      returnByValue: true
    }, sid)
    let images = []
    try { images = JSON.parse((imgE.result || {}).value || '[]') } catch (e) {}

    return {
      ok: true,
      platform: 'jd',
      url: href,
      title: title,
      images: images,
      videos: videos,
      note: '图片 ' + images.length + ' 张，视频 ' + videos.length + ' 个'
    }
  } finally {
    try { await b.send('Target.closeTarget', { targetId: targetId }) } catch (e) {}
  }
}

/**
 * 淘宝 / 拼多多：登录后打开商品页，滚动逼出懒加载，再统一抓图片和视频。
 * 淘宝走桌面页（缩略图列表最全），拼多多走移动页。
 */
async function shopOneDom(b, link, platform) {
  const t = await b.send('Target.createTarget', { url: 'about:blank' })
  const targetId = t.targetId
  const att = await b.send('Target.attachToTarget', { targetId: targetId, flatten: true })
  const sid = att.sessionId
  const mobile = platform === 'pdd'
  try {
    await b.send('Page.enable', {}, sid)
    await b.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'Object.defineProperty(navigator,"webdriver",{get:()=>undefined});'
    }, sid)
    if (mobile) {
      await b.send('Emulation.setUserAgentOverride', { userAgent: SHOP_MOBILE_UA, platform: 'iPhone' }, sid)
      await b.send('Emulation.setDeviceMetricsOverride', { width: 430, height: 932, deviceScaleFactor: 2, mobile: true }, sid)
    } else {
      // 淘宝登录态跟 UA 绑着，别用写死的老版本号，也别让 HeadlessChrome 露出来
      const tbUA = b.realUA || UA
      await b.send('Emulation.setUserAgentOverride', { userAgent: tbUA, platform: 'Win32' }, sid)
      await b.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, sid)
    }
    await b.send('Page.navigate', { url: link }, sid)

    const name = platform === 'taobao' ? '淘宝' : '拼多多'
    let grab = null
    for (let i = 0; i < 12; i++) {
      await sleep(1000)
      let cur = ''
      try {
        const r = await b.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, sid)
        cur = String((r.result || {}).value || '')
      } catch (e) {}
      if (/login\.taobao|passport\.|yangkeduo\.com\/login|pinduoduo\.com\/login|mobile\.yangkeduo\.com\/login/i.test(cur)) {
        throw new Error(name + '要求登录：先在网购页点「登录' + name + '」扫码，登录好再解析。')
      }
      try {
        await b.send('Runtime.evaluate', {
          expression: '(function(){var se=document.scrollingElement||document.documentElement;se.scrollTop=se.scrollHeight;return se.scrollTop})()',
          returnByValue: true
        }, sid)
      } catch (e) {}
      if (i >= 1) {
        try {
          const g = await b.send('Runtime.evaluate', { expression: SHOP_GRAB_JS, returnByValue: true }, sid)
          const j = JSON.parse((g.result || {}).value || '{}')
          grab = j
          // 图够了也别急着走：淘宝商品视频是懒加载，早退会漏视频
          const enoughImg = (j.imgs || []).length >= 4
          const hasVid = (j.vids || []).length > 0
          if (enoughImg && (hasVid || i >= 7)) break
        } catch (e) {}
      }
    }
    if (!grab) {
      const g = await b.send('Runtime.evaluate', { expression: SHOP_GRAB_JS, returnByValue: true }, sid)
      grab = JSON.parse((g.result || {}).value || '{}')
    }

    const href = String(grab.href || link)
    const cleanTitle = function (s) {
      return String(s || '')
        .replace(/\s*[-_|]\s*(淘宝网|天猫|Tmall\.com|淘宝|京东|拼多多|拼多多官网).*$/i, '')
        .replace(/\s+/g, ' ')
        .trim()
    }
    const bad = /^(拼多多商城|拼多多|淘宝网|天猫|天猫商城|商品详情|登录|安全验证|验证码|京东|京东商城)$/
    let title = ''
    for (const c of (grab.cands || [])) {
      const t = cleanTitle(c)
      if (!t || t.length < 4) continue
      if (bad.test(t)) continue
      title = t
      break
    }
    if (!title || title.length < 4 || /^(淘宝网|天猫|拼多多|商品详情|登录|验证码|安全验证)$/.test(title)) {
      let id = ''
      try {
        const u2 = new URL(href)
        id = u2.searchParams.get('id') || u2.searchParams.get('goods_id') || u2.searchParams.get('goodsId') || ''
        if (!id) {
          const m = href.match(/item\.taobao\.com\/(\d+)/) || href.match(/\/goods\/(\d{6,})/) || href.match(/(\d{8,})/)
          if (m) id = m[1]
        }
      } catch (e) {}
      title = name + '商品' + (id ? '_' + id : '')
    }

    const images = []
    const seen = {}
    for (const im of (grab.imgs || [])) {
      const u = bigImg(im.url)
      if (!u || !/^https?:/.test(u)) continue
      const k = u.split('?')[0]
      if (seen[k]) continue
      seen[k] = 1
      images.push({ url: u, w: im.w || 0, h: im.h || 0 })
      if (images.length >= 80) break
    }
    const videos = []
    const seenV = {}
    for (const v of (grab.vids || [])) {
      let u = String(v.url || '')
      if (u.indexOf('//') === 0) u = 'https:' + u
      if (!/^https?:/.test(u)) continue
      u = u.replace(/^http:/, 'https:')
      // 淘宝评价视频常给 u/null 这种拼不出来的死链，直接丢掉
      if (/\/u\/null\//.test(u)) continue
      if (seenV[u]) continue
      seenV[u] = 1
      videos.push({ url: u, width: v.width || 0, height: v.height || 0, duration: v.duration || 0 })
    }

    // 视频地址再验一遍：能打开才留给用户，不然勾了也下不下来
    if (videos.length) {
      const ref = platform === 'pdd' ? 'https://mobile.yangkeduo.com/' : 'https://item.taobao.com/'
      const ua = mobile ? SHOP_MOBILE_UA : (b.realUA || UA)
      const okV = []
      for (const v of videos.slice(0, 6)) {
        try {
          const r = await fetch(v.url, { method: 'HEAD', headers: { referer: ref, 'user-agent': ua } })
          if (r.ok) okV.push(v)
        } catch (e) {}
      }
      videos.length = 0
      for (const v of okV) videos.push(v)
    }

    if (!images.length && !videos.length) {      throw new Error(name + '这个页面没抓到图和视频。可能是要登录、或者链接不是商品详情页（复制商品页地址再试）')
    }

    return {
      ok: true,
      platform: platform,
      url: href,
      title: title,
      images: images,
      videos: videos,
      note: '图片 ' + images.length + ' 张，视频 ' + videos.length + ' 个'
    }
  } finally {
    try { await b.send('Target.closeTarget', { targetId: targetId }) } catch (e) {}
  }
}

export { run, FFMPEG, YTDLP, CHROME, UA, WX_UA }
